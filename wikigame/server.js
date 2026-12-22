'use strict';
// WikiRace game server: Express for article data, Socket.IO for rooms.

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const wiki = require('./wiki');
const { solvePath } = require('./solver');

// ---------- Configuration ----------
const PORT = parseInt(process.env.PORT || '3001', 10);
const CORS_ORIGIN = process.env.CORS_ORIGIN && process.env.CORS_ORIGIN !== '*'
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : '*';
const ROUND_DURATION_MS = parseInt(process.env.ROUND_DURATION_MS || `${5 * 60 * 1000}`, 10);
const DISCONNECT_GRACE_MS = parseInt(process.env.DISCONNECT_GRACE_MS || '120000', 10);
const SOLVER_TIMEOUT_MS = parseInt(process.env.SOLVER_TIMEOUT_MS || '35000', 10);
// "Best next click" gets a generous budget: a hint that arrives late is still worth paying for.
const SMART_HINT_TIMEOUT_MS = parseInt(process.env.SMART_HINT_TIMEOUT_MS || '20000', 10);
const CLOSENESS_TIMEOUT_MS = 6000;
const HINT_MODES = ['heuristic', 'smart'];
const DEFAULT_HINT_MODE = process.env.HINT_MODE === 'smart' ? 'smart' : 'heuristic';

// Room settings the host can change in the lobby. Defaults come from env; limits are enforced on every write.
const SETTING_LIMITS = {
  roundSeconds: { min: 30, max: 3600 },
  hintCost: { min: 0, max: 200 },
  clickCost: { min: 0, max: 100 },
  maxHints: { min: 0, max: 20 }, // 0 = unlimited
};
const DEFAULT_SETTINGS = {
  roundSeconds: parseIntInRange(Math.round(ROUND_DURATION_MS / 1000), 300, SETTING_LIMITS.roundSeconds),
  hintCost: parseIntInRange(process.env.HINT_COST, 50, SETTING_LIMITS.hintCost),
  clickCost: parseIntInRange(process.env.CLICK_COST, 10, SETTING_LIMITS.clickCost),
  maxHints: parseIntInRange(process.env.MAX_HINTS, 0, SETTING_LIMITS.maxHints),
  hintMode: DEFAULT_HINT_MODE,
};
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'rooms-data.json');
const ROOM_IDLE_PRUNE_MS = 6 * 60 * 60 * 1000;
const HINT_COOLDOWN_MS = 2000;
const MAX_TITLE_LEN = 300;
const MAX_CHAT_LEN = 500;
const ROOM_ID_RE = /^[0-9]{3,10}$/;
const USERNAME_RE = /^[a-zA-Z0-9]{3,15}$/;

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

// ---------- Input helpers ----------
const sanitizeRoomId = (v) => (typeof v === 'string' && ROOM_ID_RE.test(v) ? v : null);
const sanitizeUsername = (v) => (typeof v === 'string' && USERNAME_RE.test(v) ? v : null);
const sanitizeTitle = (v) => {
  if (typeof v !== 'string') return null;
  const t = wiki.normalizeTitle(v);
  return t && t.length <= MAX_TITLE_LEN ? t : null;
};
const isRoundOver = (room) => !!room.roundEndsAt && Date.now() >= room.roundEndsAt;

const SETTING_LABELS = {
  roundSeconds: 'Race length (seconds)',
  hintCost: 'Hint cost',
  clickCost: 'Click cost',
  maxHints: 'Max hints',
};

function formatDuration(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  if (m === 0) return `${s} second${s === 1 ? '' : 's'}`;
  if (s === 0) return `${m} minute${m === 1 ? '' : 's'}`;
  return `${m} min ${s} s`;
}

// Accepts an integer (number or digit string) inside [min, max]; anything else is null.
function parseIntInRange(value, fallback, { min, max }) {
  if (value === undefined || value === null || value === '') return fallback;
  const str = String(value).trim();
  if (!/^-?\d+$/.test(str)) return fallback;
  const n = Number(str);
  return n >= min && n <= max ? n : fallback;
}
function validInt(value, limits) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  return n >= limits.min && n <= limits.max ? n : null;
}

// ---------- Room state ----------
const rooms = loadRoomsFromDisk();
const pendingRooms = new Map();   // roomId -> Promise, guards concurrent creation
const hintCooldown = new Map();   // socket.id -> last hint timestamp
const hintInFlight = new Map();   // socket.id -> true while a hint is being computed
const chatTimes = new Map();      // socket.id -> recent chat timestamps

function touch(room) {
  room.lastActivity = new Date();
}

function cleanRoom(room) {
  if (!room) return null;
  const { players, solverToken, roundId, busy, ...rest } = room;
  return {
    ...rest,
    lastActivity: room.lastActivity ? new Date(room.lastActivity).toISOString() : null,
    players: Object.fromEntries(
      Object.entries(players).map(([id, p]) => {
        const { disconnectTimer, ...clean } = p;
        return [id, clean];
      })
    ),
  };
}

function broadcastRoom(roomId) {
  const room = rooms[roomId];
  if (room) io.to(roomId).emit('roomUpdate', cleanRoom(room));
}

function systemMessage(roomId, message) {
  io.to(roomId).emit('chatMessage', { username: 'System', message, timestamp: Date.now() });
}

function newRoomState({ start, goal }) {
  return {
    players: {},
    startArticle: start.title,
    goalArticle: goal.title,
    goalPageId: goal.pageid ?? null,
    startPinned: false,   // true when the host chose this article instead of a random one
    goalPinned: false,
    status: 'waiting',
    hostId: null,
    startTime: null,
    roundEndsAt: null,
    endReason: null,
    finalRanking: null,
    aiSolution: null,
    aiSolving: false,
    aiStartedAt: null,
    solverToken: 0,
    roundId: 0,
    busy: false,
    ...DEFAULT_SETTINGS,
    lastActivity: new Date(),
  };
}

// Picks a fresh start/goal pair. Articles the host pinned are kept.
async function pickStartAndGoal(keep = {}) {
  let start = keep.start ?? await wiki.getRandomArticle();
  let goal = keep.goal ?? await wiki.getRandomArticle();
  for (let i = 0; i < 5 && wiki.sameTitle(start.title, goal.title); i++) {
    // Re-roll whichever side is random; if both are pinned, the host already chose distinct articles.
    if (!keep.start) start = await wiki.getRandomArticle();
    else if (!keep.goal) goal = await wiki.getRandomArticle();
    else break;
  }
  return { start, goal };
}

// Creates a room exactly once even if several players join it at the same moment.
function ensureRoom(roomId) {
  if (rooms[roomId]) return Promise.resolve(rooms[roomId]);
  if (!pendingRooms.has(roomId)) {
    const p = pickStartAndGoal()
      .then((pair) => {
        if (!rooms[roomId]) {
          rooms[roomId] = newRoomState(pair);
          startSolver(roomId);
          scheduleSave();
        }
        return rooms[roomId];
      })
      .finally(() => pendingRooms.delete(roomId));
    pendingRooms.set(roomId, p);
  }
  return pendingRooms.get(roomId);
}

// ---------- Persistence (atomic writes, debounced) ----------
let saveTimer = null;
let dirty = false;
let lastBackupAt = 0;

function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 1000);
}

function saveNow() {
  if (!dirty) return;
  dirty = false;
  try {
    const data = {};
    for (const [roomId, room] of Object.entries(rooms)) data[roomId] = cleanRoom(room);
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    if (fs.existsSync(DATA_FILE) && Date.now() - lastBackupAt > 10 * 60 * 1000) {
      fs.copyFileSync(DATA_FILE, DATA_FILE.replace(/\.json$/, '-backup.json'));
      lastBackupAt = Date.now();
    }
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    dirty = true;
    console.error('Failed to save rooms:', err.message);
  }
}

function loadRoomsFromDisk() {
  if (!fs.existsSync(DATA_FILE)) return {};
  let data;
  try {
    data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (err) {
    const bad = `${DATA_FILE}.corrupt-${Date.now()}`;
    console.error(`Room data unreadable (${err.message}); moved to ${bad}`);
    try { fs.renameSync(DATA_FILE, bad); } catch { /* ignore */ }
    return {};
  }

  const restored = {};
  for (const [roomId, saved] of Object.entries(data || {})) {
    const room = { ...saved };
    room.lastActivity = room.lastActivity ? new Date(room.lastActivity) : new Date();
    room.roundEndsAt = room.roundEndsAt ?? null;
    room.endReason = room.endReason ?? null;
    room.finalRanking = room.finalRanking ?? null;
    room.aiSolution = room.aiSolution ?? null;
    room.aiSolving = false; // no solver survives a restart; it is re-run on demand
    room.aiStartedAt = null;
    room.solverToken = room.solverToken || 0;
    room.roundId = room.roundId || 0;
    room.busy = false;
    room.hintMode = HINT_MODES.includes(room.hintMode) ? room.hintMode : DEFAULT_HINT_MODE;
    for (const [key, limits] of Object.entries(SETTING_LIMITS)) {
      room[key] = parseIntInRange(room[key], DEFAULT_SETTINGS[key], limits);
    }
    room.startPinned = !!room.startPinned;
    room.goalPinned = !!room.goalPinned;
    room.players = room.players || {};

    for (const socketId of Object.keys(room.players)) {
      const p = room.players[socketId];
      p.disconnected = true;
      p.disconnectTimer = setTimeout(() => removePlayerFromRoom(roomId, socketId), DISCONNECT_GRACE_MS);
    }
    if (room.status === 'playing' && Object.keys(room.players).length === 0) {
      room.status = 'waiting';
      room.startTime = null;
      room.roundEndsAt = null;
    }
    if (Object.keys(room.players).length === 0) continue; // nobody left to resume
    restored[roomId] = room;
  }
  return restored;
}

function removePlayerFromRoom(roomId, socketId) {
  const room = rooms[roomId];
  if (!room || !room.players[socketId]) return;

  const { username, disconnectTimer } = room.players[socketId];
  if (disconnectTimer) clearTimeout(disconnectTimer);
  delete room.players[socketId];

  if (room.hostId === socketId) {
    const remaining = Object.keys(room.players);
    room.hostId = remaining.length > 0 ? remaining[0] : null;
  }

  if (Object.keys(room.players).length === 0) {
    delete rooms[roomId];
    console.log(`Room ${roomId} is now empty and was deleted.`);
    scheduleSave();
    return;
  }

  touch(room);
  broadcastRoom(roomId);
  systemMessage(roomId, `${username} has left the room.`);
  scheduleSave();
}

// ---------- Solver orchestration ----------
const wikiApi = {
  getOutLinks: wiki.getOutLinks,
  getInLinks: wiki.getInLinks,
  getRendered: wiki.getRendered,
};

function startSolver(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  const token = room.solverToken + 1;
  room.solverToken = token;
  room.aiSolving = true;
  room.aiSolution = null;
  room.aiStartedAt = Date.now();
  const { startArticle, goalArticle } = room;

  solvePath(startArticle, goalArticle, wikiApi, { timeoutMs: SOLVER_TIMEOUT_MS })
    .catch((err) => {
      console.error('Solver error:', err.message);
      return { found: false, path: [], clicks: -1, timeMs: 0, reason: 'error' };
    })
    .then((solution) => {
      const r = rooms[roomId];
      // Ignore results for a round that has since been replaced.
      if (!r || r.solverToken !== token || r.startArticle !== startArticle || r.goalArticle !== goalArticle) return;
      r.aiSolution = solution;
      r.aiSolving = false;
      r.aiStartedAt = null;
      scheduleSave();
      broadcastRoom(roomId);
    });

  scheduleSave();
  broadcastRoom(roomId);
}

// ---------- Game logic ----------
function isGoal(room, article) {
  return (room.goalPageId && article.pageid === room.goalPageId) || wiki.sameTitle(article.title, room.goalArticle);
}

function eliminateSlowerPlayers(roomId) {
  const room = rooms[roomId];
  const finishers = Object.values(room.players).filter((p) => p.finished && !p.lost);
  if (finishers.length === 0) return;
  const best = Math.min(...finishers.map((p) => p.clicks));
  for (const p of Object.values(room.players)) {
    if (!p.finished && p.clicks > best) {
      p.finished = true;
      p.lost = true;
      systemMessage(roomId, `${p.username} has been eliminated (too many clicks).`);
    }
  }
}

// Shared by navigate / retry: records a validated move.
function applyMove(roomId, player, article) {
  const room = rooms[roomId];
  player.currentArticle = article.title;
  player.clicks += 1;
  player.history.push(article.title);
  player.points -= room.clickCost;

  if (isGoal(room, article)) {
    player.finished = true;
    player.time = (Date.now() - room.startTime) / 1000;
    player.points += Math.max(0, 1000 - player.clicks * 20);
    systemMessage(roomId, `${player.username} reached the goal in ${player.clicks} clicks!`);
  }

  eliminateSlowerPlayers(roomId);

  touch(room);
  if (Object.values(room.players).every((p) => p.finished)) {
    endRound(roomId, 'allFinished');
  } else {
    scheduleSave();
    broadcastRoom(roomId);
  }
}

async function endRound(roomId, reason) {
  const room = rooms[roomId];
  if (!room || room.status !== 'playing') return;

  room.status = 'finished';
  room.roundEndsAt = null;
  room.endReason = reason;
  room.finalRanking = null;
  touch(room);
  const roundId = room.roundId;
  systemMessage(roomId, reason === 'timeout' ? "⏰ Time's up! The race has ended." : '🏁 All players have finished!');
  broadcastRoom(roomId);

  // Measure how far each unfinished player still is from the goal.
  const players = Object.values(room.players);
  const distance = new Map();
  await Promise.all(players.map(async (p) => {
    if (p.finished && !p.lost) return;
    const sol = await solvePath(p.currentArticle, room.goalArticle, wikiApi, {
      timeoutMs: CLOSENESS_TIMEOUT_MS,
      maxAttempts: 1,
    }).catch(() => null);
    distance.set(p.id, sol && sol.found ? sol.clicks : -1);
  }));

  // The round may have been reset while we were measuring.
  if (rooms[roomId] !== room || room.roundId !== roundId || room.status !== 'finished') return;

  // Tiers: winners, then close-but-unfinished, then unknown distance, then eliminated.
  const tier = (p) => {
    if (p.finished && !p.lost) return 0;
    if (p.lost) return 3;
    return distance.get(p.id) >= 0 ? 1 : 2;
  };
  players.sort((a, b) => {
    const ta = tier(a);
    const tb = tier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0) return (a.clicks - b.clicks) || ((a.time ?? 1e12) - (b.time ?? 1e12));
    if (ta === 1) return (distance.get(a.id) - distance.get(b.id)) || (a.clicks - b.clicks);
    if (ta === 2) return b.clicks - a.clicks; // more progress made = better guess
    return a.clicks - b.clicks;
  });

  room.finalRanking = players.map((p) => ({
    id: p.id,
    username: p.username,
    clicks: p.clicks,
    finished: p.finished,
    lost: !!p.lost,
    time: p.time ?? null,
    closeness: p.finished && !p.lost ? 0 : (distance.get(p.id) ?? -1),
  }));

  scheduleSave();
  broadcastRoom(roomId);
}

// Hint results: `hints` are clickable article titles; `advice` is a plain sentence when no link helps.
// Throws only when Wikipedia stays unreachable; the caller then charges nothing.
async function heuristicHints(current, goal) {
  // The current page is essential; the goal-side data only improves the guess, so a miss there degrades gracefully.
  const cur = await wiki.getRendered(current);
  const [inLinks, summary, categories] = await Promise.all([
    wiki.getInLinks(goal).catch(() => null),
    wiki.getSummary(goal).catch(() => null),
    wiki.getCategories(goal).catch(() => []),
  ]);
  if (!cur) return { hints: [], advice: 'Try navigating to a more general topic first.' };

  const links = cur.links;
  if (links.some((l) => wiki.sameTitle(l, goal))) return { hints: [goal] };

  const sources = new Set((inLinks?.sources || []).map((s) => s.toLowerCase()));
  const direct = links.filter((l) => sources.has(l.toLowerCase()));
  if (direct.length > 0) return { hints: direct.sort((a, b) => a.length - b.length).slice(0, 2) };

  const STOP = new Set(['about', 'after', 'before', 'could', 'every', 'from', 'great', 'have', 'their', 'there', 'these', 'they', 'this', 'were', 'which', 'would']);
  const keywords = (text) => String(text || '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 4 && !STOP.has(w));

  const targetWords = new Set([...keywords(goal), ...keywords(summary?.extract)]);
  const scored = links
    .map((link) => {
      let score = 0;
      for (const w of keywords(link)) {
        if (targetWords.has(w)) score += 2;
        for (const t of targetWords) if (t.includes(w) || w.includes(t)) score += 1;
      }
      return { link, score };
    })
    .filter((i) => i.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length > 0) return { hints: scored.slice(0, 2).map((i) => i.link) };

  const catHints = links.filter((link) => {
    const l = link.toLowerCase();
    return categories.some((c) => l.includes(c) || c.includes(l));
  });
  if (catHints.length > 0) return { hints: catHints.slice(0, 2) };

  return { hints: [], advice: 'Try navigating to a more general topic first.' };
}

/**
 * Returns { hints, advice?, mode, note? } for the player's current article.
 * "smart" asks the solver for the next click on the shortest path. If that is not
 * available in time, it falls back to a nudge and says so in `note`, so the player
 * knows what they paid for. Throws only if Wikipedia stays unreachable.
 */
async function computeHints(current, goal, mode) {
  if (mode === 'smart') {
    const sol = await solvePath(current, goal, wikiApi, { timeoutMs: SMART_HINT_TIMEOUT_MS, maxAttempts: 2 }).catch(() => null);
    if (sol && sol.found && sol.path.length > 1) {
      // Only offer a link the player can really click on this page.
      const page = await wiki.getRendered(current).catch(() => null);
      const next = sol.path[1];
      if (!page || page.links.some((l) => wiki.sameTitle(l, next))) {
        return { hints: [next], mode: 'smart' };
      }
    }
    const nudge = await heuristicHints(current, goal);
    return { ...nudge, mode: 'nudge', note: 'The shortest-path search ran out of time, so this is a nudge instead.' };
  }
  return { ...(await heuristicHints(current, goal)), mode: 'nudge' };
}

// ---------- Socket.IO ----------
const app = express();
app.use(cors({ origin: CORS_ORIGIN, exposedHeaders: ['Retry-After'] })); // lets the browser read the back-off hint
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CORS_ORIGIN } });

// Returns the room only if this socket has joined it.
function roomForSocket(socket, roomId) {
  const id = sanitizeRoomId(roomId);
  if (!id || socket.data.roomId !== id) return null;
  return rooms[id] || null;
}

function playerFor(socket, roomId) {
  const room = roomForSocket(socket, roomId);
  const player = room?.players[socket.id];
  return room && player ? { room, player, roomId: socket.data.roomId } : null;
}

function emitNavError(socket, message, failedTargetTitle, retryable) {
  socket.emit('articleNavigationError', { message, failedTargetTitle, retryable });
}

// Handles both a new click and a retry of a failed click.
async function handleNavigate(socket, payload) {
  const ctx = playerFor(socket, payload?.roomId);
  if (!ctx) return;
  const { room, player, roomId } = ctx;
  const target = sanitizeTitle(payload?.targetTitle);
  if (!target) return emitNavError(socket, 'Invalid link.', '', false);
  if (room.status !== 'playing' || player.finished || isRoundOver(room)) return;

  const fromArticle = player.currentArticle;

  // Anti-cheat: the target must be a link on the page the player is viewing.
  let source;
  let dest;
  try {
    source = await wiki.getRendered(fromArticle);
    if (!source) {
      return emitNavError(socket, `Couldn't check the links on "${fromArticle}". Try again.`, target, true);
    }
    if (!source.links.some((l) => wiki.sameTitle(l, target))) {
      return emitNavError(socket, `"${target}" isn't a link on this page.`, target, false);
    }
    dest = await wiki.getRendered(target);
  } catch (err) {
    if (!wiki.isBusyError(err)) throw err;
    return emitNavError(socket, 'Wikipedia is busy right now. Your click was not counted. Try again in a moment.', target, true);
  }
  if (!dest) {
    return emitNavError(socket, `Oops! We couldn't load "${target}". It might have been deleted or renamed.`, target, false);
  }

  // The player may have moved (or the round ended) while we were fetching.
  if (rooms[roomId] !== room || player.currentArticle !== fromArticle || player.finished || room.status !== 'playing') return;
  if (wiki.sameTitle(dest.title, fromArticle)) return;

  applyMove(roomId, player, dest);
}

function on(socket, event, handler) {
  socket.on(event, (payload) => {
    Promise.resolve()
      .then(() => handler(payload))
      .catch((err) => console.error(`Error in "${event}" handler:`, err));
  });
}

io.on('connection', (socket) => {
  on(socket, 'joinRoom', async (payload) => {
    const roomId = sanitizeRoomId(payload?.roomId);
    const username = sanitizeUsername(payload?.username);
    if (!roomId || !username) {
      return socket.emit('joinError', { message: 'Room code must be 3–10 digits and your name 3–15 letters or numbers.' });
    }

    // Leave any previous room this socket was in.
    if (socket.data.roomId && socket.data.roomId !== roomId) {
      const prev = socket.data.roomId;
      socket.leave(prev);
      removePlayerFromRoom(prev, socket.id);
    }

    const room = await ensureRoom(roomId);
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.username = username;

    const lower = username.toLowerCase();
    const reconnecting = Object.entries(room.players).find(
      ([, p]) => p.disconnected && p.username.toLowerCase() === lower
    );

    if (reconnecting) {
      const [oldId, player] = reconnecting;
      if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
      delete player.disconnectTimer;
      player.disconnected = false;
      player.id = socket.id;
      room.players[socket.id] = player;
      delete room.players[oldId];
      if (room.hostId === oldId) room.hostId = socket.id;
      systemMessage(roomId, `${username} reconnected.`);
    } else if (!room.players[socket.id]) {
      const taken = Object.values(room.players).some((p) => !p.disconnected && p.username.toLowerCase() === lower);
      if (taken) {
        socket.leave(roomId);
        socket.data.roomId = null;
        return socket.emit('joinError', { message: `"${username}" is already in this room. Pick another name.` });
      }
      if (room.status === 'playing') {
        socket.leave(roomId);
        socket.data.roomId = null;
        return socket.emit('joinError', { message: 'A race is already in progress. You can join when the next round starts.' });
      }
      if (!room.hostId) room.hostId = socket.id;
      room.players[socket.id] = {
        id: socket.id,
        username,
        currentArticle: room.startArticle,
        history: [room.startArticle],
        clicks: 0,
        hintCount: 0,
        points: 0,
        finished: false,
        lost: false,
        disconnected: false,
      };
    }

    touch(room);
    if (!room.aiSolution && !room.aiSolving) startSolver(roomId);
    socket.emit('joined', { roomId, username, id: socket.id });
    scheduleSave();
    broadcastRoom(roomId);
  });

  on(socket, 'startGame', (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.status !== 'waiting') return;
    if (Object.keys(room.players).length === 0) return;

    const roomId = socket.data.roomId;
    room.status = 'playing';
    room.roundId += 1;
    room.startTime = Date.now();
    room.roundEndsAt = room.startTime + room.roundSeconds * 1000;
    room.endReason = null;
    room.finalRanking = null;
    touch(room);
    scheduleSave();
    broadcastRoom(roomId);
    systemMessage(roomId, `Race started! You have ${formatDuration(room.roundSeconds)}.`);
  });

  on(socket, 'playAgain', async (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.busy) return;
    const roomId = socket.data.roomId;

    room.busy = true;
    try {
      const keep = {};
      if (room.startPinned) keep.start = { title: room.startArticle };
      if (room.goalPinned) keep.goal = { title: room.goalArticle, pageid: room.goalPageId };
      const pair = await pickStartAndGoal(keep);
      if (rooms[roomId] !== room || room.hostId !== socket.id) return;

      room.status = 'waiting';
      room.roundId += 1;
      room.startArticle = pair.start.title;
      room.goalArticle = pair.goal.title;
      room.goalPageId = pair.goal.pageid ?? null;
      room.startTime = null;
      room.roundEndsAt = null;
      room.endReason = null;
      room.finalRanking = null;
      for (const p of Object.values(room.players)) {
        p.currentArticle = room.startArticle;
        p.history = [room.startArticle];
        p.clicks = 0;
        p.hintCount = 0;
        p.points = 0;
        p.finished = false;
        p.lost = false;
        delete p.time;
      }
      touch(room);
      scheduleSave();
      broadcastRoom(roomId);
      systemMessage(roomId, 'New round! The AI is computing the optimal path…');
      startSolver(roomId);
    } finally {
      room.busy = false;
    }
  });

  // Host-only lobby settings. Only while the lobby is open, so a race is never re-scored mid-round.
  // Every field is validated before anything is applied; a bad value rejects the whole update.
  function settingsError(socket, message) {
    socket.emit('settingsError', { message });
  }

  function applySettings(room, patch) {
    const next = {};
    for (const [key, limits] of Object.entries(SETTING_LIMITS)) {
      if (patch[key] === undefined) continue;
      const value = validInt(patch[key], limits);
      if (value === null) return { error: `${SETTING_LABELS[key]} must be a whole number from ${limits.min} to ${limits.max}.` };
      next[key] = value;
    }
    if (patch.hintMode !== undefined) {
      if (!HINT_MODES.includes(patch.hintMode)) return { error: 'Unknown hint style.' };
      next.hintMode = patch.hintMode;
    }
    Object.assign(room, next);
    return { ok: true, changed: Object.keys(next).length > 0 };
  }

  on(socket, 'setRoomSettings', (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.status !== 'waiting') return;
    const patch = payload?.settings && typeof payload.settings === 'object' ? payload.settings : {};
    const result = applySettings(room, patch);
    if (result.error) return settingsError(socket, result.error);
    if (result.changed) {
      touch(room);
      scheduleSave();
      broadcastRoom(socket.data.roomId);
    }
  });

  // Back-compat: the single-field event the first version of the lobby used.
  on(socket, 'setHintMode', (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.status !== 'waiting') return;
    if (!HINT_MODES.includes(payload?.mode)) return;
    room.hintMode = payload.mode;
    touch(room);
    scheduleSave();
    broadcastRoom(socket.data.roomId);
  });

  // Host picks the start and/or goal article. `null` for a side means "random again".
  // Both sides are checked against Wikipedia before anything changes.
  on(socket, 'setArticles', async (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.status !== 'waiting' || room.busy) return;
    const roomId = socket.data.roomId;

    const want = { start: payload?.start, goal: payload?.goal };
    const titles = {};
    for (const side of ['start', 'goal']) {
      if (want[side] === undefined) continue;
      if (want[side] === null || want[side] === '') { titles[side] = null; continue; }
      const t = sanitizeTitle(want[side]);
      if (!t || wiki.isNonArticleTitle(t)) return settingsError(socket, `Pick a regular article for the ${side}.`);
      titles[side] = t;
    }
    if (titles.start && titles.goal && wiki.sameTitle(titles.start, titles.goal)) {
      return settingsError(socket, 'The start and goal must be different articles.');
    }

    room.busy = true;
    try {
      const resolved = {};
      for (const side of Object.keys(titles)) {
        if (titles[side] === null) continue;
        let info;
        try {
          info = await wiki.getRendered(titles[side]);
        } catch (err) {
          if (!wiki.isBusyError(err)) throw err;
          return settingsError(socket, 'Wikipedia is busy right now. Try again in a moment.');
        }
        if (!info) return settingsError(socket, `"${titles[side]}" doesn't exist on Wikipedia.`);
        resolved[side] = { title: info.title, pageid: info.pageid };
      }
      if (rooms[roomId] !== room || room.status !== 'waiting') return;

      // Randomise any side the host cleared, avoiding a clash with the other side.
      const pair = await pickStartAndGoal({
        start: resolved.start ?? (titles.start === undefined ? { title: room.startArticle } : undefined),
        goal: resolved.goal ?? (titles.goal === undefined ? { title: room.goalArticle, pageid: room.goalPageId } : undefined),
      });
      if (rooms[roomId] !== room || room.status !== 'waiting') return;
      if (wiki.sameTitle(pair.start.title, pair.goal.title)) {
        return settingsError(socket, 'The start and goal must be different articles.');
      }

      room.startArticle = pair.start.title;
      room.goalArticle = pair.goal.title;
      room.goalPageId = pair.goal.pageid ?? null;
      // A side is pinned only if the host picked it; a side left alone keeps its previous pin state.
      if (titles.start !== undefined) room.startPinned = titles.start !== null;
      if (titles.goal !== undefined) room.goalPinned = titles.goal !== null;
      room.aiSolution = null;
      touch(room);
      scheduleSave();
      broadcastRoom(roomId);
      startSolver(roomId);
    } finally {
      room.busy = false;
    }
  });

  on(socket, 'solverRetry', (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.aiSolving) return;
    if (room.aiSolution && room.aiSolution.found) return;
    startSolver(socket.data.roomId);
  });

  on(socket, 'navigate', (payload) => handleNavigate(socket, payload));
  on(socket, 'retryNavigation', (payload) => handleNavigate(socket, payload));

  on(socket, 'goBack', async (payload) => {
    const ctx = playerFor(socket, payload?.roomId);
    if (!ctx) return;
    const { room, player, roomId } = ctx;
    if (room.status !== 'playing' || player.finished || isRoundOver(room)) return;
    if (player.history.length <= 1) return;

    const current = player.currentArticle;
    const previous = player.history[player.history.length - 2];
    let dest;
    try {
      dest = await wiki.getRendered(previous);
    } catch (err) {
      if (!wiki.isBusyError(err)) throw err;
      return emitNavError(socket, 'Wikipedia is busy right now. Try going back again in a moment.', previous, true);
    }
    if (!dest) {
      return emitNavError(socket, `Couldn't reload "${previous}".`, previous, true);
    }
    // Don't apply if the player moved in the meantime.
    if (rooms[roomId] !== room || player.currentArticle !== current || player.history.at(-1) !== current) return;

    player.history.pop();
    player.currentArticle = dest.title;
    touch(room);
    scheduleSave();
    broadcastRoom(roomId);
  });

  on(socket, 'requestHint', async (payload) => {
    const ctx = playerFor(socket, payload?.roomId);
    if (!ctx) return;
    const { room, player, roomId } = ctx;
    if (room.status !== 'playing' || player.finished || isRoundOver(room)) return;
    if (hintInFlight.get(socket.id)) return; // one hint at a time per racer

    const now = Date.now();
    if (now - (hintCooldown.get(socket.id) || 0) < HINT_COOLDOWN_MS) return;

    const article = player.currentArticle;
    const roundId = room.roundId;
    const hintResult = (body) => socket.emit('hintResult', { article, cost: room.hintCost, ...body });

    if (room.maxHints > 0 && player.hintCount >= room.maxHints) {
      return hintResult({ ok: false, hints: [], message: `You have used all ${room.maxHints} hint${room.maxHints === 1 ? '' : 's'} for this race.` });
    }

    hintCooldown.set(socket.id, now);
    hintInFlight.set(socket.id, true);
    let result = null;
    let failure = null;
    try {
      result = await computeHints(article, room.goalArticle, room.hintMode);
    } catch (err) {
      failure = err;
    } finally {
      hintInFlight.delete(socket.id);
    }

    // The player moved on, or the round ended, while we were working: drop the answer and charge nothing.
    if (rooms[roomId] !== room || room.roundId !== roundId || player.currentArticle !== article || player.finished || room.status !== 'playing') return;

    if (failure || !result || (result.hints.length === 0 && !result.advice)) {
      const busy = failure && wiki.isBusyError(failure);
      if (failure && !busy) console.error('Hint generation failed:', failure.message);
      return hintResult({
        ok: false,
        hints: [],
        message: busy
          ? 'Wikipedia is busy right now, so no hint could be fetched. Nothing was charged. Try again in a few seconds.'
          : 'No hint was found for this article. Nothing was charged.',
      });
    }

    // Charged only now, once a hint is actually being delivered.
    player.hintCount += 1;
    player.points -= room.hintCost;
    touch(room);
    scheduleSave();
    broadcastRoom(roomId);

    hintResult({
      ok: true,
      hints: result.hints,
      advice: result.advice ?? null,
      mode: result.mode,
      note: result.note ?? null,
    });
  });

  on(socket, 'chatMessage', (payload) => {
    const ctx = playerFor(socket, payload?.roomId);
    if (!ctx) return;
    const text = String(payload?.message ?? '').trim().slice(0, MAX_CHAT_LEN);
    if (!text) return;

    // Simple rate limit: at most 5 messages per 5 seconds.
    const now = Date.now();
    const recent = (chatTimes.get(socket.id) || []).filter((t) => now - t < 5000);
    if (recent.length >= 5) {
      chatTimes.set(socket.id, recent);
      return socket.emit('chatMessage', { username: 'System', message: 'Slow down: you are sending messages too fast.', timestamp: now });
    }
    recent.push(now);
    chatTimes.set(socket.id, recent);

    // React escapes text on render, so the raw message is sent as-is.
    io.to(ctx.roomId).emit('chatMessage', { username: ctx.player.username, message: text, timestamp: now });
  });

  on(socket, 'leaveRoom', (payload) => {
    const roomId = sanitizeRoomId(payload?.roomId);
    if (!roomId || socket.data.roomId !== roomId) return;
    socket.leave(roomId);
    socket.data.roomId = null;
    removePlayerFromRoom(roomId, socket.id);
    socket.emit('roomLeftConfirmation');
  });

  socket.on('disconnect', () => {
    hintCooldown.delete(socket.id);
    hintInFlight.delete(socket.id);
    chatTimes.delete(socket.id);
    const roomId = socket.data.roomId;
    const room = roomId && rooms[roomId];
    const player = room && room.players[socket.id];
    if (!player) return;

    player.disconnected = true;
    player.disconnectTimer = setTimeout(() => removePlayerFromRoom(roomId, socket.id), DISCONNECT_GRACE_MS);
    scheduleSave();
    broadcastRoom(roomId);
    systemMessage(roomId, `${player.username} lost connection. They have a minute or two to reconnect…`);
  });
});

// ---------- HTTP endpoints ----------
app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: Object.keys(rooms).length, uptimeSec: Math.round(process.uptime()) });
});

// Wikipedia rate limits and outages never reach the browser as a 429: the wiki layer retries
// within a budget, serves stale copies when it can, and only then answers 503 with Retry-After.
function sendUpstreamError(res, err) {
  if (wiki.isBusyError(err)) {
    res.set('Retry-After', String(err.retryAfterSec));
    return res.status(503).json({ error: 'Wikipedia is busy right now. Retrying…', retryAfterSec: err.retryAfterSec });
  }
  console.error('Upstream error:', err.message);
  return res.status(502).json({ error: 'Wikipedia could not be reached.' });
}

app.get('/api/article', async (req, res) => {
  const title = sanitizeTitle(req.query.title);
  if (!title) return res.status(400).json({ error: 'Title required' });
  try {
    const data = await wiki.getRendered(title);
    if (!data) return res.status(404).json({ error: 'Article not found' });
    res.json({ title: data.title, pageid: data.pageid, html: data.html });
  } catch (err) {
    sendUpstreamError(res, err);
  }
});

app.get('/api/wiki-summary', async (req, res) => {
  const title = sanitizeTitle(req.query.title);
  if (!title) return res.status(400).json({ error: 'Title required' });
  try {
    const data = await wiki.getSummary(title);
    if (!data) return res.status(404).json({ error: 'Summary not found' });
    res.json(data);
  } catch (err) {
    sendUpstreamError(res, err);
  }
});

// ---------- Background maintenance ----------
setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of Object.entries(rooms)) {
    if (room.status === 'playing' && room.roundEndsAt && now >= room.roundEndsAt) {
      endRound(roomId, 'timeout');
    }
  }
}, 1000);

setInterval(() => {
  const now = Date.now();
  for (const [roomId, room] of Object.entries(rooms)) {
    const idle = now - new Date(room.lastActivity || 0).getTime() > ROOM_IDLE_PRUNE_MS;
    if (idle && Object.keys(room.players).length === 0) {
      delete rooms[roomId];
      scheduleSave();
    }
  }
}, 10 * 60 * 1000);

function shutdown() {
  saveNow();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => console.log(`WikiRace server running on port ${PORT}`));

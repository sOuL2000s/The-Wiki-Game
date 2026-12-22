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
const CLOSENESS_TIMEOUT_MS = 6000;
const DEFAULT_HINT_MODE = process.env.HINT_MODE === 'smart' ? 'smart' : 'heuristic';
const HINT_MODES = ['heuristic', 'smart'];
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

// ---------- Room state ----------
const rooms = loadRoomsFromDisk();
const pendingRooms = new Map();   // roomId -> Promise, guards concurrent creation
const hintCooldown = new Map();   // socket.id -> last hint timestamp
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
    hintMode: DEFAULT_HINT_MODE,
    lastActivity: new Date(),
  };
}

async function pickStartAndGoal() {
  const start = await wiki.getRandomArticle();
  let goal = await wiki.getRandomArticle();
  for (let i = 0; i < 5 && wiki.sameTitle(start.title, goal.title); i++) {
    goal = await wiki.getRandomArticle();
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
  player.points -= 10;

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

// Hints: heuristic (default) or the solver's next click (HINT_MODE=smart).
async function heuristicHints(current, goal) {
  const [cur, inLinks, summary, categories] = await Promise.all([
    wiki.getRendered(current),
    wiki.getInLinks(goal),
    wiki.getSummary(goal),
    wiki.getCategories(goal),
  ]);
  if (!cur) return ['Try navigating to a more general topic first.'];

  const links = cur.links;
  if (links.some((l) => wiki.sameTitle(l, goal))) return [goal];

  const sources = new Set((inLinks?.sources || []).map((s) => s.toLowerCase()));
  const direct = links.filter((l) => sources.has(l.toLowerCase()));
  if (direct.length > 0) return direct.sort((a, b) => a.length - b.length).slice(0, 2);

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
  if (scored.length > 0) return scored.slice(0, 2).map((i) => i.link);

  const catHints = links.filter((link) => {
    const l = link.toLowerCase();
    return categories.some((c) => l.includes(c) || c.includes(l));
  });
  if (catHints.length > 0) return catHints.slice(0, 2);

  return ['Try navigating to a more general topic first.'];
}

async function computeHints(current, goal, mode) {
  if (mode === 'smart') {
    const sol = await solvePath(current, goal, wikiApi, { timeoutMs: 8000, maxAttempts: 2 }).catch(() => null);
    if (sol && sol.found && sol.path.length > 1) return [sol.path[1]];
  }
  return heuristicHints(current, goal).catch((err) => {
    console.error('Hint generation failed:', err.message);
    return ['Try a related major category.'];
  });
}

// ---------- Socket.IO ----------
const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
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
  const source = await wiki.getRendered(fromArticle);
  if (!source) {
    return emitNavError(socket, `Couldn't check the links on "${fromArticle}". Try again.`, target, true);
  }
  if (!source.links.some((l) => wiki.sameTitle(l, target))) {
    return emitNavError(socket, `"${target}" isn't a link on this page.`, target, false);
  }

  const dest = await wiki.getRendered(target);
  if (!dest) {
    return emitNavError(socket, `Oops! We couldn't load "${target}". It might have been deleted, renamed, or there was a temporary issue.`, target, true);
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
    room.roundEndsAt = room.startTime + ROUND_DURATION_MS;
    room.endReason = null;
    room.finalRanking = null;
    touch(room);
    scheduleSave();
    broadcastRoom(roomId);
    systemMessage(roomId, `Race started! You have ${Math.round(ROUND_DURATION_MS / 60000)} minute(s).`);
  });

  on(socket, 'playAgain', async (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    if (!room || room.hostId !== socket.id || room.busy) return;
    const roomId = socket.data.roomId;

    room.busy = true;
    try {
      const pair = await pickStartAndGoal();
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

  // Host picks the hint style for the room. Only while the lobby is open, so a round is never re-scored mid-race.
  on(socket, 'setHintMode', (payload) => {
    const room = roomForSocket(socket, payload?.roomId);
    const mode = payload?.mode;
    if (!room || room.hostId !== socket.id || room.status !== 'waiting') return;
    if (!HINT_MODES.includes(mode)) return;
    room.hintMode = mode;
    touch(room);
    scheduleSave();
    broadcastRoom(socket.data.roomId);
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
    const dest = await wiki.getRendered(previous);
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
    if (room.status !== 'playing' || player.finished) return;

    const now = Date.now();
    if (now - (hintCooldown.get(socket.id) || 0) < HINT_COOLDOWN_MS) return;
    hintCooldown.set(socket.id, now);

    player.hintCount += 1;
    player.points -= 50;
    touch(room);
    scheduleSave();
    broadcastRoom(roomId);

    const hints = await computeHints(player.currentArticle, room.goalArticle, room.hintMode);
    socket.emit('hintResult', { hints });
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

app.get('/api/article', async (req, res) => {
  const title = sanitizeTitle(req.query.title);
  if (!title) return res.status(400).json({ error: 'Title required' });
  try {
    const data = await wiki.getRendered(title);
    if (!data) return res.status(404).json({ error: 'Article not found' });
    res.json({ title: data.title, pageid: data.pageid, html: data.html });
  } catch (err) {
    res.status(502).json({ error: `Wikipedia is unavailable right now (${err.message})` });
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
    res.status(502).json({ error: `Wikipedia is unavailable right now (${err.message})` });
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

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const PORT = 4300 + Math.floor(Math.random() * 500);
const URL = `http://localhost:${PORT}`;
const DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wikirace-')), 'rooms.json');

let child;
const sockets = [];

function startServer() {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, ['-r', './test/fake-wiki.js', 'server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        FAKE_RANDOM: 'Alpha,Omega',
        DATA_FILE,
        ROUND_DURATION_MS: '60000',
        SOLVER_TIMEOUT_MS: '10000',
        DISCONNECT_GRACE_MS: '2000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start:\n' + out)), 10000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('running on port')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (d) => { out += d; });
  });
}

function connect(name) {
  const s = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  s.name = name;
  s.lastRoom = null;
  s.on('roomUpdate', (r) => { s.lastRoom = r; });
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

// Resolves with the first event payload that satisfies `pred` (or throws on timeout).
function waitFor(s, event, pred = () => true, ms = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off(event, handler);
      reject(new Error(`timeout waiting for ${event} on ${s.name}`));
    }, ms);
    const handler = (payload) => {
      if (!pred(payload)) return;
      clearTimeout(timer);
      s.off(event, handler);
      resolve(payload);
    };
    s.on(event, handler);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves with the room state once it satisfies `pred`, checking the most recent
// state first so an update that already arrived is not missed.
function until(s, pred, ms = 8000) {
  if (s.lastRoom && pred(s.lastRoom)) return Promise.resolve(s.lastRoom);
  return waitFor(s, 'roomUpdate', pred, ms);
}

// Forces a fresh roomUpdate: re-joining as an already-connected player just re-broadcasts.
function snapshot(s, roomId, username) {
  const next = waitFor(s, 'roomUpdate', (r) => r.players[s.id]);
  s.emit('joinRoom', { roomId, username });
  return next;
}

test.before(async () => {
  await startServer();
});

test.after(() => {
  for (const s of sockets) s.disconnect();
  if (child) child.kill('SIGTERM');
  fs.rmSync(path.dirname(DATA_FILE), { recursive: true, force: true });
});

test('full round: join, AI solution, validated navigation, finish, ranking', async () => {
  const alice = await connect('alice');
  const bob = await connect('bob');

  // Alice creates the room; the solver runs in the background.
  const joinedA = waitFor(alice, 'roomUpdate', (r) => r.players[alice.id]);
  alice.emit('joinRoom', { roomId: '12345', username: 'Alice' });
  let room = await joinedA;
  assert.equal(room.startArticle, 'Alpha');
  assert.equal(room.goalArticle, 'Omega');
  assert.equal(room.hostId, alice.id);

  // The AI solution arrives quickly and is a verified 2-click path.
  room = await until(alice, (r) => r.aiSolving === false && r.aiSolution);
  assert.equal(room.aiSolution.found, true);
  assert.deepEqual(room.aiSolution.path, ['Alpha', 'Mid', 'Omega']);
  assert.equal(room.aiSolution.clicks, 2);

  // Bob joins.
  const bobIn = waitFor(bob, 'roomUpdate', (r) => r.players[bob.id]);
  bob.emit('joinRoom', { roomId: '12345', username: 'Bobby' });
  room = await bobIn;
  assert.equal(Object.keys(room.players).length, 2);

  // Start the race.
  const started = waitFor(alice, 'roomUpdate', (r) => r.status === 'playing');
  alice.emit('startGame', { roomId: '12345' });
  room = await started;
  assert.ok(room.roundEndsAt > Date.now());

  // Anti-cheat: a link that is not on the page is refused, and not retryable.
  const navErr = waitFor(alice, 'articleNavigationError');
  alice.emit('navigate', { roomId: '12345', targetTitle: 'Zeta' });
  const err = await navErr;
  assert.equal(err.retryable, false);
  assert.match(err.message, /isn't a link on this page/);

  // A clickable link moves the player and counts one click.
  let moved = waitFor(alice, 'roomUpdate', (r) => r.players[alice.id].clicks === 1);
  alice.emit('navigate', { roomId: '12345', targetTitle: 'Mid' });
  room = await moved;
  assert.equal(room.players[alice.id].currentArticle, 'Mid');

  // Reaching the goal finishes Alice with 2 clicks.
  const aliceDone = waitFor(alice, 'roomUpdate', (r) => r.players[alice.id].finished);
  alice.emit('navigate', { roomId: '12345', targetTitle: 'Omega' });
  room = await aliceDone;
  assert.equal(room.players[alice.id].clicks, 2);
  assert.equal(room.players[alice.id].lost, false);
  assert.equal(room.status, 'playing', 'round continues until everyone finishes');

  // Bob finishes too, which ends the round.
  bob.emit('navigate', { roomId: '12345', targetTitle: 'Beta' });
  await waitFor(bob, 'roomUpdate', (r) => r.players[bob.id].clicks === 1);
  // The round is marked finished first; the ranking follows after distances are measured.
  const finishedP = waitFor(bob, 'roomUpdate', (r) => r.status === 'finished' && r.finalRanking);
  bob.emit('navigate', { roomId: '12345', targetTitle: 'Omega' });
  room = await finishedP;

  assert.equal(room.endReason, 'allFinished');
  assert.equal(room.finalRanking.length, 2);
  assert.equal(room.finalRanking[0].username, 'Alice', 'same clicks: earlier finisher ranks first');
  assert.equal(room.finalRanking[0].closeness, 0);

  // After the round is over, a forged navigate changes nothing.
  alice.emit('navigate', { roomId: '12345', targetTitle: 'Gamma' });
  await sleep(300);
  const check = await snapshot(alice, '12345', 'Alice');
  assert.equal(check.players[alice.id].clicks, 2);
});

test('joining validation and chat safety', async () => {
  const carol = await connect('carol');

  const bad = waitFor(carol, 'joinError');
  carol.emit('joinRoom', { roomId: 'abc', username: 'x' });
  assert.match((await bad).message, /Room code/);

  const badName = waitFor(carol, 'joinError');
  carol.emit('joinRoom', { roomId: '12345', username: '<script>' });
  assert.match((await badName).message, /name/);

  // Bobby is still connected in room 12345, so the name is taken.
  const taken = waitFor(carol, 'joinError');
  carol.emit('joinRoom', { roomId: '12345', username: 'Bobby' });
  assert.match((await taken).message, /already in this room/);

  // Chat is delivered raw; React escapes it on the client.
  await snapshot(carol, '12345', 'Carol');
  const chat = waitFor(carol, 'chatMessage', (m) => m.message === '<b>hi</b>');
  carol.emit('chatMessage', { roomId: '12345', message: '<b>hi</b>' });
  const msg = await chat;
  assert.equal(msg.username, 'Carol');
});

test('hints: heuristic next-step suggestion costs points and is rate limited', async () => {
  const dave = await connect('dave');
  const joined = waitFor(dave, 'roomUpdate', (r) => r.players[dave.id]);
  dave.emit('joinRoom', { roomId: '77777', username: 'Dave' });
  await joined;
  await until(dave, (r) => r.aiSolving === false && r.aiSolution);

  const playingP = waitFor(dave, 'roomUpdate', (r) => r.status === 'playing');
  dave.emit('startGame', { roomId: '77777' });
  await playingP;

  const hintCounted = waitFor(dave, 'roomUpdate', (r) => r.players[dave.id].hintCount === 1);
  const hintReply = waitFor(dave, 'hintResult');
  dave.emit('requestHint', { roomId: '77777' });
  const { hints } = await hintReply;
  assert.ok(Array.isArray(hints) && hints.length > 0);
  assert.ok(hints.some((h) => ['Mid', 'Beta'].includes(h)), `hints were ${hints}`);

  const room = await hintCounted;
  assert.equal(room.players[dave.id].points, -50);

  // Second request inside the cooldown is ignored.
  dave.emit('requestHint', { roomId: '77777' });
  await sleep(400);
  const check = await snapshot(dave, '77777', 'Dave');
  assert.equal(check.players[dave.id].hintCount, 1);
});

test('hint mode is chosen per room by the host, validated, and locked during a race', async () => {
  const erin = await connect('erin');
  const frank = await connect('frank');
  const joined = waitFor(erin, 'roomUpdate', (r) => r.players[erin.id]);
  erin.emit('joinRoom', { roomId: '55555', username: 'Erin' });
  let room = await joined;
  assert.equal(room.hintMode, 'heuristic', 'default comes from HINT_MODE (heuristic here)');

  const fj = waitFor(frank, 'roomUpdate', (r) => r.players[frank.id]);
  frank.emit('joinRoom', { roomId: '55555', username: 'Frank' });
  await fj;

  // A non-host cannot change it.
  frank.emit('setHintMode', { roomId: '55555', mode: 'smart' });
  await sleep(200);
  room = await snapshot(erin, '55555', 'Erin');
  assert.equal(room.hintMode, 'heuristic');

  // Invalid values are ignored.
  erin.emit('setHintMode', { roomId: '55555', mode: 'cheat' });
  await sleep(200);
  room = await snapshot(erin, '55555', 'Erin');
  assert.equal(room.hintMode, 'heuristic');

  // Host switches to smart; everyone sees it.
  const changed = waitFor(frank, 'roomUpdate', (r) => r.hintMode === 'smart');
  erin.emit('setHintMode', { roomId: '55555', mode: 'smart' });
  await changed;

  // Start and check smart hints return the solver's next click.
  const playingP = waitFor(erin, 'roomUpdate', (r) => r.status === 'playing');
  erin.emit('startGame', { roomId: '55555' });
  await playingP;
  const reply = waitFor(erin, 'hintResult');
  erin.emit('requestHint', { roomId: '55555' });
  assert.deepEqual((await reply).hints, ['Mid']);

  // Mid-race the mode cannot change.
  erin.emit('setHintMode', { roomId: '55555', mode: 'heuristic' });
  await sleep(200);
  room = await snapshot(erin, '55555', 'Erin');
  assert.equal(room.hintMode, 'smart');
});

test('HTTP article endpoint returns cleaned, clickable HTML', async () => {
  const res = await fetch(`${URL}/api/article?title=${encodeURIComponent('Mid')}`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.title, 'Mid');
  assert.match(data.html, /data-title="Omega"/);
  assert.doesNotMatch(data.html, /data-title="Zeta"/, 'navbox-only links are not clickable');
  assert.doesNotMatch(data.html, /data-title="Ref"/, 'References section is removed');
  assert.doesNotMatch(data.html, /data-title="File:/, 'File links are not in-game navigation');
  assert.match(data.html, /target="_blank"/, 'external links open in a new tab');
  assert.doesNotMatch(data.html, /redlink=1/, 'red links are unwrapped');
  assert.doesNotMatch(data.html, /<script|style=/i);

  const bad = await fetch(`${URL}/api/article?title=`);
  assert.equal(bad.status, 400);
});

test('health endpoint reports status', async () => {
  const res = await fetch(`${URL}/health`);
  const data = await res.json();
  assert.equal(data.ok, true);
});

test('host controls race length, costs, hint cap and articles; guests cannot; bad input is rejected', async () => {
  const host = await connect('hostsettings');
  const guest = await connect('guestsettings');
  const hj = waitFor(host, 'roomUpdate', (r) => r.players[host.id]);
  host.emit('joinRoom', { roomId: '88888', username: 'Hosty' });
  let room = await hj;
  // Defaults come from the env used by this test run (ROUND_DURATION_MS=60000, HINT_COST unset).
  assert.equal(room.roundSeconds, 60);
  assert.equal(room.hintCost, 50);
  assert.equal(room.clickCost, 10);
  assert.equal(room.maxHints, 0);

  const gj = waitFor(guest, 'roomUpdate', (r) => r.players[guest.id]);
  guest.emit('joinRoom', { roomId: '88888', username: 'Guesty' });
  await gj;

  // A guest cannot change settings.
  guest.emit('setRoomSettings', { roomId: '88888', settings: { roundSeconds: 120 } });
  await sleep(200);
  room = await snapshot(host, '88888', 'Hosty');
  assert.equal(room.roundSeconds, 60);

  // The host sets a 2-minute race, a 25-point hint, one hint per racer, and a 5-point click cost.
  const changed = waitFor(guest, 'roomUpdate', (r) => r.roundSeconds === 120 && r.hintCost === 25 && r.maxHints === 1);
  host.emit('setRoomSettings', { roomId: '88888', settings: { roundSeconds: 120, hintCost: 25, maxHints: 1, clickCost: 5 } });
  room = await changed;
  assert.equal(room.clickCost, 5);

  // One bad field rejects the whole update.
  const rejected = waitFor(host, 'settingsError');
  host.emit('setRoomSettings', { roomId: '88888', settings: { roundSeconds: 999999, hintCost: 10 } });
  assert.match((await rejected).message, /Race length/);
  room = await snapshot(host, '88888', 'Hosty');
  assert.equal(room.hintCost, 25, 'the valid field in a rejected update is not applied');

  // Articles: an unknown title is rejected; a real one is pinned.
  const missing = waitFor(host, 'settingsError');
  host.emit('setArticles', { roomId: '88888', start: 'Nope' });
  assert.match((await missing).message, /doesn't exist/);
  const pinned = waitFor(guest, 'roomUpdate', (r) => r.startArticle === 'Gamma' && r.startPinned === true);
  host.emit('setArticles', { roomId: '88888', start: 'Gamma' });
  await pinned;
  const restored = waitFor(guest, 'roomUpdate', (r) => r.startArticle === 'Alpha' && r.startPinned === true);
  host.emit('setArticles', { roomId: '88888', start: 'Alpha' });
  await restored;

  // Race length is applied when the race starts.
  const playing = waitFor(host, 'roomUpdate', (r) => r.status === 'playing');
  host.emit('startGame', { roomId: '88888' });
  room = await playing;
  assert.equal(room.roundEndsAt - room.startTime, 120000);

  // The first hint costs 25 and is delivered; the second is refused by the per-racer cap and costs nothing.
  const first = waitFor(host, 'hintResult');
  host.emit('requestHint', { roomId: '88888' });
  const r1 = await first;
  assert.equal(r1.ok, true);
  assert.equal(r1.cost, 25);
  assert.ok(r1.hints.length > 0);

  await sleep(2100); // past the per-request cooldown
  const second = waitFor(host, 'hintResult');
  host.emit('requestHint', { roomId: '88888' });
  const r2 = await second;
  assert.equal(r2.ok, false);
  assert.match(r2.message, /used all 1 hint/);
  room = await snapshot(host, '88888', 'Hosty');
  assert.equal(room.players[host.id].hintCount, 1);
  assert.equal(room.players[host.id].points, -25, 'only the delivered hint was charged');
});

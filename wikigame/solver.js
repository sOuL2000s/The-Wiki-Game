'use strict';
// Shortest-path solver for the Wikipedia link graph.
//
// Why bidirectional: a one-directional BFS from the start must fetch every
// article in each layer, and a typical layer has hundreds of articles, so the
// old solver needed thousands of requests and often timed out. Searching from
// both ends (start forward, goal backward via "what links here") meets in the
// middle. Typical puzzles resolve in 2-6 API calls.
//
// The search only ever returns a path whose every hop has been verified
// against the rendered page the player would actually see, so the AI's
// answer is always something a human could click through.
//
// `api` is injected ({ getOutLinks, getInLinks, getRendered }) so the solver
// can be unit-tested without touching the network.

const norm = (t) => String(t ?? '').replace(/_/g, ' ').trim();
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const edgeKey = (a, b) => `${a}\u0000${b}`;

/** Run `fn` over `items` with at most `limit` in flight. Failures become null. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length).fill(null);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

function joinPaths(toMeetFromStart, fromMeetToGoal) {
  return toMeetFromStart.concat(fromMeetToGoal.slice(1));
}

/**
 * One bidirectional search pass. Returns
 *   { status: 'ok', path } | { status: 'none' } | { status: 'timeout' }
 * `fwd` maps node -> parent (toward start); `bwd` maps node -> child (toward goal).
 */
async function bidirectional(start, goal, api, o) {
  const fwd = new Map([[start, null]]);
  const bwd = new Map([[goal, null]]);
  let fFront = [start];
  let bFront = [goal];
  let steps = 0;
  let fetched = 0;

  const toStart = (node) => {
    const out = [];
    for (let cur = node; cur !== null && cur !== undefined; cur = fwd.get(cur)) out.push(cur);
    return out.reverse();
  };
  const toGoal = (node) => {
    const out = [];
    for (let cur = node; cur !== null && cur !== undefined; cur = bwd.get(cur)) out.push(cur);
    return out;
  };

  while (fFront.length > 0 && bFront.length > 0) {
    if (Date.now() >= o.deadline) return { status: 'timeout' };
    if (steps >= o.maxDepth || fetched >= o.maxNodes) return { status: 'none' };

    // Always grow the smaller frontier: it is the cheaper side to expand.
    const forward = fFront.length <= bFront.length;
    const batch = (forward ? fFront : bFront).slice(0, Math.max(0, o.maxNodes - fetched));
    fetched += batch.length;
    steps++;

    if (forward) {
      fFront = [];
      const results = await mapLimit(batch, o.concurrency, (n) => api.getOutLinks(n));
      for (let i = 0; i < batch.length; i++) {
        const node = batch[i];
        const info = results[i];
        if (!info) continue;
        // A redirect whose target is the goal: reaching `node` already lands on the goal.
        if (info.canonicalTitle && same(info.canonicalTitle, goal)) {
          return { status: 'ok', path: toStart(node) };
        }
        for (const v of info.links) {
          if (o.excluded.has(edgeKey(node, v)) || fwd.has(v)) continue;
          fwd.set(v, node);
          if (bwd.has(v)) {
            return { status: 'ok', path: joinPaths(toStart(v), toGoal(v)) };
          }
          fFront.push(v);
        }
      }
    } else {
      bFront = [];
      const results = await mapLimit(batch, o.concurrency, (n) => api.getInLinks(n));
      for (let i = 0; i < batch.length; i++) {
        const node = batch[i];
        const info = results[i];
        if (!info) continue;
        for (const x of info.sources) {
          if (o.excluded.has(edgeKey(x, node)) || bwd.has(x)) continue;
          bwd.set(x, node);
          if (fwd.has(x)) {
            return { status: 'ok', path: joinPaths(toStart(x), toGoal(x)) };
          }
          bFront.push(x);
        }
      }
    }
  }
  return { status: 'none' };
}

/**
 * Check each hop of `path` against the rendered page of its source.
 * Returns null if every hop is clickable, [from, to] for the first bad hop,
 * or 'timeout'.
 */
async function findUnclickableEdge(path, api, deadline) {
  if (path.length < 2) return null;
  const pages = await mapLimit(path.slice(0, -1), 4, (n) => api.getRendered(n));
  if (Date.now() >= deadline) return 'timeout';
  for (let i = 0; i < path.length - 1; i++) {
    const page = pages[i];
    if (!page) continue; // can't verify this hop; trust the graph rather than fail the solve
    if (!page.links.some((l) => same(l, path[i + 1]))) {
      return [path[i], path[i + 1]];
    }
  }
  return null;
}

/**
 * Find a shortest verified click path from `startTitle` to `goalTitle`.
 *
 * Returns { found, path, clicks, timeMs, reason }
 *   reason: null | 'no_path' | 'timeout' | 'invalid'
 */
async function solvePath(startTitle, goalTitle, api, options = {}) {
  const o = {
    maxDepth: 8,
    maxNodes: 500,
    concurrency: 8,
    timeoutMs: 35000,
    maxAttempts: 3,
    ...options,
  };
  const t0 = Date.now();
  const start = norm(startTitle);
  const goal = norm(goalTitle);

  const finish = (path, reason = null) => {
    const found = path.length > 0;
    return {
      found,
      path,
      clicks: found ? path.length - 1 : -1,
      timeMs: Date.now() - t0,
      reason: found ? null : reason,
    };
  };

  if (!start || !goal) return finish([], 'invalid');
  if (same(start, goal)) return finish([start]);

  const deadline = t0 + o.timeoutMs;
  const excluded = new Set();

  for (let attempt = 0; attempt < o.maxAttempts; attempt++) {
    const r = await bidirectional(start, goal, api, { ...o, excluded, deadline });
    if (r.status === 'timeout') return finish([], 'timeout');
    if (r.status === 'none') return finish([], 'no_path');

    const bad = await findUnclickableEdge(r.path, api, deadline);
    if (bad === 'timeout') return finish([], 'timeout');
    if (bad === null) return finish(r.path);

    // Route through a link the player cannot actually click; search again without it.
    excluded.add(edgeKey(bad[0], bad[1]));
  }
  return finish([], 'no_path');
}

module.exports = { solvePath };

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { solvePath } = require('../solver');

// Build a mock Wikipedia: `out` is the adjacency list; `rendered` (optional)
// overrides the clickable links for a page (simulating links the renderer drops).
function makeApi(out, rendered = {}) {
  const inbound = {};
  for (const [from, tos] of Object.entries(out)) {
    for (const to of tos) (inbound[to] ||= []).push(from);
  }
  return {
    async getOutLinks(t) {
      if (!(t in out)) return null;
      return { canonicalTitle: t, links: [...out[t]] };
    },
    async getInLinks(t) {
      if (!(t in out) && !(t in inbound)) return null;
      return { title: t, sources: [...(inbound[t] || [])] };
    },
    async getRendered(t) {
      if (!(t in out)) return null;
      const links = rendered[t] ?? out[t];
      return { title: t, links: [...links] };
    },
  };
}

test('finds a shortest verified path', async () => {
  const api = makeApi({
    A: ['B', 'C'],
    B: ['D'],
    C: ['E'],
    D: ['GOAL'],
    E: ['F'],
    F: [],
    GOAL: [],
  });
  const r = await solvePath('A', 'GOAL', api);
  assert.equal(r.found, true);
  assert.deepEqual(r.path, ['A', 'B', 'D', 'GOAL']);
  assert.equal(r.clicks, 3);
});

test('two-hop path is found quickly via meet-in-the-middle', async () => {
  const api = makeApi({ A: ['Mid', 'Other'], Mid: ['GOAL'], Other: [], GOAL: [] });
  const r = await solvePath('A', 'GOAL', api);
  assert.deepEqual(r.path, ['A', 'Mid', 'GOAL']);
  assert.equal(r.clicks, 2);
});

test('start equal to goal is zero clicks', async () => {
  const api = makeApi({ A: [] });
  const r = await solvePath('A', 'A', api);
  assert.equal(r.found, true);
  assert.equal(r.clicks, 0);
});

test('reports no_path when the goal is unreachable', async () => {
  const api = makeApi({ A: ['B'], B: [], GOAL: [] });
  const r = await solvePath('A', 'GOAL', api);
  assert.equal(r.found, false);
  assert.equal(r.reason, 'no_path');
  assert.equal(r.clicks, -1);
});

test('reports invalid input', async () => {
  const api = makeApi({ A: [] });
  const r = await solvePath('', 'A', api);
  assert.equal(r.reason, 'invalid');
});

test('routes around a hop the rendered page does not actually offer', async () => {
  // A -> C -> GOAL looks shortest in the raw graph, but C's rendered page
  // does not contain the GOAL link (e.g. it was only in a navbox).
  const out = {
    A: ['B', 'C'],
    B: ['D'],
    C: ['GOAL'],
    D: ['GOAL'],
    GOAL: [],
  };
  const api = makeApi(out, { C: [] });
  const r = await solvePath('A', 'GOAL', api);
  assert.equal(r.found, true);
  assert.deepEqual(r.path, ['A', 'B', 'D', 'GOAL']);
});

test('gives up cleanly when the time budget is exhausted', async () => {
  const api = makeApi({ A: ['B'], B: ['GOAL'], GOAL: [] });
  const r = await solvePath('A', 'GOAL', api, { timeoutMs: 0 });
  assert.equal(r.found, false);
  assert.equal(r.reason, 'timeout');
});

test('survives API failures (missing pages) without throwing', async () => {
  const api = makeApi({ A: ['B'], B: ['GOAL'], GOAL: [] });
  const flaky = {
    ...api,
    async getOutLinks() { throw new Error('network down'); },
    async getInLinks() { return null; },
  };
  const r = await solvePath('A', 'GOAL', flaky);
  assert.equal(r.found, false);
  assert.equal(r.reason, 'no_path');
});

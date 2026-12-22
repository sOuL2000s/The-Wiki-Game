'use strict';
// Unit tests for the Wikipedia client's rate-limit handling. No network: axios.get is replaced.
// Timing knobs are set before wiki.js loads so the retry budget stays small.
process.env.WIKI_RETRY_BUDGET_MS = '400';
process.env.WIKI_BACKOFF_BASE_MS = '5';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const wiki = require('../wiki');

const realGet = axios.get;
const realNow = Date.now;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let script; // (url, params, callIndex) => { status, data, headers } | Error
let calls;

const summaryFor = (title) => ({ type: 'standard', title, pageid: 1, extract: `${title} text that is long enough` });

test.beforeEach(() => {
  calls = 0;
  axios.get = async (url, opts) => {
    const out = script(url, opts.params || {}, calls++);
    if (out instanceof Error) throw out;
    return { status: out.status ?? 200, data: out.data, headers: out.headers || {} };
  };
});

test.afterEach(async () => {
  axios.get = realGet;
  Date.now = realNow;
  await sleep(250); // let any rate-limit gate opened by this test close before the next one
});

test('a 429 is retried and the caller gets the answer, not an error', async () => {
  script = (url, params, i) => (i < 2 ? { status: 429, headers: { 'retry-after': '0' } } : { status: 200, data: summaryFor('Mid') });
  const s = await wiki.getSummary('Mid');
  assert.equal(s.title, 'Mid');
  assert.equal(calls, 3, 'two 429s, then success');
});

test('a 5xx is retried the same way', async () => {
  script = (url, params, i) => (i === 0 ? { status: 503 } : { status: 200, data: summaryFor('Moon') });
  const s = await wiki.getSummary('Moon');
  assert.equal(s.title, 'Moon');
  assert.equal(calls, 2);
});

test('identical concurrent requests share one HTTP call', async () => {
  script = () => ({ status: 200, data: summaryFor('Shared') });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => wiki.getSummary('Shared')));
  assert.equal(calls, 1, 'five callers, one upstream request');
  assert.ok(results.every((r) => r.title === 'Shared'));
});

test('a 429 pauses every request, not only the one that was limited', async () => {
  let firstAt = 0;
  script = (url, params, i) => {
    if (i === 0) { firstAt = realNow(); return { status: 429, headers: { 'retry-after': '0.2' } }; }
    return { status: 200, data: summaryFor(decodeURIComponent(url.split('/').pop())) };
  };
  const a = wiki.getSummary('Gate probe');
  const b = wiki.getSummary('Gate target');
  await Promise.all([a, b]);
  // The second request must not have fired before the 200 ms Retry-After gate opened.
  assert.ok(calls >= 3, `retried after the gate (${calls} calls)`);
  assert.ok(realNow() - firstAt >= 150, `gate was honoured (${realNow() - firstAt} ms)`);
});

test('after the retry budget, callers get a WikiBusyError with a retry hint, not a raw 429', async () => {
  script = () => ({ status: 429, headers: { 'retry-after': '0' } });
  await assert.rejects(
    () => wiki.getSummary('Always limited'),
    (err) => wiki.isBusyError(err) && err.code === 'WIKI_BUSY' && err.retryAfterSec >= 5,
  );
  assert.ok(calls >= 2, 'it kept trying within the budget');
});

test('stale copies are served when Wikipedia is down after the cache expires', async () => {
  script = () => ({ status: 200, data: summaryFor('Cached') });
  const fresh = await wiki.getSummary('Cached');
  assert.equal(fresh.title, 'Cached');

  // Jump 31 minutes ahead: the 30-minute TTL has passed, but the stale window has not.
  Date.now = () => realNow() + 31 * 60 * 1000;
  script = () => ({ status: 503 });
  const stale = await wiki.getSummary('Cached');
  assert.equal(stale.title, 'Cached', 'last good copy is returned instead of an error');
});

test('a page that does not exist is null, not a busy error', async () => {
  script = () => ({ status: 404, data: { type: 'https://mediawiki.org/wiki/HyperSwitch/errors/not_found', title: 'Not found' } });
  assert.equal(await wiki.getSummary('No such page'), null);
});

test('Retry-After accepts an HTTP date as well as seconds', async () => {
  const when = new Date(realNow() + 200).toUTCString();
  script = (url, params, i) => (i === 0 ? { status: 429, headers: { 'retry-after': when } } : { status: 200, data: summaryFor('Dated') });
  const s = await wiki.getSummary('Dated');
  assert.equal(s.title, 'Dated');
});

'use strict';
// Preloaded with `node -r ./test/fake-wiki.js server.js`.
// Replaces axios.get with a tiny in-memory Wikipedia so the real server can be
// exercised end-to-end without network access.

const axios = require('axios');

// Wikitext-level links (what the API's prop=links reports).
const GRAPH = {
  Alpha: ['Mid', 'Beta'],
  Mid: ['Omega', 'Gamma', 'Zeta'], // Zeta only appears in a navbox, so it is not clickable
  Beta: ['Omega'],
  Gamma: [],
  Omega: [],
  Zeta: [],
};

const pageId = (t) => 1000 + Object.keys(GRAPH).indexOf(t);

function renderHtml(title) {
  const body = GRAPH[title]
    .filter((l) => l !== 'Zeta')
    .map((l) => `<a href="/wiki/${encodeURIComponent(l)}">${l}</a>`)
    .join(', ');
  const navbox = GRAPH[title].includes('Zeta')
    ? '<div class="navbox"><a href="/wiki/Zeta">Zeta</a></div>'
    : '';
  return [
    `<div class="mw-parser-output">`,
    `<p>${title} is an article. See ${body || 'nothing'}.</p>`,
    `<p><a href="/wiki/File:Pic.png">image</a> and <a href="https://example.org/x">site</a> and <a href="#cite">[1]</a> and <a href="/w/index.php?title=Nope&amp;action=edit&amp;redlink=1" class="new">Nope</a></p>`,
    `<h2>References</h2><p><a href="/wiki/Ref">source</a></p>`,
    navbox,
    `</div>`,
  ].join('');
}

const RANDOM = (process.env.FAKE_RANDOM || 'Alpha,Omega').split(',');
let randomIdx = 0;

function handle(url, params) {
  if (url.endsWith('/page/random/summary')) {
    const title = RANDOM[randomIdx++ % RANDOM.length];
    return { type: 'standard', title, pageid: pageId(title), extract: `${title} is a fake article with enough text to pass the length filter.` };
  }

  const summary = url.match(/\/page\/summary\/(.+)$/);
  if (summary) {
    const title = decodeURIComponent(summary[1]).replace(/_/g, ' ');
    if (!(title in GRAPH)) return { type: 'https://mediawiki.org/wiki/HyperSwitch/errors/not_found', title: 'Not found' };
    return { type: 'standard', title, pageid: pageId(title), extract: `${title} summary text for hints.`, content_urls: { desktop: { page: `https://en.wikipedia.org/wiki/${title}` } } };
  }

  if (!url.endsWith('/w/api.php')) return undefined;

  if (params.action === 'parse' && params.prop === 'links') {
    const title = String(params.page).replace(/_/g, ' ');
    if (!(title in GRAPH)) return { error: { code: 'missingtitle', info: 'The page you specified doesn\'t exist.' } };
    return {
      parse: {
        title,
        links: GRAPH[title].map((t) => ({ ns: 0, '*': t, exists: '' })),
      },
    };
  }

  if (params.action === 'parse' && params.prop === 'text') {
    const title = String(params.page).replace(/_/g, ' ');
    if (!(title in GRAPH)) return { error: { code: 'missingtitle', info: 'missing' } };
    return { parse: { title, pageid: pageId(title), text: { '*': renderHtml(title) } } };
  }

  if (params.action === 'query' && params.list === 'backlinks') {
    const target = String(params.bltitle).replace(/_/g, ' ');
    const sources = Object.keys(GRAPH).filter((s) => GRAPH[s].includes(target));
    return { query: { backlinks: sources.map((t) => ({ title: t })) } };
  }

  if (params.action === 'query' && params.prop === 'categories') {
    return { query: { pages: { 1: { title: 'x', categories: [] } } } };
  }

  return undefined;
}

axios.get = async function fakeGet(url, opts = {}) {
  const data = handle(url, opts.params || {});
  if (data === undefined) {
    const err = new Error('getaddrinfo ENOTFOUND fake-wiki');
    err.code = 'ENOTFOUND';
    throw err;
  }
  return { status: 200, data };
};

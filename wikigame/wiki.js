'use strict';
// Cached, rate-limited client for the Wikipedia APIs.
//
// Every outbound request goes through a shared concurrency limiter (to be a
// polite API citizen) and a small retry policy (429 / 5xx / timeouts). Results
// are cached in-memory with a TTL, so the solver, hints and article views never
// fetch the same page twice within a short window.

const axios = require('axios');
const cheerio = require('cheerio');

const WIKI_API = 'https://en.wikipedia.org/w/api.php';
const WIKI_REST = 'https://en.wikipedia.org/api/rest_v1';
const CONTACT = process.env.WIKI_CONTACT || 'https://the-wiki-game.netlify.app';
const USER_AGENT = `WikiRace/2.0 (${CONTACT}) axios`;
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.WIKI_MAX_CONCURRENT || '6', 10));
const REQUEST_TIMEOUT_MS = 12000;
const MAX_BACKLINKS = 1500;

const FALLBACK_TITLES = ['Fruit', 'Moon', 'Tree', 'Bridge', 'Mountain', 'River', 'Bicycle', 'Piano', 'Volcano', 'Chess'];

// Namespaces that are not articles. Links into these open Wikipedia in a new tab
// instead of being treated as in-game navigation.
const NON_ARTICLE_NS = new Set([
  'file', 'image', 'category', 'help', 'special', 'talk', 'wikipedia', 'wp', 'template',
  'portal', 'draft', 'module', 'book', 'user', 'mediawiki', 'timedtext', 'media', 'topic',
  'project', 'education program',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Titles ----------
function normalizeTitle(t) {
  return String(t ?? '').replace(/_/g, ' ').trim();
}

function sameTitle(a, b) {
  return normalizeTitle(a).toLowerCase() === normalizeTitle(b).toLowerCase();
}

function isNonArticleTitle(title) {
  const i = title.indexOf(':');
  if (i <= 0) return false;
  return NON_ARTICLE_NS.has(title.slice(0, i).trim().toLowerCase());
}

// ---------- Concurrency limiter ----------
let active = 0;
const waiting = [];

function acquire() {
  return new Promise((resolve) => {
    if (active < MAX_CONCURRENT) {
      active++;
      resolve();
    } else {
      waiting.push(resolve);
    }
  });
}

function release() {
  active--;
  const next = waiting.shift();
  if (next) {
    active++;
    next();
  }
}

async function limited(fn) {
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------- TTL + LRU cache ----------
class TtlCache {
  constructor(maxEntries, ttlMs) {
    this.max = maxEntries;
    this.ttl = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expires) {
      this.map.delete(key);
      return undefined;
    }
    // refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + this.ttl });
    if (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
    return value;
  }
}

const renderedCache = new TtlCache(400, 30 * 60 * 1000);
const outLinkCache = new TtlCache(4000, 60 * 60 * 1000);
const inLinkCache = new TtlCache(2000, 60 * 60 * 1000);
const summaryCache = new TtlCache(500, 60 * 60 * 1000);
const categoryCache = new TtlCache(500, 60 * 60 * 1000);

// ---------- HTTP with retries ----------
const FATAL_NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

async function wikiGet(url, params = {}) {
  return limited(async () => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await axios.get(url, {
          params,
          headers: { 'User-Agent': USER_AGENT, 'Api-User-Agent': USER_AGENT },
          timeout: REQUEST_TIMEOUT_MS,
          validateStatus: () => true,
        });
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`Wikipedia responded HTTP ${res.status}`);
        } else {
          return res.data;
        }
      } catch (err) {
        lastErr = err;
        if (FATAL_NETWORK_CODES.has(err.code)) break; // no point retrying a dead network
      }
      if (attempt < 3) await sleep(300 * attempt * attempt + Math.random() * 150);
    }
    throw lastErr || new Error('Wikipedia request failed');
  });
}

// ---------- HTML cleaning ----------
// Classes we keep, because the stylesheet targets them (tables, thumbnails, floats).
const KEEP_CLASSES = new Set(['wikitable', 'sortable', 'thumb', 'thumbinner', 'thumbcaption', 'floatleft', 'floatright', 'center']);

const DROP_SELECTORS = [
  '.mw-editsection', '.infobox', '.navbox', '.navbox-styles', '.sistersitebox', '.noprint',
  '.metadata', '.hatnote', '.ambox', '.dablink', '.portalbox', '.catlinks', '.reflist',
  '.mw-references-wrap', '.references', '.printfooter', '.mw-cite-backlink', '.mw-ui-button',
  '.mw-empty-elt', '.sidebar', '.vertical-navbox', '.authority-control', '.mw-jump-link',
  '.IPA', 'span[lang="en-fonipa"]', 'style', 'script', 'noscript', 'link', 'source',
];

// Sections a reader does not need in a game view (and that add no navigable value).
const SKIP_HEADINGS = new Set([
  'references', 'external links', 'see also', 'further reading', 'notes', 'bibliography',
  'sources', 'footnotes', 'citations', 'works cited', 'external links and further reading',
]);

function setExternal($a, href) {
  let url = href;
  if (url.startsWith('//')) url = 'https:' + url;
  else if (url.startsWith('/')) url = 'https://en.wikipedia.org' + url;
  if (!/^https:\/\//.test(url)) {
    $a.replaceWith($a.contents()); // drop mailto:, javascript:, etc.
    return;
  }
  $a.attr('href', url).attr('target', '_blank').attr('rel', 'noopener noreferrer').removeAttr('title');
}

/**
 * Turn raw Wikipedia HTML into the game's view.
 * - Internal article links become `href="#"` + `data-title="Article name"` (clickable in-game).
 * - Namespace pages (File:, Category:, ...) and external links open in a new tab.
 * - In-page anchors and red links are unwrapped to plain text.
 * Returns { html, links } where `links` is the list of clickable article titles.
 */
function cleanWikipediaHtml(raw) {
  const $ = cheerio.load(String(raw || ''));

  $(DROP_SELECTORS.join(',')).remove();

  // Drop whole "skip" sections (References, See also, ...). Works for both the
  // desktop layout (plain headings) and the mobile layout (<section> wrappers).
  $('h2, h3').each((_, h) => {
    const text = $(h).text().replace(/\[edit\]/gi, '').trim().toLowerCase();
    if (!SKIP_HEADINGS.has(text)) return;
    const tag = (h.tagName || h.name || '').toLowerCase();
    const stopAt = tag === 'h2' ? 'h2' : 'h2,h3';
    $(h).nextUntil(stopAt).addBack().remove();
  });
  $('section').filter((_, s) => $(s).text().trim() === '').remove();

  $('a').each((_, a) => {
    const $a = $(a);
    const href = $a.attr('href') || '';
    const isRedLink = /[?&]redlink=1/.test(href) || $a.hasClass('new');

    if (!href || href.startsWith('#') || isRedLink) {
      $a.replaceWith($a.contents());
      return;
    }

    if (href.startsWith('/wiki/')) {
      let title;
      try {
        title = decodeURIComponent(href.slice(6).split('#')[0]).replace(/_/g, ' ').trim();
      } catch {
        $a.replaceWith($a.contents());
        return;
      }
      if (!title) {
        $a.replaceWith($a.contents());
        return;
      }
      if (isNonArticleTitle(title)) {
        setExternal($a, href);
        return;
      }
      $a.attr('href', '#').attr('data-title', title).removeAttr('title').removeAttr('target').removeAttr('rel');
      return;
    }

    setExternal($a, href);
  });

  $('img').each((_, img) => {
    const $img = $(img);
    let src = $img.attr('src') || '';
    if (src.startsWith('//')) src = 'https:' + src;
    else if (src.startsWith('/')) src = 'https://en.wikipedia.org' + src;
    if (!/^https:\/\//.test(src)) {
      $img.remove();
      return;
    }
    $img.attr('src', src).removeAttr('srcset').removeAttr('width').removeAttr('height').attr('loading', 'lazy');
  });

  // Strip presentational attributes, keeping only the classes the stylesheet uses.
  $('*').each((_, el) => {
    const $el = $(el);
    const keep = ($el.attr('class') || '').split(/\s+/).filter((c) => KEEP_CLASSES.has(c));
    $el.removeAttr('class');
    if (keep.length) $el.attr('class', keep.join(' '));
    $el.removeAttr('style').removeAttr('id').removeAttr('data-mw').removeAttr('data-name');
  });

  $('table').addClass('wiki-table');

  const links = [];
  const seen = new Set();
  $('a[data-title]').each((_, a) => {
    const t = $(a).attr('data-title');
    if (t && !seen.has(t)) {
      seen.add(t);
      links.push(t);
    }
  });

  return { html: $('body').html() || '', links };
}

// ---------- Public API ----------

/** Rendered (cleaned) article for the player view. Follows redirects. */
async function getRendered(title) {
  const key = normalizeTitle(title);
  if (!key) return null;
  const cached = renderedCache.get(key);
  if (cached) return cached;

  const data = await wikiGet(WIKI_API, {
    action: 'parse', page: key, prop: 'text', redirects: 1, mobileformat: 1, format: 'json',
  });
  if (!data || data.error || !data.parse || !data.parse.text) return null;

  const { html, links } = cleanWikipediaHtml(data.parse.text['*']);
  const result = {
    title: normalizeTitle(data.parse.title),
    pageid: data.parse.pageid,
    html,
    links,
  };
  return renderedCache.set(key, result);
}

/**
 * Outgoing article links, from the raw wikitext (superset of what is rendered).
 * Used by the solver for speed. Edges are verified against getRendered() before
 * a path is returned.
 */
async function getOutLinks(title) {
  const key = normalizeTitle(title);
  if (!key) return null;
  const cached = outLinkCache.get(key);
  if (cached) return cached;

  const data = await wikiGet(WIKI_API, { action: 'parse', page: key, prop: 'links', redirects: 1, format: 'json' });
  if (!data || data.error || !data.parse) return null;

  const seen = new Set();
  const links = [];
  for (const l of data.parse.links || []) {
    // formatversion=1: `exists` is present (as "") for existing pages and absent for red links.
    const exists = 'exists' in l ? l.exists !== false : false;
    if (l.ns !== 0 || !exists) continue;
    const t = normalizeTitle(l['*']);
    if (!t || isNonArticleTitle(t) || seen.has(t)) continue;
    seen.add(t);
    links.push(t);
  }
  return outLinkCache.set(key, { canonicalTitle: normalizeTitle(data.parse.title), links });
}

/**
 * Articles that link directly to `title` (non-redirect articles, namespace 0).
 * Paginated and capped to keep hub articles from blowing up the search.
 */
async function getInLinks(title) {
  const key = normalizeTitle(title);
  if (!key) return null;
  const cached = inLinkCache.get(key);
  if (cached) return cached;

  const sources = [];
  const seen = new Set();
  let cont = null;
  for (let page = 0; page < 4; page++) {
    const params = {
      action: 'query', list: 'backlinks', bltitle: key, blnamespace: 0,
      blfilterredir: 'nonredirects', bllimit: 500, format: 'json',
    };
    if (cont) params.blcontinue = cont;
    const data = await wikiGet(WIKI_API, params);
    if (!data || data.error) return null;

    for (const b of data.query?.backlinks || []) {
      const t = normalizeTitle(b.title);
      if (!seen.has(t) && !isNonArticleTitle(t)) {
        seen.add(t);
        sources.push(t);
      }
    }
    cont = data.continue?.blcontinue || null;
    if (!cont || sources.length >= MAX_BACKLINKS) break;
  }
  return inLinkCache.set(key, { title: key, sources });
}

async function getSummary(title) {
  const key = normalizeTitle(title);
  if (!key) return null;
  const cached = summaryCache.get(key);
  if (cached) return cached;
  const data = await wikiGet(`${WIKI_REST}/page/summary/${encodeURIComponent(key)}`);
  if (!data || data.type === 'disambiguation' || !data.extract) return null;
  return summaryCache.set(key, data);
}

async function getCategories(title) {
  const key = normalizeTitle(title);
  if (!key) return [];
  const cached = categoryCache.get(key);
  if (cached) return cached;
  const data = await wikiGet(WIKI_API, { action: 'query', titles: key, prop: 'categories', cllimit: 50, format: 'json' });
  const pages = data?.query?.pages || {};
  const page = Object.values(pages)[0];
  const cats = (page?.categories || [])
    .map((c) => c.title.replace(/^Category:/, '').toLowerCase())
    .filter((c) => !c.includes('articles') && !c.includes('wikipedia') && !c.includes('webarchive'));
  return categoryCache.set(key, cats);
}

/** A random, reasonably substantial article in the main namespace. */
async function getRandomArticle() {
  for (let i = 0; i < 8; i++) {
    try {
      const d = await wikiGet(`${WIKI_REST}/page/random/summary`);
      if (
        d && d.type === 'standard' && d.title && d.pageid &&
        String(d.extract || '').length >= 60 && !isNonArticleTitle(d.title)
      ) {
        return { title: normalizeTitle(d.title), pageid: d.pageid };
      }
    } catch (err) {
      console.error('Random article lookup failed:', err.message);
      break; // network down: stop hammering, use the fallback below
    }
  }
  const title = FALLBACK_TITLES[Math.floor(Math.random() * FALLBACK_TITLES.length)];
  return { title, pageid: null };
}

module.exports = {
  normalizeTitle,
  sameTitle,
  isNonArticleTitle,
  cleanWikipediaHtml,
  getRendered,
  getOutLinks,
  getInLinks,
  getSummary,
  getCategories,
  getRandomArticle,
};

// Shared helpers for M-0003's black-box acceptance tests (docs/specs/DES-0003-bookmarks-notes-search.md, Interfaces).
//
// They drive the bookmark and annotation routes over HTTP with the session cookie and the exact Origin, as the
// DES-0001 and DES-0002 tests do, and read a book's text the way the reader does: TXT from GET /api/books/:id/text,
// an EPUB resource from the content host under a read grant. Nothing here imports the app's code.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request, signIn, startRuntime } from './runtime.mjs';
import { contentGet, openBook } from './books.mjs';

/** A tab id as DES-0003 defines it: 8–64 characters of [A-Za-z0-9_-]. */
export function tabId(prefix = 'acctab') {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

/** A JSON request on the app host with the session cookie and, for writes, the exact Origin. */
export function sendJson(rt, cookie, method, urlPath, body) {
  const options = { method, path: urlPath, cookie };
  if (method !== 'GET') options.origin = rt.origin;
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  return request(rt, options);
}

/** Runs body(current, cookie, restart): restart() kills the runtime and starts a new one on the same data folder. */
export async function withRestartableRuntime(body) {
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  try {
    let cookie = await signIn(rt);
    await body(
      () => rt,
      () => cookie,
      async () => {
        await rt.stop({ keepData: true });
        rt = await startRuntime({ dataDir });
        cookie = await signIn(rt);
        return rt;
      },
    );
  } finally {
    await rt.stop();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Book text, as the reader sees it
// ---------------------------------------------------------------------------------------------------------------

/** The normalised TXT text (txt-norm-v1) that TXT offsets index. */
export async function txtText(rt, cookie, bookId) {
  const response = await request(rt, { path: `/api/books/${bookId}/text`, cookie });
  assert.equal(response.status, 200, `GET /api/books/${bookId}/text: ${response.status} ${response.text.slice(0, 200)}`);
  return response.text;
}

/** A read grant, the reading order's hrefs as publication.json writes them, and a fetcher for the prepared resources. */
export async function epubPublication(rt, cookie, bookId) {
  const open = await openBook(rt, cookie, bookId);
  const base = `/r/${open.grant}/`;
  const response = await contentGet(rt, `${base}publication.json`);
  assert.equal(response.status, 200, `publication.json: ${response.status} ${response.text.slice(0, 200)}`);
  const hrefs = response.json().readingOrder.map((item) => item.href);
  const resolve = (href) => new URL(href, `http://localhost:${rt.port}${base}publication.json`).pathname;
  return {
    hrefs,
    async resource(href) {
      const got = await contentGet(rt, resolve(href));
      assert.equal(got.status, 200, `${href}: ${got.status} ${got.text.slice(0, 200)}`);
      return got.text;
    },
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * The `textContent` of a prepared XHTML resource's body (DES-0003: an EPUB resource's text is the textContent of its
 * prepared body, in document order, offsets in UTF-16 code units). Prepared resources carry no script, style
 * element or CDATA in the body, so dropping tags and comments and decoding character references gives the same text.
 */
export function bodyTextContent(xhtml) {
  const open = /<body\b[^>]*>/i.exec(xhtml);
  assert.ok(open, 'the resource has a body');
  const close = xhtml.lastIndexOf('</body>');
  const inner = xhtml.slice(open.index + open[0].length, close >= 0 ? close : undefined);
  return inner
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name) => {
      if (name[0] === '#') return String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
      return ENTITIES[name] ?? whole;
    });
}

/** A TextQuote for text[start, end): exact, and up to 64 characters of context on each side. */
export function quoteAt(text, start, end) {
  return { exact: text.slice(start, end), prefix: text.slice(Math.max(0, start - 64), start), suffix: text.slice(end, end + 64) };
}

/** The start and end of the first occurrence of `exact` in `text` (at or after `from`); fails when it is not there. */
export function find(text, exact, from = 0) {
  const start = text.indexOf(exact, from);
  assert.ok(start >= 0, `the book text holds ${JSON.stringify(exact.slice(0, 60))}`);
  return { start, end: start + exact.length };
}

export function txtRange(contentVersion, text, start, end) {
  return { format: 'txt', schema_version: 1, content_version: contentVersion, range: { start, end }, quote: quoteAt(text, start, end) };
}

export function epubRange(contentVersion, href, text, start, end) {
  return {
    format: 'epub',
    schema_version: 1,
    content_version: contentVersion,
    href,
    progression: Math.min(1, start / Math.max(1, text.length)),
    range: { start, end },
    quote: quoteAt(text, start, end),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Bookmarks (DES-0003, Interfaces)
// ---------------------------------------------------------------------------------------------------------------

export function postBookmark(rt, cookie, bookId, body) {
  return sendJson(rt, cookie, 'POST', `/api/books/${bookId}/bookmarks`, body);
}

export function patchBookmark(rt, cookie, id, body) {
  return sendJson(rt, cookie, 'PATCH', `/api/bookmarks/${id}`, body);
}

export function deleteBookmark(rt, cookie, id, body) {
  return sendJson(rt, cookie, 'DELETE', `/api/bookmarks/${id}`, body);
}

/** Every live bookmark of a book, following next_cursor, in the order the server lists them. */
export async function listBookmarks(rt, cookie, bookId, { limit } = {}) {
  return listAll(rt, cookie, `/api/books/${bookId}/bookmarks`, limit);
}

// ---------------------------------------------------------------------------------------------------------------
// Annotations (highlights with notes)
// ---------------------------------------------------------------------------------------------------------------

export function postAnnotation(rt, cookie, bookId, body) {
  return sendJson(rt, cookie, 'POST', `/api/books/${bookId}/annotations`, body);
}

export function patchAnnotation(rt, cookie, id, body) {
  return sendJson(rt, cookie, 'PATCH', `/api/annotations/${id}`, body);
}

export function deleteAnnotation(rt, cookie, id, body) {
  return sendJson(rt, cookie, 'DELETE', `/api/annotations/${id}`, body);
}

export async function listAnnotations(rt, cookie, bookId, { limit } = {}) {
  return listAll(rt, cookie, `/api/books/${bookId}/annotations`, limit);
}

async function listAll(rt, cookie, urlPath, limit) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 200; page++) {
    const query = new URLSearchParams();
    if (cursor) query.set('cursor', cursor);
    if (limit) query.set('limit', String(limit));
    const target = query.size ? `${urlPath}?${query}` : urlPath;
    const response = await request(rt, { path: target, cookie });
    assert.equal(response.status, 200, `GET ${target}: ${response.status} ${response.text.slice(0, 300)}`);
    const body = response.json();
    assert.ok(Array.isArray(body.data), `GET ${target} lists records in data`);
    out.push(...body.data);
    cursor = body.meta?.next_cursor ?? null;
    if (!cursor) return out;
  }
  assert.fail(`GET ${urlPath} did not finish paging`);
}

/** Asserts a create, update or delete answered `status` and returns its data. */
export function expectData(response, status, what) {
  assert.equal(response.status, status, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

/** Asserts a request was refused as invalid (400, 413 or 422, never stored) and returns the error code. */
export function expectRefused(response, what) {
  assert.ok([400, 413, 422].includes(response.status), `${what} is refused: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().error?.code;
}

/** The fields DES-0003 gives every listed record, checked for type. */
export function assertRecordShape(record, keys, what) {
  for (const key of ['id', 'revision', 'created_at', 'updated_at', 'updated_in', ...keys]) assert.ok(key in record, `${what} has ${key}`);
  assert.equal(typeof record.id, 'string', `${what}: id is a string`);
  assert.ok(Number.isInteger(record.revision) && record.revision >= 1, `${what}: revision is a positive integer (${record.revision})`);
  assert.ok(!Number.isNaN(Date.parse(record.created_at)), `${what}: created_at is a time`);
  assert.ok(!Number.isNaN(Date.parse(record.updated_at)), `${what}: updated_at is a time`);
}

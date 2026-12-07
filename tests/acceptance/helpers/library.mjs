// Shared helpers for AC-004-3 (docs/specs/DES-0004-library-organisation-and-deletion.md, Interfaces: GET /api/books): the
// library list with its views, filters, search and sorts, driven over HTTP with the session cookie. Nothing here imports
// the app's code.
import assert from 'node:assert/strict';
import { sendJson } from './annotations.mjs';

/** GET /api/books with the given query parameters (a value of undefined or null is left out). */
export function queryBooks(rt, cookie, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) query.set(key, String(value));
  return sendJson(rt, cookie, 'GET', query.size ? `/api/books?${query}` : '/api/books');
}

/** The cursor of the next page: DES-0004 writes it as `next_cursor` of the envelope, DES-0001 as `meta.next_cursor`. */
export function nextCursor(body) {
  return body.meta?.next_cursor ?? body.next_cursor ?? null;
}

/** One page that must answer 200: its books and its cursor. */
export async function bookPage(rt, cookie, params, what = 'list') {
  const response = await queryBooks(rt, cookie, params);
  assert.equal(response.status, 200, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  const body = response.json();
  assert.ok(Array.isArray(body.data), `${what}: the books are in data`);
  return { books: body.data, cursor: nextCursor(body) };
}

/** The ids a query lists, on one page of up to 100 books. */
export async function listedIds(rt, cookie, params, what) {
  const { books, cursor } = await bookPage(rt, cookie, { limit: 100, ...params }, what);
  assert.equal(cursor, null, `${what}: fits one page`);
  return books.map((book) => book.id);
}

/**
 * Follows the cursor through a whole query, `limit` books at a time. `between(pageNumber, pageBooks)` runs after each page
 * that has a next one (to change something between pages). Returns the ids in the order they came and the page sizes.
 */
export async function pageThrough(rt, cookie, params, limit, { between, what = 'paging' } = {}) {
  const ids = [];
  const sizes = [];
  let cursor;
  for (let page = 1; page <= 100; page++) {
    const got = await bookPage(rt, cookie, { ...params, limit, cursor }, `${what} page ${page}`);
    assert.ok(got.books.length <= limit, `${what}: page ${page} holds at most ${limit} books`);
    ids.push(...got.books.map((book) => book.id));
    sizes.push(got.books.length);
    if (!got.cursor) return { ids, sizes };
    cursor = got.cursor;
    if (between) await between(page, got.books);
  }
  assert.fail(`${what}: the cursor never ended`);
}

/** A pause that guarantees the next write has a later timestamp (last_opened_at is a time, not a counter). */
export const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

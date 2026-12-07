// The query of GET /api/books and its cursors (DES-0004: Behaviour 1 to 3; Interfaces; invariant I22). Pure: no database, no request.
//
// `view` (all, continue, favorites), `collection` (an ID), `q`, `format`, `status` and `sort` come in as query parameters; an unknown
// value, a value given twice or a `q` over 200 characters refuses the whole request (422 `invalid_request`). `q` is kept folded
// (library-search.ts), so that the same search typed in another case or with other Arabic diacritics is the same query.
//
// A cursor is the position of the last book of a page, in the order of the sort, together with a fingerprint of the query that made
// it: a cursor used with another view, collection, search, filter or sort is `invalid_cursor` (422), as is anything this runtime did
// not hand out. The position holds the values the order reads (not the book's ID alone), so a book edited between two pages moves
// in the list but never makes another book repeat or go missing: the next page is everything after the position, wherever the
// books are by then. A book that a change between two pages puts where the pages already went (renamed to an earlier title, opened
// in another tab) would be missed that way, so the cursor also holds the runtime's change mark (library-changes.ts): the next page
// lists first the books of the query changed since that mark that are no longer after the position. Such a book may so be listed
// twice, never missed (AC-004-3; the owner's ruling of 4 December 2026). A cursor from before a restart has no changes to read and is
// `invalid_cursor`: the list starts again. A cursor is not secret and not signed: it names a place in the list of the one profile
// this runtime serves, and every value in it is checked and bound as a parameter, never put into SQL.
import { createHash } from 'node:crypto';
import {
  LIBRARY_SEARCH_MAX,
  LIBRARY_SORTS,
  LIBRARY_VIEWS,
  READING_STATUSES,
  type BookFormat,
  type LibrarySort,
  type LibraryView,
  type ReadingStatus,
} from '../contracts.ts';
import { parseId } from './ids.ts';
import { KEY_MAX, searchKey } from './library-search.ts';

const FORMATS: readonly BookFormat[] = ['txt', 'epub', 'pdf'];

export type LibraryQuery = {
  view: LibraryView;
  /** The ID of the collection the list is limited to, or null. */
  collection: string | null;
  /** The search, folded; empty when there is none. */
  search: string;
  format: BookFormat | null;
  status: ReadingStatus | null;
  sort: LibrarySort;
};

/** All Books: every ready book, newest added first. */
export const DEFAULT_QUERY: LibraryQuery = { view: 'all', collection: null, search: '', format: null, status: null, sort: 'added' };

const oneOf = <T extends string>(allowed: readonly T[], value: string): T | null => (allowed as readonly string[]).includes(value) ? (value as T) : null;

/**
 * The query in `params`, or null when any parameter is unknown in value, given twice or too long. Continue Reading lists the books
 * last opened first unless a sort is named; every other view lists the newest added first.
 */
export function parseLibraryQuery(params: URLSearchParams): LibraryQuery | null {
  for (const name of ['view', 'collection', 'q', 'format', 'status', 'sort']) if (params.getAll(name).length > 1) return null;
  const view = params.has('view') ? oneOf(LIBRARY_VIEWS, params.get('view')!) : 'all';
  const format = params.has('format') ? oneOf(FORMATS, params.get('format')!) : null;
  const status = params.has('status') ? oneOf(READING_STATUSES, params.get('status')!) : null;
  const sort = params.has('sort') ? oneOf(LIBRARY_SORTS, params.get('sort')!) : view === 'continue' ? 'last_opened' : 'added';
  const collection = params.has('collection') ? parseId(params.get('collection')!) : null;
  const text = (params.get('q') ?? '').trim();
  if (view === null || sort === null || (params.has('format') && format === null) || (params.has('status') && status === null)) return null;
  if (params.has('collection') && collection === null) return null;
  if ([...text].length > LIBRARY_SEARCH_MAX) return null;
  return { view, collection, search: searchKey(text), format, status, sort };
}

/** The place after the last book of a page, by the sort. */
export type Position =
  | { sort: 'added'; addedAt: string; id: string }
  | { sort: 'title'; titleKey: string; id: string }
  /** `missing` is 1 for a book with no author, which the order puts last. */
  | { sort: 'author'; missing: 0 | 1; authorKey: string; titleKey: string; id: string }
  /** `lastOpenedAt` is null in the books never opened, which follow every opened one. */
  | { sort: 'last_opened'; lastOpenedAt: string | null; addedAt: string; id: string };

/** The most characters of a cursor: two keys of 500 characters of any script, an ID and a few times fit with room to spare. */
const CURSOR_MAX = 8192;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** What ties a cursor to its query: the same view, collection, search, filters and sort give the same fingerprint, whatever the page size. */
export function fingerprintOf(query: LibraryQuery): string {
  return createHash('sha256').update(JSON.stringify([query.view, query.collection, query.search, query.format, query.status, query.sort])).digest('hex').slice(0, 16);
}

const valuesOf = (position: Position): (string | number | null)[] => {
  switch (position.sort) {
    case 'added':
      return [position.addedAt, position.id];
    case 'title':
      return [position.titleKey, position.id];
    case 'author':
      return [position.missing, position.authorKey, position.titleKey, position.id];
    case 'last_opened':
      return [position.lastOpenedAt, position.addedAt, position.id];
  }
};

/** The runtime that made a cursor and the last change it had seen then (library-changes.ts). */
export type ChangeMark = { run: string; seq: number };

/** A cursor as a client sent it back: the place after the last book of the page, and the change mark of that page. */
export type CursorPlace = { position: Position; mark: ChangeMark };

/** An opaque cursor for the page that follows `position`, in the list `query` asks for, made when the changes stood at `mark`. */
export function encodeCursor(query: LibraryQuery, position: Position, mark: ChangeMark): string {
  return Buffer.from(JSON.stringify({ q: fingerprintOf(query), p: valuesOf(position), r: mark.run, s: mark.seq }), 'utf8').toString('base64url');
}

const RUN = /^[A-Za-z0-9_-]{1,64}$/;

const isKey = (value: unknown): value is string => typeof value === 'string' && value.length <= 2 * KEY_MAX;
const isTime = (value: unknown): value is string => typeof value === 'string' && ISO_TIME.test(value);
const isId = (value: unknown): value is string => typeof value === 'string' && parseId(value) === value;

/** The place a client sent back, or null when it is not one a runtime handed out for `query`. */
export function decodeCursor(query: LibraryQuery, text: string): CursorPlace | null {
  if (text.length === 0 || text.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'base64url')));
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { q, p, r, s } = body as { q?: unknown; p?: unknown; r?: unknown; s?: unknown };
  if (q !== fingerprintOf(query) || !Array.isArray(p) || typeof r !== 'string' || !RUN.test(r) || !Number.isSafeInteger(s) || (s as number) < 0) return null;
  const position = positionFrom(query.sort, p);
  return position === null ? null : { position, mark: { run: r, seq: s as number } };
}

function positionFrom(sort: LibrarySort, p: unknown[]): Position | null {
  switch (sort) {
    case 'added':
      return p.length === 2 && isTime(p[0]) && isId(p[1]) ? { sort: 'added', addedAt: p[0], id: p[1] } : null;
    case 'title':
      return p.length === 2 && isKey(p[0]) && isId(p[1]) ? { sort: 'title', titleKey: p[0], id: p[1] } : null;
    case 'author':
      return p.length === 4 && (p[0] === 0 || p[0] === 1) && isKey(p[1]) && isKey(p[2]) && isId(p[3])
        ? { sort: 'author', missing: p[0], authorKey: p[1], titleKey: p[2], id: p[3] }
        : null;
    case 'last_opened':
      return p.length === 3 && (p[0] === null || isTime(p[0])) && isTime(p[1]) && isId(p[2])
        ? { sort: 'last_opened', lastOpenedAt: p[0], addedAt: p[1], id: p[2] }
        : null;
  }
}

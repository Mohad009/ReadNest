// Reading the library (DES-0001, "Interfaces": GET /api/books, GET /api/books/:id, GET /api/imports/:id). Queries only; the
// import request writes books in imports.ts and the job runner in jobs.ts. IDs reach here already parsed.
import type { BookDetail, BookFormat, BookProgress, BookState, BookSummary, ErrorCode, ImportStatus, ReaderCapability, ReadingStatus } from '../contracts.ts';
import type { DatabaseSync } from './database.ts';
import { DEFAULT_QUERY, decodeCursor, encodeCursor, type LibraryQuery, type Position } from './library-query.ts';
import { createLibraryChanges } from './library-changes.ts';
import { changedStatement, listStatement } from './library-list.ts';
import { shownAuthor, shownTitle } from './library-search.ts';
import { isObject } from './operations.ts';
import type { PreparedFacts } from './prepared.ts';
import type { Refused } from './records.ts';

export const DEFAULT_PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;

type BookRow = {
  id: string;
  source_title: string;
  edited_title: string | null;
  source_author: string | null;
  edited_author: string | null;
  byte_size: number;
  favorite: number;
  revision: number;
  language: string | null;
  has_cover: number;
  direction_override: 'ltr' | 'rtl' | null;
  title_key: string;
  author_key: string;
  format: BookFormat;
  state: BookState;
  reading_status: ReadingStatus;
  content_hash: string;
  added_at: string;
  last_opened_at: string | null;
  error_code: string | null;
  text_length: number | null;
  /** The saved reading position, as stored (JSON), or null when none is saved. */
  locator: string | null;
};

export const BOOK_COLUMNS =
  'id, source_title, edited_title, source_author, edited_author, byte_size, favorite, revision, language, has_cover, direction_override, title_key, author_key, format, state, reading_status, content_hash, added_at, last_opened_at, error_code, text_length, ' +
  '(SELECT locator FROM reading_state WHERE book_id = books.id) AS locator';

/**
 * What the library reports of a saved position (DES-0001 for TXT; DES-0002, Interfaces, for the others): a TXT book's offset and
 * length, an EPUB's overall progression, a PDF's page and page count (from its prepared manifest). Null when nothing is saved,
 * or when the saved position does not read as one of this book's format.
 */
function progressOf(row: BookRow, prepared: PreparedFacts): BookProgress | null {
  if (row.locator === null) return null;
  let locator: unknown;
  try {
    locator = JSON.parse(row.locator);
  } catch {
    return null;
  }
  if (!isObject(locator) || locator.format !== row.format || !isObject(locator.position)) return null;
  const { position } = locator;
  switch (row.format) {
    case 'txt':
      return typeof position.text_offset === 'number' && row.text_length !== null ? { text_offset: position.text_offset, text_length: row.text_length } : null;
    case 'epub':
      return { total_progression: typeof locator.total_progression === 'number' ? locator.total_progression : null };
    case 'pdf': {
      const pageCount = prepared.pageCount(row.id, row.content_hash);
      return typeof position.page === 'number' && pageCount !== null ? { page: position.page, page_count: pageCount } : null;
    }
  }
}

/**
 * What a ready TXT book's reader supports (DES-0003, Interfaces: a TXT reader learns its capabilities here). An EPUB or PDF reader
 * gets its own from POST /api/books/:id/open, which reads the prepared manifest; this says null for them.
 */
function capabilitiesOf(row: BookRow): ReaderCapability[] | null {
  return row.format === 'txt' && row.state === 'ready' ? ['text_settings', 'search', 'highlights'] : null;
}

function summaryOf(row: BookRow, prepared: PreparedFacts, collectionIds: string[]): BookSummary<BookProgress> {
  return {
    id: row.id,
    title: shownTitle(row),
    author: shownAuthor(row),
    language: row.language,
    has_cover: row.has_cover === 1,
    direction_override: row.direction_override,
    format: row.format,
    state: row.state,
    reading_status: row.reading_status,
    favorite: row.favorite === 1,
    revision: row.revision,
    collection_ids: collectionIds,
    content_hash: row.content_hash,
    added_at: row.added_at,
    last_opened_at: row.last_opened_at,
    progress: progressOf(row, prepared),
  };
}

export type BookPage = { books: BookSummary<BookProgress>[]; nextCursor: string | null };

/** The answer to a list request: a page, or a refusal that names the status and code of the answer (`invalid_cursor`, or `not_found` for a collection that is not there). */
export type ListOutcome = ({ kind: 'page' } & BookPage) | Refused;

export type Library = {
  /**
   * Ready books of `query` (DES-0004, Interfaces), at most `limit` of them, after `cursor` when one is given (the text of a cursor
   * as a client sent it, which must have been made for this query).
   */
  list(query: LibraryQuery, limit: number, cursor: string | null): ListOutcome;
  /** All Books: the newest ready books first, at most `limit` of them. */
  listReady(limit: number): BookPage;
  /** One book in any state but `deleting`, or null: a book being deleted answers as if it did not exist (DES-0004, I21). */
  getBook(id: string): BookDetail<BookProgress> | null;
  /** The state of an import (its job), or null; the import of a book being deleted is gone with it (I21). */
  getImport(importId: string): ImportStatus | null;
  /** Whether a ready book has a cover to serve (DES-0002, GET /api/books/:id/cover). */
  hasCover(id: string): boolean;
};

/** The place of a book in the order of `sort`, for the cursor that follows it. */
function positionOf(sort: LibraryQuery['sort'], row: BookRow): Position {
  switch (sort) {
    case 'added':
      return { sort, addedAt: row.added_at, id: row.id };
    case 'title':
      return { sort, titleKey: row.title_key, id: row.id };
    case 'author':
      return { sort, missing: row.author_key === '' ? 1 : 0, authorKey: row.author_key, titleKey: row.title_key, id: row.id };
    case 'last_opened':
      return { sort, lastOpenedAt: row.last_opened_at, addedAt: row.added_at, id: row.id };
  }
}

export function createLibrary(db: DatabaseSync, profileId: string, prepared: PreparedFacts): Library {
  // One prepared statement per shape of query (view, collection, search, two filters, sort and cursor, each present or not: about a thousand at most).
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  const collectionExists = db.prepare('SELECT 1 AS found FROM collections WHERE profile_id = ? AND id = ?');
  const one = db.prepare(`SELECT ${BOOK_COLUMNS} FROM books WHERE profile_id = ? AND id = ? AND state <> 'deleting'`);
  // The collections of a page of books in one query: the IDs go in as a JSON array, so the statement has one shape however long the page is.
  const membershipsOf = db.prepare(
    'SELECT book_id, collection_id FROM collection_books WHERE book_id IN (SELECT value FROM json_each(?)) ORDER BY book_id, collection_id',
  );
  const collectionIdsOf = (rows: BookRow[]): Map<string, string[]> => {
    const byBook = new Map<string, string[]>();
    if (rows.length === 0) return byBook;
    for (const member of membershipsOf.all(JSON.stringify(rows.map((row) => row.id))) as { book_id: string; collection_id: string }[]) {
      const ids = byBook.get(member.book_id);
      if (ids) ids.push(member.collection_id);
      else byBook.set(member.book_id, [member.collection_id]);
    }
    return byBook;
  };
  const coverOf = db.prepare("SELECT 1 AS found FROM books WHERE profile_id = ? AND id = ? AND state = 'ready' AND has_cover = 1");
  const importOf = db.prepare(
    `SELECT jobs.id AS import_id, books.id AS book_id, books.state AS state, books.error_code AS error_code
       FROM jobs JOIN books ON books.id = jobs.book_id WHERE books.profile_id = ? AND jobs.id = ? AND books.state <> 'deleting'`,
  );

  const changes = createLibraryChanges(db);
  const rowsOf = ({ sql, values }: { sql: string; values: (string | number)[] }): BookRow[] => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement.all(...values) as BookRow[];
  };

  const list = (query: LibraryQuery, limit: number, cursor: string | null): ListOutcome => {
    const place = cursor === null ? null : decodeCursor(query, cursor);
    const changed = place === null ? [] : changes.since(place.mark);
    if (cursor !== null && (place === null || changed === null)) return { kind: 'refused', status: 422, code: 'invalid_cursor' };
    if (query.collection !== null && collectionExists.get(profileId, query.collection) === undefined) return { kind: 'refused', status: 404, code: 'not_found' };
    const size = Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_SIZE);
    // The page's mark comes first: a change made after it is read by the next page.
    const mark = changes.mark();
    const position = place?.position ?? null;
    // Books changed since the previous page that the change put where the pages already went: listed first, so none is missed (AC-004-3).
    // More of them than a page holds is a list changed under the reader: it starts again.
    const moved = position !== null && changed !== null && changed.length > 0 ? rowsOf(changedStatement(BOOK_COLUMNS, profileId, query, position, JSON.stringify(changed), size + 1)) : [];
    if (moved.length > size) return { kind: 'refused', status: 422, code: 'invalid_cursor' };
    // One more than asked for tells whether another page follows.
    const rows = rowsOf(listStatement(BOOK_COLUMNS, profileId, query, position, size - moved.length + 1));
    const onward = rows.slice(0, size - moved.length);
    const page = [...moved, ...onward];
    const last = onward[onward.length - 1];
    const nextPosition = last ? positionOf(query.sort, last) : position;
    const collections = collectionIdsOf(page);
    return {
      kind: 'page',
      books: page.map((row) => summaryOf(row, prepared, collections.get(row.id) ?? [])),
      nextCursor: rows.length > onward.length && nextPosition !== null ? encodeCursor(query, nextPosition, mark) : null,
    };
  };

  return {
    list,
    listReady(limit) {
      const answer = list(DEFAULT_QUERY, limit, null);
      if (answer.kind !== 'page') throw new Error('the default list was refused');
      return { books: answer.books, nextCursor: answer.nextCursor };
    },
    getBook(id) {
      const row = one.get(profileId, id) as BookRow | undefined;
      return row
        ? {
            ...summaryOf(row, prepared, collectionIdsOf([row]).get(row.id) ?? []),
            error_code: row.error_code as ErrorCode | null,
            capabilities: capabilitiesOf(row),
            source_title: row.source_title,
            source_author: row.source_author,
            edited_title: row.edited_title,
            edited_author: row.edited_author,
            byte_size: row.byte_size,
          }
        : null;
    },
    hasCover(id) {
      return coverOf.get(profileId, id) !== undefined;
    },
    getImport(importId) {
      const row = importOf.get(profileId, importId) as { import_id: string; book_id: string; state: BookState; error_code: string | null } | undefined;
      return row ? { import_id: row.import_id, book_id: row.book_id, state: row.state, error_code: row.error_code as ErrorCode | null } : null;
    },
  };
}

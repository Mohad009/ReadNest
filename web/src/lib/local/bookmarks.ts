// Bookmarks (DES-0003: Data ownership `bookmarks`, `sort_key`, invariants I14 to I17; Interfaces, the bookmark routes;
// Failure, retry, conflict; DES-0001: operation replay). A bookmark is a reading locator with a label, in any format.
//
// Every request is one BEGIN IMMEDIATE transaction that
//   1. finds an earlier answer under the `operation_id`: the same request gets that answer again (a replayed create is 200 with
//      the same record), another request under the same ID is `operation_id_reused`;
//   2. for a create, checks the locator against the book (I14: format, content hash, an EPUB href in the reading order, a PDF
//      page within the page count, a TXT offset within the text) and the per-book cap, then writes the record with a `sort_key`
//      the server computes from the validated locator and an ID derived from the `operation_id`;
//   3. for an update or delete, refuses a deleted record with 409 `record_deleted` (I17: nothing revives it), then a record on
//      another revision with 409 `revision_conflict` and the current record (I16), and only then writes the next revision.
// The answer goes out only after COMMIT, with synchronous=FULL (I15). Refusals write nothing: a conflict is not remembered, so the
// client can send again on the revision it adopts. Book and bookmark IDs arrive already parsed.
import {
  BOOKMARK_LABEL_MAX,
  BOOKMARKS_PER_BOOK_MAX,
  OPERATION_ID_PATTERN,
  type Bookmark,
  type ReadingLocator,
  type RecordTombstone,
} from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf } from './operations.ts';
import type { PreparedFacts } from './prepared.ts';
import { checkedLocator, type BookFacts } from './progress.ts';
import { encodePositionCursor, plainText, recordIdFor, tabIdOf, type PositionCursor, type Refused } from './records.ts';

/** The most bookmarks a list returns at once (DES-0003: `limit` 1 to 100, 100 by default). */
export const BOOKMARK_PAGE_SIZE = 100;

/**
 * The scale of a position inside a unit of the book (an EPUB resource, a PDF page): a fraction 0..1 becomes an integer, so that a
 * sort key is an integer that orders by position. 2^30 keeps even a million-page PDF's keys below 2^53.
 */
export const POSITION_SCALE = 2 ** 30;

export type BookmarkConflict =
  | { kind: 'conflict'; code: 'revision_conflict'; current: Bookmark }
  | { kind: 'conflict'; code: 'record_deleted'; current: RecordTombstone };

export type CreateOutcome = { kind: 'created'; data: Bookmark } | { kind: 'replayed'; data: Bookmark } | Refused;
export type UpdateOutcome = { kind: 'saved'; data: Bookmark } | { kind: 'replayed'; data: Bookmark } | BookmarkConflict | Refused;
export type DeleteOutcome = { kind: 'saved'; data: RecordTombstone } | { kind: 'replayed'; data: RecordTombstone } | BookmarkConflict | Refused;
export type ListOutcome = { kind: 'listed'; data: Bookmark[]; nextCursor: string | null } | Refused;

export type BookmarkService = {
  /** The live bookmarks of a ready book in reading order, at most `limit` of them, after `cursor` when one is given. */
  list(bookId: string, limit: number, cursor?: PositionCursor | null): ListOutcome;
  /** Makes a bookmark of a ready book from `body` (the parsed JSON of the request, untrusted). */
  create(bookId: string, body: unknown): CreateOutcome;
  /** Renames a bookmark on the revision `body` names. */
  update(id: string, body: unknown): UpdateOutcome;
  /** Deletes a bookmark on the revision `body` names; what stays is a tombstone. */
  remove(id: string, body: unknown): DeleteOutcome;
};

type BookmarkRow = {
  id: string;
  book_id: string;
  locator: string;
  label: string;
  sort_key: number;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_in: string;
  deleted_at: string | null;
};

const COLUMNS = 'bookmarks.id, bookmarks.book_id, bookmarks.locator, bookmarks.label, bookmarks.sort_key, bookmarks.revision, bookmarks.created_at, bookmarks.updated_at, bookmarks.updated_in, bookmarks.deleted_at';

const bookmarkOf = (row: BookmarkRow): Bookmark => ({
  id: row.id,
  locator: JSON.parse(row.locator) as ReadingLocator,
  label: row.label,
  revision: row.revision,
  created_at: row.created_at,
  updated_at: row.updated_at,
  updated_in: row.updated_in,
});

const tombstoneOf = (row: { id: string; revision: number; deleted_at: string }): RecordTombstone => ({ id: row.id, revision: row.revision, deleted_at: row.deleted_at });

/** The index of `href` in an EPUB's reading order (the order of the publication's own spine); the order's length when it is not there. */
export function readingOrderIndex(book: BookFacts, prepared: PreparedFacts, href: string): number {
  let index = 0;
  for (const entry of prepared.readingOrder(book.id, book.content_hash) ?? []) {
    if (entry === href) break;
    index += 1;
  }
  return index;
}

/** The position of a validated locator in its book, as an integer that orders bookmarks in reading order (DES-0003, `sort_key`). */
export function sortKeyOf(locator: ReadingLocator, book: BookFacts, prepared: PreparedFacts): number {
  switch (locator.format) {
    case 'txt':
      return locator.position.text_offset;
    case 'epub':
      // The reading order's own order: the index of the href, then how far through the resource.
      return readingOrderIndex(book, prepared, locator.position.href) * POSITION_SCALE + Math.round(locator.position.progression * (POSITION_SCALE - 1));
    case 'pdf':
      return locator.position.page * POSITION_SCALE + Math.round(locator.position.offset_y * (POSITION_SCALE - 1));
  }
}

export function createBookmarkService({
  db,
  profileId,
  prepared,
  now = Date.now,
}: {
  db: DatabaseSync;
  profileId: string;
  /** What the prepared EPUB and PDF say about themselves: the reading order and the page count. */
  prepared: PreparedFacts;
  now?: () => number;
}): BookmarkService {
  const readyBook = db.prepare("SELECT id, content_hash, text_length, format FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const firstPage = db.prepare(`SELECT ${COLUMNS} FROM bookmarks WHERE book_id = ? AND deleted_at IS NULL ORDER BY sort_key, created_at, id LIMIT ?`);
  const nextPage = db.prepare(
    `SELECT ${COLUMNS} FROM bookmarks WHERE book_id = ? AND deleted_at IS NULL AND (sort_key, created_at, id) > (?, ?, ?) ORDER BY sort_key, created_at, id LIMIT ?`,
  );
  // A bookmark is reachable through its book only: the book must be this profile's and ready.
  const one = db.prepare(
    `SELECT ${COLUMNS} FROM bookmarks JOIN books ON books.id = bookmarks.book_id WHERE books.profile_id = ? AND books.state = 'ready' AND bookmarks.id = ?`,
  );
  const exists = db.prepare('SELECT 1 AS found FROM bookmarks WHERE id = ?');
  const liveCount = db.prepare('SELECT count(*) AS n FROM bookmarks WHERE book_id = ? AND deleted_at IS NULL');
  const insert = db.prepare(
    'INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)',
  );
  const rename = db.prepare('UPDATE bookmarks SET label = ?, revision = revision + 1, updated_at = ?, updated_in = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL');
  const tombstone = db.prepare('UPDATE bookmarks SET deleted_at = ?, revision = revision + 1, updated_at = ?, updated_in = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL');
  const operations = createOperations(db);

  /** A write that matched nothing must never be acknowledged; inside BEGIN IMMEDIATE it cannot happen. */
  const wrote = (changes: number | bigint): void => {
    if (Number(changes) !== 1) throw new Error('the bookmark changed during its own transaction');
  };

  /** The bookmark's own row, then its answer to a stale or deleted request (I16, I17). Null when the request may go ahead. */
  const conflictOf = (row: BookmarkRow, expectedRevision: number): BookmarkConflict | null => {
    if (row.deleted_at !== null) return { kind: 'conflict', code: 'record_deleted', current: tombstoneOf({ id: row.id, revision: row.revision, deleted_at: row.deleted_at }) };
    if (row.revision !== expectedRevision) return { kind: 'conflict', code: 'revision_conflict', current: bookmarkOf(row) };
    return null;
  };

  return {
    list(bookId, limit, cursor) {
      if (readyBook.get(profileId, bookId) === undefined) return { kind: 'refused', status: 404, code: 'not_found' };
      const size = Math.min(Math.max(Math.trunc(limit), 1), BOOKMARK_PAGE_SIZE);
      // One more than asked for tells whether another page follows.
      const rows = (cursor ? nextPage.all(bookId, cursor.sortKey, cursor.createdAt, cursor.id, size + 1) : firstPage.all(bookId, size + 1)) as BookmarkRow[];
      const page = rows.slice(0, size);
      const last = page[page.length - 1];
      return {
        kind: 'listed',
        data: page.map(bookmarkOf),
        nextCursor: rows.length > size && last ? encodePositionCursor({ sortKey: last.sort_key, createdAt: last.created_at, id: last.id }) : null,
      };
    },

    create(bookId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'tab_id', 'locator', 'label'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operation_id: operationId } = body;
      const tabId = tabIdOf(body.tab_id);
      const label = plainText(body.label, BOOKMARK_LABEL_MAX);
      if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId) || tabId === null || label === null || body.locator === undefined) {
        return { kind: 'refused', status: 400, code: 'invalid_request' };
      }

      return inTransaction<CreateOutcome>(db, () => {
        const book = readyBook.get(profileId, bookId) as BookFacts | undefined;
        if (!book) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `bookmark:create:${bookId}`;

        // A request already answered is answered again, whatever has happened to the bookmark since. Its locator is not looked at
        // again: it was valid when it was stored, and a different one hashes differently.
        const earlier = operations.find(operationId);
        const checked = checkedLocator(body.locator, book, prepared);
        const locator = 'locator' in checked ? checked.locator : null;
        if (earlier) {
          const same = locator !== null && earlier.scope === scope && earlier.request_hash === hashOf({ tab_id: tabId, locator, label });
          return same ? { kind: 'replayed', data: JSON.parse(earlier.response) as Bookmark } : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        if (locator === null) {
          return 'refusal' in checked && checked.refusal === 'content_mismatch'
            ? { kind: 'refused', status: 409, code: 'content_mismatch' }
            : { kind: 'refused', status: 422, code: 'invalid_locator' };
        }
        if ((liveCount.get(bookId) as { n: number }).n >= BOOKMARKS_PER_BOOK_MAX) return { kind: 'refused', status: 422, code: 'limit_reached' };

        // The operation's record was trimmed away but its bookmark is still here (live or deleted): never a second record, never a revival.
        const id = recordIdFor('bookmark', operationId);
        if (exists.get(id) !== undefined) return { kind: 'refused', status: 409, code: 'operation_id_reused' };

        const at = new Date(now()).toISOString();
        wrote(insert.run(id, bookId, JSON.stringify(locator), label, sortKeyOf(locator, book, prepared), at, at, tabId).changes);
        const data: Bookmark = { id, locator, label, revision: 1, created_at: at, updated_at: at, updated_in: tabId };
        operations.record(operationId, scope, hashOf({ tab_id: tabId, locator, label }), data, at);
        return { kind: 'created', data };
      });
    },

    update(id, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision', 'tab_id', 'label'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const tabId = tabIdOf(body.tab_id);
      const label = plainText(body.label, BOOKMARK_LABEL_MAX);
      if (mutation === null || tabId === null || label === null) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operationId, expectedRevision } = mutation;

      return inTransaction<UpdateOutcome>(db, () => {
        const row = one.get(profileId, id) as BookmarkRow | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `bookmark:update:${id}`;
        const requestHash = hashOf({ expected_revision: expectedRevision, tab_id: tabId, label });

        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === scope && earlier.request_hash === requestHash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as Bookmark }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        const conflict = conflictOf(row, expectedRevision);
        if (conflict) return conflict;

        const at = new Date(now()).toISOString();
        wrote(rename.run(label, at, tabId, id, expectedRevision).changes);
        const data: Bookmark = { ...bookmarkOf(row), label, revision: expectedRevision + 1, updated_at: at, updated_in: tabId };
        operations.record(operationId, scope, requestHash, data, at);
        return { kind: 'saved', data };
      });
    },

    remove(id, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision', 'tab_id'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const tabId = tabIdOf(body.tab_id);
      if (mutation === null || tabId === null) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operationId, expectedRevision } = mutation;

      return inTransaction<DeleteOutcome>(db, () => {
        const row = one.get(profileId, id) as BookmarkRow | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `bookmark:delete:${id}`;
        const requestHash = hashOf({ expected_revision: expectedRevision, tab_id: tabId });

        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === scope && earlier.request_hash === requestHash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as RecordTombstone }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        const conflict = conflictOf(row, expectedRevision);
        if (conflict) return conflict;

        const at = new Date(now()).toISOString();
        wrote(tombstone.run(at, at, tabId, id, expectedRevision).changes);
        const data: RecordTombstone = { id, revision: expectedRevision + 1, deleted_at: at };
        operations.record(operationId, scope, requestHash, data, at);
        return { kind: 'saved', data };
      });
    },
  };
}

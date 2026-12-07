// Highlights with notes (DES-0003: Data ownership `annotations`, ranges, `sort_key`, invariants I14 to I18; Interfaces, the annotation
// routes; Failure, retry, conflict; DES-0001: operation replay). A highlight is a passage of a TXT or EPUB book, by text position and
// quote, with a colour and a plain-text note. A PDF book has none (I18).
//
// Every request is one BEGIN IMMEDIATE transaction, as for a bookmark (bookmarks.ts), that
//   1. finds an earlier answer under the `operation_id`: the same request gets that answer again (a replayed create is 200 with the
//      same record), another request under the same ID is `operation_id_reused`;
//   2. for a create, refuses a PDF book (422 `unsupported_annotation`, whatever range was sent), checks the range against the book
//      (I14: the format and content hash, an EPUB href in the reading order, TXT offsets within the text and the quote equal to the
//      text at them) and the per-book cap, then writes the record with a `sort_key` the server computes from the validated range and an
//      ID derived from the `operation_id`;
//   3. for an update or delete, refuses a deleted record with 409 `record_deleted` (I17: nothing revives it), then a record on another
//      revision with 409 `revision_conflict` and the current record (I16), and only then writes the next revision.
// The answer goes out only after COMMIT, with synchronous=FULL (I15). Refusals write nothing: a conflict is not remembered, so the
// client can send again on the revision it adopts. Book and highlight IDs arrive already parsed.
//
// An EPUB range's offsets index the `textContent` of a prepared resource's body, which the frame's DOM reads and the runtime does
// not parse (the app never parses publication markup, DES-0003): the server checks its href against the reading order and its
// numbers and quote for form, and the reader re-anchors by quote when the text at the range is not the quote.
import { readFileSync } from 'node:fs';
import {
  ANNOTATION_COLORS,
  ANNOTATION_NOTE_MAX,
  ANNOTATION_RANGE_MAX,
  ANNOTATIONS_PER_BOOK_MAX,
  OPERATION_ID_PATTERN,
  QUOTE_CONTEXT_MAX,
  type Annotation,
  type AnnotationColor,
  type RecordTombstone,
  type TextQuote,
  type TextRange,
} from '../contracts.ts';
import { POSITION_SCALE, readingOrderIndex } from './bookmarks.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf } from './operations.ts';
import type { PreparedFacts } from './prepared.ts';
import type { BookFacts } from './progress.ts';
import { encodePositionCursor, plainText, recordIdFor, tabIdOf, type PositionCursor, type Refused } from './records.ts';
import { preparedText } from './storage.ts';

/** The most highlights a list returns at once (DES-0003: `limit` 1 to 100, 100 by default). */
export const ANNOTATION_PAGE_SIZE = 100;

export type AnnotationConflict =
  | { kind: 'conflict'; code: 'revision_conflict'; current: Annotation }
  | { kind: 'conflict'; code: 'record_deleted'; current: RecordTombstone };

export type CreateOutcome = { kind: 'created'; data: Annotation } | { kind: 'replayed'; data: Annotation } | Refused;
export type UpdateOutcome = { kind: 'saved'; data: Annotation } | { kind: 'replayed'; data: Annotation } | AnnotationConflict | Refused;
export type DeleteOutcome = { kind: 'saved'; data: RecordTombstone } | { kind: 'replayed'; data: RecordTombstone } | AnnotationConflict | Refused;
export type ListOutcome = { kind: 'listed'; data: Annotation[]; nextCursor: string | null } | Refused;

export type AnnotationService = {
  /** The live highlights of a ready book in reading order, at most `limit` of them, after `cursor` when one is given. */
  list(bookId: string, limit: number, cursor?: PositionCursor | null): ListOutcome;
  /** Makes a highlight of a ready TXT or EPUB book from `body` (the parsed JSON of the request, untrusted). */
  create(bookId: string, body: unknown): CreateOutcome;
  /** Changes a highlight's colour or note, or both, on the revision `body` names. */
  update(id: string, body: unknown): UpdateOutcome;
  /** Deletes a highlight on the revision `body` names; what stays is a tombstone. */
  remove(id: string, body: unknown): DeleteOutcome;
};

type AnnotationRow = {
  id: string;
  book_id: string;
  range: string;
  color: AnnotationColor;
  note: string;
  sort_key: number;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_in: string;
  deleted_at: string | null;
};

const COLUMNS =
  'annotations.id, annotations.book_id, annotations."range" AS range, annotations.color, annotations.note, annotations.sort_key, annotations.revision, annotations.created_at, annotations.updated_at, annotations.updated_in, annotations.deleted_at';

const annotationOf = (row: AnnotationRow): Annotation => ({
  id: row.id,
  kind: 'highlight',
  range: JSON.parse(row.range) as TextRange,
  color: row.color,
  note: row.note,
  revision: row.revision,
  created_at: row.created_at,
  updated_at: row.updated_at,
  updated_in: row.updated_in,
});

const tombstoneOf = (row: { id: string; revision: number; deleted_at: string }): RecordTombstone => ({ id: row.id, revision: row.revision, deleted_at: row.deleted_at });

const colorOf = (value: unknown): AnnotationColor | null =>
  typeof value === 'string' && (ANNOTATION_COLORS as readonly string[]).includes(value) ? (value as AnnotationColor) : null;

const isOffset = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isFraction = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** The longest EPUB href kept; a reading-order entry is a path inside one publication. */
const HREF_MAX = 1_024;

/** The quote as stored: plain text in NFC, `exact` 1 to 4,000 characters and `prefix` and `suffix` 0 to 64 each, in a fixed key order. */
function quoteOf(value: unknown): TextQuote | null {
  if (!isObject(value) || !hasOnly(value, ['exact', 'prefix', 'suffix'])) return null;
  const exact = plainText(value.exact, ANNOTATION_RANGE_MAX);
  const prefix = plainText(value.prefix, QUOTE_CONTEXT_MAX);
  const suffix = plainText(value.suffix, QUOTE_CONTEXT_MAX);
  return exact === null || exact.length === 0 || prefix === null || suffix === null ? null : { exact, prefix, suffix };
}

/** `{start, end}` when it is a non-empty range of at most 4,000 characters whose end a sort key can hold, else null. */
function boundsOf(value: unknown): { start: number; end: number } | null {
  if (!isObject(value) || !hasOnly(value, ['start', 'end'])) return null;
  const { start, end } = value;
  if (!isOffset(start) || !isOffset(end) || end <= start || end - start > ANNOTATION_RANGE_MAX || end >= POSITION_SCALE) return null;
  return { start, end };
}

/**
 * The range as stored and compared, in a fixed key order, or null when it is not a well-formed TXT or EPUB range. This looks at the
 * request alone; whether the range belongs to the book is `checkAgainstBook`.
 */
export function normalisedRange(value: unknown): TextRange | null {
  if (!isObject(value) || value.schema_version !== 1 || typeof value.content_version !== 'string') return null;
  const range = boundsOf(value.range);
  const quote = quoteOf(value.quote);
  if (range === null || quote === null) return null;
  if (value.format === 'txt') {
    if (!hasOnly(value, ['format', 'schema_version', 'content_version', 'range', 'quote'])) return null;
    // In a TXT book the quote is the text at the offsets, so the two are the same length.
    if (quote.exact.length !== range.end - range.start) return null;
    return { format: 'txt', schema_version: 1, content_version: value.content_version, range, quote };
  }
  if (value.format === 'epub') {
    if (!hasOnly(value, ['format', 'schema_version', 'content_version', 'href', 'progression', 'range', 'quote'])) return null;
    const { href, progression } = value;
    if (typeof href !== 'string' || href.length === 0 || href.length > HREF_MAX || !isFraction(progression)) return null;
    return { format: 'epub', schema_version: 1, content_version: value.content_version, href, progression, range, quote };
  }
  return null;
}

/**
 * Why a well-formed range is not accepted for this book (I14), or null when it is: 422 for a place that is not in this book, 409 when
 * its prepared files are not the book imported. `textOf` reads a TXT book's normalised text (null when it is gone or not the text imported).
 */
export function rangeProblem(range: TextRange, book: BookFacts, textOf: () => string | null, prepared: PreparedFacts): 'invalid_locator' | 'content_mismatch' | null {
  if (range.format !== book.format || range.content_version !== book.content_hash) return 'invalid_locator';
  if (range.format === 'txt') {
    if (book.text_length === null || range.range.end > book.text_length) return 'invalid_locator';
    const text = textOf();
    if (text === null) return 'content_mismatch';
    return text.slice(range.range.start, range.range.end) === range.quote.exact ? null : 'invalid_locator';
  }
  // The href must be one of the book's reading order, spelled as publication.json spells it (percent-encoded per segment).
  const order = prepared.readingOrder(book.id, book.content_hash);
  if (order === null) return 'content_mismatch';
  return order.has(range.href) ? null : 'invalid_locator';
}

/** The position of a validated range in its book, as an integer that orders highlights in reading order (DES-0003, `sort_key`). */
export const annotationSortKey = (range: TextRange, book: BookFacts, prepared: PreparedFacts): number =>
  range.format === 'txt' ? range.range.start : readingOrderIndex(book, prepared, range.href) * POSITION_SCALE + range.range.start;

export function createAnnotationService({
  db,
  dataRoot,
  profileId,
  prepared,
  now = Date.now,
}: {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  /** What the prepared EPUB says about itself: the reading order. */
  prepared: PreparedFacts;
  now?: () => number;
}): AnnotationService {
  const readyBook = db.prepare("SELECT id, content_hash, text_length, format FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const firstPage = db.prepare(`SELECT ${COLUMNS} FROM annotations WHERE book_id = ? AND deleted_at IS NULL ORDER BY sort_key, created_at, id LIMIT ?`);
  const nextPage = db.prepare(
    `SELECT ${COLUMNS} FROM annotations WHERE book_id = ? AND deleted_at IS NULL AND (sort_key, created_at, id) > (?, ?, ?) ORDER BY sort_key, created_at, id LIMIT ?`,
  );
  // A highlight is reachable through its book only: the book must be this profile's and ready.
  const one = db.prepare(
    `SELECT ${COLUMNS} FROM annotations JOIN books ON books.id = annotations.book_id WHERE books.profile_id = ? AND books.state = 'ready' AND annotations.id = ?`,
  );
  const exists = db.prepare('SELECT 1 AS found FROM annotations WHERE id = ?');
  const liveCount = db.prepare('SELECT count(*) AS n FROM annotations WHERE book_id = ? AND deleted_at IS NULL');
  const insert = db.prepare(
    `INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, 'highlight', ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
  );
  const change = db.prepare('UPDATE annotations SET color = ?, note = ?, revision = revision + 1, updated_at = ?, updated_in = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL');
  const tombstone = db.prepare('UPDATE annotations SET deleted_at = ?, revision = revision + 1, updated_at = ?, updated_in = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL');
  const operations = createOperations(db);

  /** A write that matched nothing must never be acknowledged; inside BEGIN IMMEDIATE it cannot happen. */
  const wrote = (changes: number | bigint): void => {
    if (Number(changes) !== 1) throw new Error('the highlight changed during its own transaction');
  };

  /** The book's normalised text, or null when its file is gone or is not the text that was imported (the length is the manifest's). */
  function textOf(book: BookFacts): string | null {
    let text: string;
    try {
      text = readFileSync(preparedText(dataRoot, book.id), 'utf8');
    } catch (error) {
      if (['ENOENT', 'EISDIR', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    }
    return text.length === book.text_length ? text : null;
  }

  const checkAgainstBook = (range: TextRange, book: BookFacts): 'invalid_locator' | 'content_mismatch' | null => rangeProblem(range, book, () => textOf(book), prepared);
  const sortKeyOf = (range: TextRange, book: BookFacts): number => annotationSortKey(range, book, prepared);

  /** The highlight's own row, then its answer to a stale or deleted request (I16, I17). Null when the request may go ahead. */
  const conflictOf = (row: AnnotationRow, expectedRevision: number): AnnotationConflict | null => {
    if (row.deleted_at !== null) return { kind: 'conflict', code: 'record_deleted', current: tombstoneOf({ id: row.id, revision: row.revision, deleted_at: row.deleted_at }) };
    if (row.revision !== expectedRevision) return { kind: 'conflict', code: 'revision_conflict', current: annotationOf(row) };
    return null;
  };

  return {
    list(bookId, limit, cursor) {
      if (readyBook.get(profileId, bookId) === undefined) return { kind: 'refused', status: 404, code: 'not_found' };
      const size = Math.min(Math.max(Math.trunc(limit), 1), ANNOTATION_PAGE_SIZE);
      // One more than asked for tells whether another page follows.
      const rows = (cursor ? nextPage.all(bookId, cursor.sortKey, cursor.createdAt, cursor.id, size + 1) : firstPage.all(bookId, size + 1)) as AnnotationRow[];
      const page = rows.slice(0, size);
      const last = page[page.length - 1];
      return {
        kind: 'listed',
        data: page.map(annotationOf),
        nextCursor: rows.length > size && last ? encodePositionCursor({ sortKey: last.sort_key, createdAt: last.created_at, id: last.id }) : null,
      };
    },

    create(bookId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'tab_id', 'range', 'color', 'note'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operation_id: operationId } = body;
      const tabId = tabIdOf(body.tab_id);
      const color = colorOf(body.color);
      const note = body.note === undefined ? '' : plainText(body.note, ANNOTATION_NOTE_MAX);
      if (typeof operationId !== 'string' || !OPERATION_ID_PATTERN.test(operationId) || tabId === null || color === null || note === null || body.range === undefined) {
        return { kind: 'refused', status: 400, code: 'invalid_request' };
      }

      return inTransaction<CreateOutcome>(db, () => {
        const book = readyBook.get(profileId, bookId) as BookFacts | undefined;
        if (!book) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `annotation:create:${bookId}`;

        // A request already answered is answered again, whatever has happened to the highlight since. Its range is not looked at
        // again: it was valid when it was stored, and a different one hashes differently.
        const earlier = operations.find(operationId);
        const range = normalisedRange(body.range);
        if (earlier) {
          const same = range !== null && earlier.scope === scope && earlier.request_hash === hashOf({ tab_id: tabId, range, color, note });
          return same ? { kind: 'replayed', data: JSON.parse(earlier.response) as Annotation } : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        // A PDF book takes no highlight, whatever range is sent (I18).
        if (book.format !== 'txt' && book.format !== 'epub') return { kind: 'refused', status: 422, code: 'unsupported_annotation' };
        if (range === null) return { kind: 'refused', status: 422, code: 'invalid_locator' };
        const refusal = checkAgainstBook(range, book);
        if (refusal !== null) return { kind: 'refused', status: refusal === 'content_mismatch' ? 409 : 422, code: refusal };
        if ((liveCount.get(bookId) as { n: number }).n >= ANNOTATIONS_PER_BOOK_MAX) return { kind: 'refused', status: 422, code: 'limit_reached' };

        // The operation's record was trimmed away but its highlight is still here (live or deleted): never a second record, never a revival.
        const id = recordIdFor('annotation', operationId);
        if (exists.get(id) !== undefined) return { kind: 'refused', status: 409, code: 'operation_id_reused' };

        const at = new Date(now()).toISOString();
        wrote(insert.run(id, bookId, JSON.stringify(range), color, note, sortKeyOf(range, book), at, at, tabId).changes);
        const data: Annotation = { id, kind: 'highlight', range, color, note, revision: 1, created_at: at, updated_at: at, updated_in: tabId };
        operations.record(operationId, scope, hashOf({ tab_id: tabId, range, color, note }), data, at);
        return { kind: 'created', data };
      });
    },

    update(id, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision', 'tab_id', 'color', 'note'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const tabId = tabIdOf(body.tab_id);
      // Each of the two is left out to keep what the highlight has; at least one must be sent.
      const color = body.color === undefined ? undefined : colorOf(body.color);
      const note = body.note === undefined ? undefined : plainText(body.note, ANNOTATION_NOTE_MAX);
      if (mutation === null || tabId === null || color === null || note === null || (color === undefined && note === undefined)) {
        return { kind: 'refused', status: 400, code: 'invalid_request' };
      }
      const { operationId, expectedRevision } = mutation;

      return inTransaction<UpdateOutcome>(db, () => {
        const row = one.get(profileId, id) as AnnotationRow | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `annotation:update:${id}`;
        const requestHash = hashOf({ expected_revision: expectedRevision, tab_id: tabId, color: color ?? null, note: note ?? null });

        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === scope && earlier.request_hash === requestHash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as Annotation }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        const conflict = conflictOf(row, expectedRevision);
        if (conflict) return conflict;

        const at = new Date(now()).toISOString();
        const next = { color: color ?? row.color, note: note ?? row.note };
        wrote(change.run(next.color, next.note, at, tabId, id, expectedRevision).changes);
        const data: Annotation = { ...annotationOf(row), ...next, revision: expectedRevision + 1, updated_at: at, updated_in: tabId };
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
        const row = one.get(profileId, id) as AnnotationRow | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `annotation:delete:${id}`;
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

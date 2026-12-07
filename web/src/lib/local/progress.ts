// Reading progress (DES-0001: Interfaces GET/PUT /api/books/:id/progress; Data ownership `reading_state` and `operations`;
// Failure, retry, conflict: "Progress"; invariants I4 and I5; DES-0002: Interfaces, EPUB and PDF locators, invariant I12).
//
// A save is one BEGIN IMMEDIATE transaction that
//   1. finds an earlier answer under the `operation_id`: the same request gets that answer again, another request under the
//      same ID is `operation_id_reused`;
//   2. checks the locator against the book (I5, I12): its format, its `content_hash`, and its position within the book (a TXT
//      offset within [0, text_length], an EPUB href in the reading order, a PDF page within the page count);
//   3. matches `expected_revision` against the stored revision (0 when nothing is saved) and writes the next one, with the
//      answer stored under the `operation_id`.
// The revision is returned only after COMMIT, with synchronous=FULL (I4). Refusals write nothing: a conflict or an invalid
// locator is not remembered, so the client can try again on the revision it adopts. Book IDs arrive already parsed.
import { LOCATOR_QUOTE_MAX, type ErrorCode, type ProgressRecord, type ProgressSaved, type ReadingLocator } from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf } from './operations.ts';
import type { PreparedFacts } from './prepared.ts';

export { OPERATIONS_RETAINED } from './operations.ts';

export type SaveOutcome =
  | { kind: 'saved'; data: ProgressSaved }
  | { kind: 'replayed'; data: ProgressSaved }
  | { kind: 'conflict'; current: ProgressRecord<ReadingLocator> }
  | { kind: 'refused'; status: 400 | 404 | 409 | 422; code: ErrorCode };

export type ProgressService = {
  /** The saved position of a ready book, `{revision: 0, locator: null}` when none is saved, or null when there is no such ready book. */
  get(bookId: string): ProgressRecord<ReadingLocator> | null;
  /** Saves `body` (the parsed JSON of the request, untrusted) as the position of a ready book. */
  save(bookId: string, body: unknown): SaveOutcome;
};

export type BookFacts = { id: string; content_hash: string; text_length: number | null; format: string };
type StateRow = { locator: string; revision: number; saved_at: string };

/** Why a locator was not accepted: it is not a position in this book (422), or the book's prepared files are not the ones imported (409). */
export type Checked = { locator: ReadingLocator } | { refusal: 'invalid_locator' | 'content_mismatch' };
const invalid: Checked = { refusal: 'invalid_locator' };

const isFraction = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const isQuote = (value: unknown): value is string => typeof value === 'string' && value.length <= LOCATOR_QUOTE_MAX;

function checkedTxt(value: Record<string, unknown>, book: BookFacts): Checked {
  if (!hasOnly(value, ['format', 'schema_version', 'content_version', 'position', 'quote'])) return invalid;
  if (book.text_length === null) return invalid;
  const { position, quote } = value;
  if (!isObject(position) || !hasOnly(position, ['text_offset'])) return invalid;
  const offset = position.text_offset;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > book.text_length) return invalid;
  if (quote !== undefined && !isQuote(quote)) return invalid;
  const locator: ReadingLocator = { format: 'txt', schema_version: 1, content_version: book.content_hash, position: { text_offset: offset } };
  if (quote !== undefined) locator.quote = quote;
  return { locator };
}

function checkedEpub(value: Record<string, unknown>, book: BookFacts, prepared: PreparedFacts): Checked {
  if (!hasOnly(value, ['format', 'schema_version', 'content_version', 'position', 'total_progression', 'quote'])) return invalid;
  const { position, total_progression: total, quote } = value;
  if (!isObject(position) || !hasOnly(position, ['href', 'progression'])) return invalid;
  const { href, progression } = position;
  if (typeof href !== 'string' || !isFraction(progression)) return invalid;
  if (total !== undefined && !isFraction(total)) return invalid;
  if (quote !== undefined && !isQuote(quote)) return invalid;
  // The href must be one of the book's reading order, spelled as publication.json spells it (percent-encoded per segment).
  const order = prepared.readingOrder(book.id, book.content_hash);
  if (order === null) return { refusal: 'content_mismatch' };
  if (!order.has(href)) return invalid;
  const locator: ReadingLocator = { format: 'epub', schema_version: 1, content_version: book.content_hash, position: { href, progression } };
  if (total !== undefined) locator.total_progression = total;
  if (quote !== undefined) locator.quote = quote;
  return { locator };
}

function checkedPdf(value: Record<string, unknown>, book: BookFacts, prepared: PreparedFacts): Checked {
  if (!hasOnly(value, ['format', 'schema_version', 'content_version', 'position'])) return invalid;
  const { position } = value;
  if (!isObject(position) || !hasOnly(position, ['page', 'offset_y'])) return invalid;
  const { page, offset_y: offsetY } = position;
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || !isFraction(offsetY)) return invalid;
  const count = prepared.pageCount(book.id, book.content_hash);
  if (count === null) return { refusal: 'content_mismatch' };
  if (page > count) return invalid;
  return { locator: { format: 'pdf', schema_version: 1, content_version: book.content_hash, position: { page, offset_y: offsetY } } };
}

/** The locator as stored and compared, in a fixed key order, or why it is not a valid position in this book (I5, I12). */
export function checkedLocator(value: unknown, book: BookFacts, prepared: PreparedFacts): Checked {
  if (!isObject(value) || value.schema_version !== 1 || value.content_version !== book.content_hash) return invalid;
  // A locator belongs to a book of its own format only.
  if (value.format !== book.format) return invalid;
  switch (book.format) {
    case 'txt':
      return checkedTxt(value, book);
    case 'epub':
      return checkedEpub(value, book, prepared);
    case 'pdf':
      return checkedPdf(value, book, prepared);
    default:
      return invalid;
  }
}

export function createProgressService({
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
}): ProgressService {
  const readyBook = db.prepare("SELECT id, content_hash, text_length, format FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const stateOf = db.prepare('SELECT locator, revision, saved_at FROM reading_state WHERE book_id = ?');
  const insertState = db.prepare('INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES (?, ?, 1, ?)');
  const updateState = db.prepare('UPDATE reading_state SET locator = ?, revision = revision + 1, saved_at = ? WHERE book_id = ? AND revision = ?');
  const operations = createOperations(db);

  const recordOf = (bookId: string): ProgressRecord<ReadingLocator> => {
    const row = stateOf.get(bookId) as StateRow | undefined;
    return row ? { revision: row.revision, locator: JSON.parse(row.locator) as ReadingLocator, saved_at: row.saved_at } : { revision: 0, locator: null };
  };

  return {
    get(bookId) {
      return readyBook.get(profileId, bookId) === undefined ? null : recordOf(bookId);
    },

    save(bookId, body) {
      if (!isObject(body)) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const readingLocator = body.reading_locator;
      if (mutation === null || readingLocator === undefined) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operationId, expectedRevision } = mutation;

      return inTransaction<SaveOutcome>(db, () => {
        const book = readyBook.get(profileId, bookId) as BookFacts | undefined;
        if (!book) return { kind: 'refused', status: 404, code: 'not_found' };
        const scope = `progress:${bookId}`;

        // A request already answered is answered again, whatever the revision is by now. Its locator is not looked at again:
        // it was valid when it was stored, and a different one hashes differently.
        const earlier = operations.find(operationId);
        const checked = checkedLocator(readingLocator, book, prepared);
        const locator = 'locator' in checked ? checked.locator : null;
        if (earlier) {
          const same = locator !== null && earlier.scope === scope && earlier.request_hash === hashOf({ expected_revision: expectedRevision, reading_locator: locator });
          return same ? { kind: 'replayed', data: JSON.parse(earlier.response) as ProgressSaved } : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        if (locator === null) {
          return 'refusal' in checked && checked.refusal === 'content_mismatch'
            ? { kind: 'refused', status: 409, code: 'content_mismatch' }
            : { kind: 'refused', status: 422, code: 'invalid_locator' };
        }

        const stored = stateOf.get(bookId) as StateRow | undefined;
        const savedRevision = stored?.revision ?? 0;
        if (savedRevision !== expectedRevision) return { kind: 'conflict', current: recordOf(bookId) };

        const savedAt = new Date(now()).toISOString();
        if (stored === undefined) {
          insertState.run(bookId, JSON.stringify(locator), savedAt);
        } else if (Number(updateState.run(JSON.stringify(locator), savedAt, bookId, expectedRevision).changes) !== 1) {
          // Unreachable inside BEGIN IMMEDIATE, but a write that matched nothing must never be acknowledged.
          throw new Error('the reading state changed during its own transaction');
        }
        const data: ProgressSaved = { revision: savedRevision + 1, saved_at: savedAt };
        operations.record(operationId, scope, hashOf({ expected_revision: expectedRevision, reading_locator: locator }), data, savedAt);
        return { kind: 'saved', data };
      });
    },
  };
}

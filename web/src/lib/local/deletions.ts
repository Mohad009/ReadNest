// Deleting a book (DES-0004: Behaviour 7 to 9; Data, the deletion lifecycle; invariants I21 and I24; Interfaces, DELETE /api/books/:id,
// GET /api/deletions and POST /api/deletions/:book_id/retry; DATABASE.md, Concurrency and deletion; D-025, D-029).
//
// Deletion is hide-then-clean. DELETE is one BEGIN IMMEDIATE transaction that
//   1. finds an earlier answer under the `operation_id`: the same request gets it again, however far the cleanup has got (a replay
//      after the book's rows are gone included), another request under the same ID is `operation_id_reused`;
//   2. finds the book: it must be `ready` (404 `not_found` for anything that is not there, and for a book that failed, was canceled
//      or is already being deleted); a book whose import has not finished is 409 `book_busy` (it is removed with the import's own
//      cancel);
//   3. sets the book to `deleting` and writes its deletion record `pending`, with the answer stored under the `operation_id`.
// From that commit every route answers as if the book did not exist, because each one asks for a `ready` book (I21). The answer goes
// out only after COMMIT, and then the book's read grants are dropped from memory and the cleanup is woken.
//
// The cleanup removes the book's folder first (the original and every prepared resource) and the rows last: in one transaction the
// `books` row goes, which cascades to the reading state, bookmarks and highlights (tombstones included), the resources, the
// memberships and the jobs, and the deletion record goes with it. An interruption at any point leaves a `deleting` book with its
// record, which `resume` finishes at the next start before the runtime serves (I24). A folder that cannot be removed (a file another
// program holds open) makes the record `failed` with `cleanup_failed` and one more attempt; the book stays hidden. Retry, and the next
// start, try again. The cleanup removes `books/<id>/` only for a book that is `deleting` or has no row (I24). IDs arrive already parsed.
//
// A backup holds the cleanup (DES-0005, Data ownership: backup lifecycle): while any hold is taken no book's files are removed, so a
// book that was ready when the backup's snapshot was taken keeps its original until the backup has copied it. Deleting still hides
// the book at once; its cleanup runs when the last hold is released.
import type { BookDeleting, BookState, DeletionEntry, DeletionRetried, ErrorCode } from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import type { ReadGrants } from './grants.ts';
import { shownTitle } from './library-search.ts';
import { createOperations, hasOnly, hashOf, isObject, operationIdOf } from './operations.ts';
import type { Refused } from './records.ts';
import { bookDir, removeTree } from './storage.ts';

/** A delete the service accepted, or answered again from its stored answer. */
export type DeleteOutcome = { kind: 'saved'; data: BookDeleting } | { kind: 'replayed'; data: BookDeleting } | Refused;

/** A retry the service accepted, or answered again from its stored answer. */
export type RetryOutcome = { kind: 'saved'; data: DeletionRetried } | { kind: 'replayed'; data: DeletionRetried } | Refused;

export type DeletionService = {
  /** Hides a ready book and starts its cleanup: `body` (the parsed JSON of the request, untrusted) is `{operation_id}`. */
  request(bookId: string, body: unknown): DeleteOutcome;
  /** The pending and failed deletions, in the order they were asked for. */
  list(): DeletionEntry[];
  /** Makes a failed deletion pending again and wakes the cleanup: `{operation_id}`. 404 when there is no such deletion, 409 `not_retryable` when it is not failed. */
  retry(bookId: string, body: unknown): RetryOutcome;
  /**
   * Start-up (I24): gives every `deleting` book a record, makes the failed ones pending, and resolves once every deletion has been
   * tried again; a failure is recorded, not thrown. Called before the runtime reports ready.
   */
  resume(): Promise<number>;
  /**
   * Holds the cleanup: no book's files are removed until the returned release is called (DES-0005). A cleanup already in progress
   * finishes its book; it was being deleted before the hold, so it is not part of what the holder reads.
   */
  hold(): () => void;
  /**
   * A restore's replace (DES-0005): inside the caller's transaction, every book of the profile that is ready, failed or canceled
   * becomes `deleting` with a pending deletion record, so DES-0004's cleanup removes its files and rows. Returns their IDs for
   * `cleanUpHidden`, which is called once that transaction has committed.
   */
  hideLibrary(when: string): string[];
  /** After hideLibrary's transaction has committed: drops the books' read grants and wakes the cleanup. */
  cleanUpHidden(bookIds: readonly string[]): void;
  /** Resolves when no cleanup is running (for tests). */
  idle(): Promise<void>;
  /** No new cleanup starts; resolves once the one in progress is done, so the database can be closed after it. */
  stop(): Promise<void>;
};

export type DeletionOptions = {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  /** The read grants whose entries for a deleted book are dropped. */
  grants: Pick<ReadGrants, 'revokeBook'>;
  now?: () => number;
  /** One line to the console, with no path, title or book text in it. */
  log?: (line: string) => void;
  /** What removes a folder tree; the tests replace it to make a removal fail. */
  removeFolder?: (folder: string) => Promise<void>;
};

const refuse = (status: Refused['status'], code: ErrorCode): Refused => ({ kind: 'refused', status, code });

/** The states of a book whose import has not finished (UPL-05). */
const IN_IMPORT: readonly BookState[] = ['importing', 'validating', 'processing'];

type RecordRow = { book_id: string; state: 'pending' | 'failed'; error_code: string | null; attempts: number };
type ListRow = RecordRow & { source_title: string | null; edited_title: string | null };

export function createDeletionService({ db, dataRoot, profileId, grants, now = Date.now, log = () => undefined, removeFolder = removeTree }: DeletionOptions): DeletionService {
  const bookOf = db.prepare('SELECT state FROM books WHERE profile_id = ? AND id = ?');
  const hide = db.prepare("UPDATE books SET state = 'deleting' WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const addRecord = db.prepare("INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, error_code, updated_at) VALUES (?, ?, ?, 'pending', 0, NULL, ?)");
  const addMissingRecords = db.prepare(
    `INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, error_code, updated_at)
       SELECT id, profile_id, ?, 'pending', 0, NULL, ? FROM books
        WHERE profile_id = ? AND state = 'deleting' AND NOT EXISTS (SELECT 1 FROM deletion_records WHERE deletion_records.book_id = books.id)`,
  );
  const recordOf = db.prepare('SELECT book_id, state, error_code, attempts FROM deletion_records WHERE profile_id = ? AND book_id = ?');
  // Two deletions asked for within one millisecond keep their order by the row's insertion order.
  const listing = db.prepare(
    `SELECT r.book_id, r.state, r.error_code, r.attempts, b.source_title, b.edited_title
       FROM deletion_records r LEFT JOIN books b ON b.id = r.book_id
      WHERE r.profile_id = ? ORDER BY r.requested_at, r.rowid`,
  );
  const pendingIds = db.prepare("SELECT book_id FROM deletion_records WHERE profile_id = ? AND state = 'pending' ORDER BY requested_at, rowid");
  const makePending = db.prepare("UPDATE deletion_records SET state = 'pending', error_code = NULL, updated_at = ? WHERE profile_id = ? AND book_id = ? AND state = 'failed'");
  const makeAllPending = db.prepare("UPDATE deletion_records SET state = 'pending', error_code = NULL, updated_at = ? WHERE profile_id = ? AND state = 'failed'");
  const markFailed = db.prepare("UPDATE deletion_records SET state = 'failed', error_code = 'cleanup_failed', attempts = attempts + 1, updated_at = ? WHERE profile_id = ? AND book_id = ?");
  const libraryBooks = db.prepare("SELECT id FROM books WHERE profile_id = ? AND state IN ('ready', 'failed', 'canceled')");
  const hideAny = db.prepare("UPDATE books SET state = 'deleting' WHERE profile_id = ? AND id = ? AND state IN ('ready', 'failed', 'canceled')");
  const dropStaleRecord = db.prepare('DELETE FROM deletion_records WHERE profile_id = ? AND book_id = ?');
  const dropBook = db.prepare("DELETE FROM books WHERE profile_id = ? AND id = ? AND state = 'deleting'");
  const dropRecord = db.prepare('DELETE FROM deletion_records WHERE profile_id = ? AND book_id = ?');
  const operations = createOperations(db);
  const at = (): string => new Date(now()).toISOString();

  /** The stored answer of an earlier request under `operationId` when it was this very request, else the refusal; null when there is none. */
  const replayOf = <Data>(operationId: string, scope: string, hash: string): { kind: 'replayed'; data: Data } | Refused | null => {
    const earlier = operations.find(operationId);
    if (!earlier) return null;
    return earlier.scope === scope && earlier.request_hash === hash ? { kind: 'replayed', data: JSON.parse(earlier.response) as Data } : refuse(409, 'operation_id_reused');
  };

  // ---- The cleanup: one at a time, files first and rows last ----
  let running: Promise<void> | null = null;
  let again = false;
  let stopping = false;
  let holds = 0;

  /** Removes one deletion's folder, then its rows. A folder that will not go is recorded as failed; nothing here throws. */
  async function cleanUp(bookId: string): Promise<void> {
    const book = bookOf.get(profileId, bookId) as { state: BookState } | undefined;
    // A record whose book is not being deleted names no folder to remove (I24): the record is stale and goes.
    if (book !== undefined && book.state !== 'deleting') {
      dropRecord.run(profileId, bookId);
      return;
    }
    try {
      await removeFolder(bookDir(dataRoot, bookId));
    } catch (error) {
      markFailed.run(at(), profileId, bookId);
      log(`Readnest could not remove all the files of a deleted book (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); it stays hidden and can be retried.`);
      return;
    }
    // The rows last, in one transaction: the book's row, whose cascade takes everything of it, and its record.
    inTransaction(db, () => {
      dropBook.run(profileId, bookId);
      dropRecord.run(profileId, bookId);
    });
  }

  async function drain(): Promise<void> {
    // The caller stores the promise this returns; the first await lets it do that before the loop can end and clear it.
    await Promise.resolve();
    try {
      while (again && !stopping && holds === 0) {
        again = false;
        for (const row of pendingIds.all(profileId) as { book_id: string }[]) {
          if (stopping) return;
          if (holds > 0) {
            // The rest wait for the release, which wakes the cleanup again.
            again = true;
            return;
          }
          try {
            await cleanUp(row.book_id);
          } catch (error) {
            // A database error here leaves the record as it was; the next start resumes it.
            log(`Readnest could not finish removing a deleted book (${error instanceof Error ? error.message : 'unknown error'}).`);
          }
        }
      }
    } finally {
      running = null;
    }
  }

  function wake(): void {
    again = true;
    if (running === null && !stopping && holds === 0) running = drain();
  }

  const idle = async (): Promise<void> => {
    while (running !== null) await running;
  };

  return {
    request(bookId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `book-delete:${bookId}`;
      const hash = hashOf({ op: 'delete' });

      const outcome = inTransaction<DeleteOutcome>(db, () => {
        const replay = replayOf<BookDeleting>(operationId, scope, hash);
        if (replay) return replay;
        const book = bookOf.get(profileId, bookId) as { state: BookState } | undefined;
        if (book === undefined) return refuse(404, 'not_found');
        if (IN_IMPORT.includes(book.state)) return refuse(409, 'book_busy');
        if (book.state !== 'ready') return refuse(404, 'not_found');
        // The book is hidden and its record written together: a stop between them cannot leave one without the other (I21, I24).
        if (Number(hide.run(profileId, bookId).changes) !== 1) throw new Error('the book changed during its own transaction');
        const when = at();
        addRecord.run(bookId, profileId, when, when);
        const data: BookDeleting = { id: bookId, state: 'deleting' };
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
      if (outcome.kind === 'saved') {
        grants.revokeBook(bookId);
        wake();
      }
      return outcome;
    },

    list() {
      return (listing.all(profileId) as ListRow[]).map((row) => ({
        book_id: row.book_id,
        // A record whose book row is already gone has no title to show; the cleanup is about to drop it.
        title: row.source_title === null ? '' : shownTitle({ source_title: row.source_title, edited_title: row.edited_title }),
        state: row.state,
        error_code: row.error_code as ErrorCode | null,
        attempts: row.attempts,
      }));
    },

    retry(bookId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `deletion-retry:${bookId}`;
      const hash = hashOf({ op: 'retry' });

      const outcome = inTransaction<RetryOutcome>(db, () => {
        const replay = replayOf<DeletionRetried>(operationId, scope, hash);
        if (replay) return replay;
        const record = recordOf.get(profileId, bookId) as RecordRow | undefined;
        if (record === undefined) return refuse(404, 'not_found');
        if (record.state !== 'failed') return refuse(409, 'not_retryable');
        const when = at();
        if (Number(makePending.run(when, profileId, bookId).changes) !== 1) throw new Error('the deletion changed during its own transaction');
        const data: DeletionRetried = { book_id: bookId, state: 'pending' };
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
      if (outcome.kind === 'saved') wake();
      return outcome;
    },

    async resume() {
      const when = at();
      // Every deleting book has a record (I24), and the next start tries a failed deletion again.
      const waiting = inTransaction(db, () => {
        addMissingRecords.run(when, when, profileId);
        makeAllPending.run(when, profileId);
        return (pendingIds.all(profileId) as unknown[]).length;
      });
      if (waiting === 0) return 0;
      wake();
      await idle();
      return waiting;
    },

    hold() {
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds === 0 && again) wake();
      };
    },

    hideLibrary(when) {
      const ids = (libraryBooks.all(profileId) as { id: string }[]).map((row) => row.id);
      for (const id of ids) {
        if (Number(hideAny.run(profileId, id).changes) !== 1) throw new Error('a book changed during the replace transaction');
        dropStaleRecord.run(profileId, id);
        addRecord.run(id, profileId, when, when);
      }
      return ids;
    },

    cleanUpHidden(bookIds) {
      for (const id of bookIds) grants.revokeBook(id);
      if (bookIds.length > 0) wake();
    },

    idle,

    async stop() {
      stopping = true;
      await idle();
    },
  };
}

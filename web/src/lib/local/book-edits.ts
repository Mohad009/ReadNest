// Changing a book's user-owned fields (DES-0004: Behaviour 4 and 6; Data, `books.revision`; invariants I23 and I25; Interfaces,
// PATCH /api/books/:id). The user-owned fields are the edited title and author, the reading status and the favourite mark; the
// source title and author, and the original file, are never touched (I25).
//
// Every request is one BEGIN IMMEDIATE transaction that
//   1. finds the book, which must be ready (404 `not_found` for anything else);
//   2. finds an earlier answer under the `operation_id`: the same request gets it again whatever the revision is by now (a replay
//      is 200 with the stored book), another request under the same ID is `operation_id_reused`;
//   3. matches `expected_revision` against the book's revision (I23): a stale one is a 409 `revision_conflict` carrying the current
//      book, and nothing is written;
//   4. writes the changed fields with the next revision (one added to the revision however many fields changed; a request that
//      changes nothing leaves the revision alone) and stores the answer under the `operation_id`.
// The answer goes out only after COMMIT, with synchronous=FULL. A refusal writes nothing and is not remembered. IDs arrive already parsed.
import {
  BOOK_AUTHOR_MAX,
  BOOK_TITLE_MAX,
  READING_STATUSES,
  type BookDetail,
  type BookProgress,
  type ReadingStatus,
} from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import type { Library } from './library.ts';
import { bookKeys } from './library-search.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf } from './operations.ts';
import { plainLine, type Refused } from './records.ts';

export type BookEditOutcome =
  | { kind: 'saved'; data: BookDetail<BookProgress> }
  | { kind: 'replayed'; data: BookDetail<BookProgress> }
  | { kind: 'conflict'; current: BookDetail<BookProgress> }
  | Refused;

export type BookEditService = {
  /** Applies `body` (the parsed JSON of the request, untrusted) to a ready book. `bookId` is a UUID already parsed. */
  update(bookId: string, body: unknown): BookEditOutcome;
};

type StoredFields = {
  source_title: string;
  source_author: string | null;
  edited_title: string | null;
  edited_author: string | null;
  reading_status: ReadingStatus;
  favorite: number;
  revision: number;
};

/** What a valid request asks for: a key is present only when the request named it; `null` puts the source value back. */
type Changes = { title?: string | null; author?: string | null; reading_status?: ReadingStatus; favorite?: boolean };

const FIELDS = ['title', 'author', 'reading_status', 'favorite'] as const;

/** The fields of `body`, or the refusal: 400 for a body of the wrong shape, 422 for a value that is not allowed. */
function checkedChanges(body: Record<string, unknown>): Changes | Refused {
  const refuse = (status: 400 | 422, code: 'invalid_request' | 'invalid_text'): Refused => ({ kind: 'refused', status, code });
  if (!hasOnly(body, ['operation_id', 'expected_revision', ...FIELDS]) || !FIELDS.some((key) => key in body)) return refuse(400, 'invalid_request');
  const changes: Changes = {};
  if ('title' in body) {
    const title = body.title === null ? null : plainLine(body.title, 1, BOOK_TITLE_MAX);
    if (body.title !== null && title === null) return refuse(422, 'invalid_text');
    changes.title = title;
  }
  if ('author' in body) {
    const author = body.author === null ? null : plainLine(body.author, 0, BOOK_AUTHOR_MAX);
    if (body.author !== null && author === null) return refuse(422, 'invalid_text');
    changes.author = author;
  }
  if ('reading_status' in body) {
    const status = body.reading_status;
    if (typeof status !== 'string' || !(READING_STATUSES as readonly string[]).includes(status)) return refuse(422, 'invalid_request');
    changes.reading_status = status as ReadingStatus;
  }
  if ('favorite' in body) {
    if (typeof body.favorite !== 'boolean') return refuse(422, 'invalid_request');
    changes.favorite = body.favorite;
  }
  return changes;
}

export function createBookEditService({
  db,
  profileId,
  library,
  now = Date.now,
}: {
  db: DatabaseSync;
  profileId: string;
  library: Library;
  now?: () => number;
}): BookEditService {
  const readyBook = db.prepare("SELECT source_title, source_author, edited_title, edited_author, reading_status, favorite, revision FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const update = db.prepare(
    "UPDATE books SET edited_title = ?, edited_author = ?, reading_status = ?, favorite = ?, title_key = ?, author_key = ?, revision = revision + 1 WHERE profile_id = ? AND id = ? AND state = 'ready' AND revision = ?",
  );
  const operations = createOperations(db);

  /** The book as the library reports it, inside the transaction that has just found it ready. */
  const detailOf = (bookId: string): BookDetail<BookProgress> => {
    const book = library.getBook(bookId);
    if (book === null) throw new Error('a ready book vanished during its own transaction');
    return book;
  };

  return {
    update(bookId, body) {
      if (!isObject(body)) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      if (mutation === null) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const changes = checkedChanges(body);
      if ('kind' in changes) return changes;
      const { operationId, expectedRevision } = mutation;
      const scope = `book:${bookId}`;
      // The request as it was understood, with the text as it is stored, so the same request written another way replays.
      const hash = hashOf({ expected_revision: expectedRevision, ...changes });

      return inTransaction<BookEditOutcome>(db, () => {
        const row = readyBook.get(profileId, bookId) as StoredFields | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === scope && earlier.request_hash === hash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as BookDetail<BookProgress> }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        if (row.revision !== expectedRevision) return { kind: 'conflict', current: detailOf(bookId) };

        const next = {
          edited_title: 'title' in changes ? (changes.title ?? null) : row.edited_title,
          edited_author: 'author' in changes ? (changes.author ?? null) : row.edited_author,
          reading_status: changes.reading_status ?? row.reading_status,
          favorite: changes.favorite === undefined ? row.favorite : changes.favorite ? 1 : 0,
        };
        const changed =
          next.edited_title !== row.edited_title ||
          next.edited_author !== row.edited_author ||
          next.reading_status !== row.reading_status ||
          next.favorite !== row.favorite;
        if (changed) {
          // The search and sort keys follow the title and author shown (library-search.ts); the source values stay as they were (I25).
          const keys = bookKeys({ ...row, edited_title: next.edited_title, edited_author: next.edited_author });
          const result = update.run(next.edited_title, next.edited_author, next.reading_status, next.favorite, keys.title_key, keys.author_key, profileId, bookId, expectedRevision);
          // Unreachable inside BEGIN IMMEDIATE, but a write that matched nothing must never be acknowledged.
          if (Number(result.changes) !== 1) throw new Error('the book changed during its own transaction');
        }
        const data = detailOf(bookId);
        operations.record(operationId, scope, hash, data, new Date(now()).toISOString());
        return { kind: 'saved', data };
      });
    },
  };
}

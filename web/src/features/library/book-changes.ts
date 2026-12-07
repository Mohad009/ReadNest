// How a change to a book is sent and kept (DES-0004, Behaviour 4 to 6, Interfaces and Failure). Pure: no React, no DOM.
//
// - Status, favourite and collection membership are jobs for a SerialSaver: one at a time, in order, each on the revision the one
//   before left. A job that gets no answer keeps its operation ID and revision, so that Retry replays the same request. A 409
//   revision_conflict on a status or favourite is resolved without asking: the tab adopts the current book and sends its change again
//   on that revision, since it is the reader's latest intent (as reading positions, D-029).
// - A title or author change goes through `sendTextChange`; `resolveTextConflict` says whether the other tab's change needs the
//   both-versions dialog (DESIGN.md, Conflicts) or can be sent again on the current revision.
import type { BookDetail, BookProgress, ReadingStatus, UpdateBookRequest } from '../../lib/contracts.ts';
import { BOOK_AUTHOR_MAX, BOOK_TITLE_MAX } from '../../lib/contracts.ts';
import { toFailure, type ApiClient, type ApiFailure } from '../api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';
import { createLibrarySync } from './library-sync.ts';

export type Book = BookDetail<BookProgress>;

/** Conflicts answered in a row before a change stops being sent (another tab keeps changing the book). */
export const MAX_CONFLICTS = 4;

/** The book as a 409 reports it, from the other kinds of record a conflict can carry. */
export function isBookRecord(value: unknown): value is Book {
  return typeof value === 'object' && value !== null && 'reading_status' in value && 'edited_title' in value && typeof (value as { revision?: unknown }).revision === 'number';
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The serial saver
// ---------------------------------------------------------------------------------------------------------------------------------

export type SaverState = 'idle' | 'saving' | 'saved' | 'attention';
export type SaverView = { state: SaverState; failure: ApiFailure | null; retryable: boolean };

/** Whether a failed request is worth sending again: it got no answer, or the runtime failed; a refusal would only be refused again. */
export const isRetryable = (failure: ApiFailure): boolean => failure.kind === 'runtime_stopped' || (failure.kind === 'http' && failure.status >= 500);

/**
 * Runs jobs one at a time in the order they were added. A retryable failure pauses the queue with the failed job at its head (state
 * `attention`); `retry()` runs it again, and then the jobs behind it. A refusal drops its job and goes on; when the queue is empty the
 * state is `attention` with that failure, and `retry()` only dismisses it. `saved` stays until the next job (the caller fades it).
 */
export class SerialSaver {
  readonly #jobs: (() => Promise<void>)[] = [];
  readonly #listener: (view: SaverView) => void;
  readonly #waiting: (() => void)[] = [];
  #running = false;
  #paused = false;
  #refused: ApiFailure | null = null;
  #view: SaverView = { state: 'idle', failure: null, retryable: false };
  #alive = true;

  constructor(listener: (view: SaverView) => void) {
    this.#listener = listener;
  }

  get view(): SaverView {
    return this.#view;
  }

  enqueue(job: () => Promise<void>): void {
    this.#jobs.push(job);
    this.#refused = null;
    void this.#pump();
  }

  retry(): void {
    if (this.#paused) {
      this.#paused = false;
      void this.#pump();
    } else if (this.#view.state === 'attention') {
      this.#refused = null;
      this.#set({ state: 'idle', failure: null, retryable: false });
    }
  }

  /** Resolves once nothing is running or waiting to be sent (or the queue is paused for a retry). */
  drain(): Promise<void> {
    if (!this.#running) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  /** The saver stops reporting (the screen is gone); jobs already started still finish. */
  dispose(): void {
    this.#alive = false;
  }

  #set(view: SaverView): void {
    this.#view = view;
    if (this.#alive) this.#listener(view);
  }

  #release(): void {
    for (const resolve of this.#waiting.splice(0)) resolve();
  }

  async #pump(): Promise<void> {
    if (this.#running || this.#paused || this.#jobs.length === 0) return;
    this.#running = true;
    this.#set({ state: 'saving', failure: null, retryable: false });
    while (this.#jobs.length > 0) {
      const job = this.#jobs[0] as () => Promise<void>;
      try {
        await job();
        this.#jobs.shift();
      } catch (error) {
        const failure = toFailure(error);
        if (isRetryable(failure)) {
          this.#paused = true;
          this.#running = false;
          this.#set({ state: 'attention', failure, retryable: true });
          this.#release();
          return;
        }
        this.#jobs.shift();
        this.#refused = failure;
      }
    }
    this.#running = false;
    this.#set(this.#refused === null ? { state: 'saved', failure: null, retryable: false } : { state: 'attention', failure: this.#refused, retryable: false });
    this.#release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Status and favourite
// ---------------------------------------------------------------------------------------------------------------------------------

export type FieldPatch = { reading_status?: ReadingStatus; favorite?: boolean };

/** The revision a job sends on, read when it runs; and where it puts the book the runtime answered with. */
export type Revisions = { current(): number; adopt(book: Book): void };

type Ids = () => string;
const newId: Ids = () => crypto.randomUUID();

/** A job for the saver that sets a status or the favourite mark. See the head of this file for the conflict rule. */
export function bookFieldsJob(api: Pick<ApiClient, 'updateBook'>, bookId: string, patch: FieldPatch, revisions: Revisions, ids: Ids = newId): () => Promise<void> {
  let attempt: { operationId: string; revision: number } | null = null;
  return async () => {
    attempt ??= { operationId: ids(), revision: revisions.current() };
    for (let conflicts = 0; ; conflicts += 1) {
      try {
        revisions.adopt(await api.updateBook(bookId, { operation_id: attempt.operationId, expected_revision: attempt.revision, ...patch }));
        return;
      } catch (error) {
        const failure = toFailure(error);
        if (failure.kind === 'conflict' && isBookRecord(failure.current) && conflicts < MAX_CONFLICTS) {
          // Another revision is another request: it gets its own operation ID.
          revisions.adopt(failure.current);
          attempt = { operationId: ids(), revision: failure.current.revision };
          continue;
        }
        throw failure;
      }
    }
  };
}

/** A job that puts the book in a collection or takes it out (both idempotent, so a replay or a repeat is safe). */
export function membershipJob(api: Pick<ApiClient, 'addToCollection' | 'removeFromCollection'>, collectionId: string, bookId: string, member: boolean, ids: Ids = newId): () => Promise<void> {
  const operationId = ids();
  return async () => {
    await (member ? api.addToCollection : api.removeFromCollection)(collectionId, bookId, { operation_id: operationId });
  };
}

/** Tells the other tabs (library tabs read their list again; reader tabs of this book read its title again). */
let announcer: ReturnType<typeof createLibrarySync> | null = null;
export function announceBookUpdated(bookId: string): void {
  announcer ??= createLibrarySync();
  announcer.announce({ book_id: bookId, change: 'updated' });
}

/** Tells the other tabs the book was deleted: library tabs read their list again, and a reader tab of the book shows the deleted-book state. */
export function announceBookDeleted(bookId: string): void {
  announcer ??= createLibrarySync();
  announcer.announce({ book_id: bookId, change: 'deleted' });
}

/** Tells the other tabs the library was replaced from a backup (DES-0005, Behaviour 6): library tabs read their list again, reader tabs say so. */
export function announceLibraryRestored(): void {
  announcer ??= createLibrarySync();
  announcer.announce({ change: 'restored' });
}

/** What a failed change says, in the screen's words; `retry` says whether Retry can help. */
export function changeFailureMessage(failure: ApiFailure): string {
  if (failure.kind === 'runtime_stopped') return RUNTIME_STOPPED_MESSAGE;
  if (failure.kind === 'session_expired') return SESSION_EXPIRED_MESSAGE;
  if (failure.status === 404) return 'This book is not in your library any more, so the change was not saved.';
  if (failure.code === 'invalid_text') return 'A title or author cannot have line breaks or other control characters.';
  if (isRetryable(failure)) return 'Readnest could not save this. Try again.';
  return `The change was not saved${failure.status > 0 ? ` (error ${failure.status})` : ''}.`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Title and author
// ---------------------------------------------------------------------------------------------------------------------------------

/** A title or author change: a string is the new value (an empty author clears it); `null` puts back the file's value; absent is left alone. */
export type TextChange = { title?: string | null; author?: string | null };

/** Why a title or author change is not saved. It carries the change itself, so that Retry replays that change (with its operation ID), never another one. */
export type TextProblem = { message: string; retry: boolean; replay: { change: TextChange; base: { title: string; author: string } } };

export const textProblem = (failure: ApiFailure, change: TextChange, base: { title: string; author: string }): TextProblem => ({
  message: changeFailureMessage(failure),
  retry: isRetryable(failure),
  replay: { change, base },
});

/** What Retry sends: the change that failed, or nothing when there is no problem Retry can help with. */
export const replayOf = (problem: TextProblem | null): TextProblem['replay'] | null => (problem !== null && problem.retry ? problem.replay : null);

const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const length = (text: string): number => Array.from(text).length;
const plain = (text: string): string => text.normalize('NFC').trim();

/** The checked values of the Edit details form, or what is wrong with them (DES-0004, Behaviour 6: a title of 1 to 500 characters, an author of 0 to 500, no control characters). */
export function checkBookText(input: { title: string; author: string }): { title: string; author: string } | { problem: string; field: 'title' | 'author' } {
  const title = plain(input.title);
  const author = plain(input.author);
  if (title === '') return { problem: 'Enter a title.', field: 'title' };
  if (CONTROL.test(input.title)) return { problem: 'A title cannot have line breaks or other control characters.', field: 'title' };
  if (length(title) > BOOK_TITLE_MAX) return { problem: `A title can have up to ${BOOK_TITLE_MAX} characters.`, field: 'title' };
  if (CONTROL.test(input.author)) return { problem: 'An author cannot have line breaks or other control characters.', field: 'author' };
  if (length(author) > BOOK_AUTHOR_MAX) return { problem: `An author can have up to ${BOOK_AUTHOR_MAX} characters.`, field: 'author' };
  return { title, author };
}

/** The title and author the book shows; an author the book has none of is the empty string. */
export const shownText = (book: Pick<Book, 'title' | 'author'>): { title: string; author: string } => ({ title: book.title, author: book.author ?? '' });

/** What the change leaves the book showing, field by field (a field it does not name is not in the answer). */
export function intendedText(change: TextChange, book: Pick<Book, 'source_title' | 'source_author'>): { title?: string; author?: string } {
  const out: { title?: string; author?: string } = {};
  if (change.title !== undefined) out.title = change.title === null ? book.source_title : change.title;
  if (change.author !== undefined) out.author = change.author === null ? (book.source_author ?? '') : change.author;
  return out;
}

export type TextRow = { field: 'Title' | 'Author' | 'Name'; theirs: string; mine: string };
export type TextVerdict =
  /** The current book already shows what the change would make: nothing to send. */
  | { kind: 'same' }
  /** The other tab changed something else (a status, a favourite mark): send again on the current revision. */
  | { kind: 'resend' }
  /** The other tab changed what this change sets, to something else: ask, showing both versions. */
  | { kind: 'ask'; rows: TextRow[] };

/**
 * `base` is the title and author this tab last saw before the change was made, `current` the book as the runtime has it now.
 * A field the change sets is in conflict when the other tab changed it (it is not what `base` had) and it is not what this tab
 * is setting it to.
 */
export function resolveTextConflict(change: TextChange, base: { title: string; author: string }, current: Book): TextVerdict {
  const intended = intendedText(change, current);
  const now = shownText(current);
  const rows: TextRow[] = [];
  let differs = false;
  for (const [key, label] of [['title', 'Title'], ['author', 'Author']] as const) {
    const mine = intended[key];
    if (mine === undefined) continue;
    if (mine !== now[key]) differs = true;
    if (mine !== now[key] && now[key] !== base[key]) rows.push({ field: label, theirs: now[key], mine });
  }
  if (rows.length > 0) return { kind: 'ask', rows };
  return differs ? { kind: 'resend' } : { kind: 'same' };
}

/** One request of a title or author change; it rejects with an ApiFailure (a `conflict` one carries the current book). */
export function sendTextChange(api: Pick<ApiClient, 'updateBook'>, bookId: string, change: TextChange, attempt: { operationId: string; revision: number }): Promise<Book> {
  const request: UpdateBookRequest = { operation_id: attempt.operationId, expected_revision: attempt.revision, ...change };
  return api.updateBook(bookId, request);
}

/** The time the other tab's version is said to have been made: when this tab learned of it ("Changed in another tab at 14:02"). */
export function clockTime(at: Date, locale?: string): string {
  return at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

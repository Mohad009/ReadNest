// What a tab does once its book is deleted (DES-0004, Behaviour 7 and 8; invariant I21 on the client): the client asks about a gone book
// no more, a reader tab learns of the deletion three ways and drops what it held, and the Delete book dialog's failures and status
// message. The runtime's side is in deletions.test.ts.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Bookmark, ReadingLocator } from '../src/lib/contracts.ts';
import { annotationsPendingKey } from '../src/features/annotations/annotation-controller.ts';
import { createBookmarkController, pendingKey as bookmarksPendingKey, type BookmarkApi } from '../src/features/annotations/bookmark-controller.ts';
import { ApiFailure, createApiClient } from '../src/features/api/client.ts';
import { bookOfPath, forgetGoneBooks, isBookGone, markBookGone, onApiNotFound, reportNotFound } from '../src/features/api/gone-books.ts';
import { clearDeleted, deleteFailure, deletedStatus, peekDeleted, rememberDeleted } from '../src/features/library/delete-book.ts';
import type { LibraryChange } from '../src/features/library/library-sync.ts';
import { dropPendingChanges } from '../src/features/reader/drop-pending.ts';
import { createSaveController, pendingKey as positionPendingKey } from '../src/features/reader/save-controller.ts';
import { watchDeletedBook } from '../src/features/reader/watch-deleted-book.ts';

const BOOK = '7c1f0e0a-2b3d-4c5e-8f60-718293a4b5c6';
const OTHER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const HASH = 'd'.repeat(64);

afterEach(() => forgetGoneBooks());

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const NOT_FOUND = { error: { code: 'not_found', message: 'x' }, meta: { request_id: 'r' } };

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

test('bookOfPath names the book of /api/books/<id> and its sub-paths, and nothing else', () => {
  assert.equal(bookOfPath(`/api/books/${BOOK}`), BOOK);
  assert.equal(bookOfPath(`/api/books/${BOOK}/progress`), BOOK);
  assert.equal(bookOfPath(`/api/books/${BOOK}?x=1`), BOOK);
  assert.equal(bookOfPath('/api/books'), null);
  assert.equal(bookOfPath('/api/books?view=all'), null);
  assert.equal(bookOfPath('/api/bookmarks/abc'), null);
  assert.equal(bookOfPath('/api/books/%E0%A4%A'), null, 'a malformed escape names no book');
});

test('the client answers 404 not_found itself for a book the tab knows is gone, without a request, and still asks about every other book', async () => {
  const sent: string[] = [];
  const api = createApiClient(async (path) => {
    sent.push(path);
    return jsonResponse(200, { data: { id: 'x' }, meta: { request_id: 'r' } });
  });
  markBookGone(BOOK);
  for (const call of [() => api.getBook(BOOK), () => api.getProgress(BOOK), () => api.openBook(BOOK), () => api.getText(BOOK), () => api.deleteBook(BOOK, { operation_id: 'op-1-abcdef' })]) {
    await assert.rejects(call(), (error: unknown) => error instanceof ApiFailure && error.status === 404 && error.code === 'not_found');
  }
  assert.deepEqual(sent, [], 'nothing was sent for the gone book');
  await api.getBook(OTHER);
  await api.listBooks(null);
  assert.equal(sent.length, 2, 'another book and the list are still asked');
});

test('deleteBook sends DELETE with the operation ID and returns the 202 answer', async () => {
  const seen: { path: string; init: RequestInit | undefined }[] = [];
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    return jsonResponse(202, { data: { id: BOOK, state: 'deleting' }, meta: { request_id: 'r' } });
  });
  assert.deepEqual(await api.deleteBook(BOOK, { operation_id: 'op-1-abcdef' }), { id: BOOK, state: 'deleting' });
  assert.equal(seen[0].path, `/api/books/${BOOK}`);
  assert.equal(seen[0].init?.method, 'DELETE');
  assert.deepEqual(JSON.parse(seen[0].init?.body as string), { operation_id: 'op-1-abcdef' });
});

test('every 404 the client gets is reported to the listeners with its path; other failures are not', async () => {
  const api = createApiClient(async (path) => (path.endsWith('/progress') ? jsonResponse(404, NOT_FOUND) : jsonResponse(500, { error: { code: 'internal_error' } })));
  const heard: string[] = [];
  const stop = onApiNotFound((path) => heard.push(path));
  await assert.rejects(api.getProgress(BOOK));
  await assert.rejects(api.getBook(BOOK));
  stop();
  await assert.rejects(api.getProgress(BOOK));
  assert.deepEqual(heard, [`/api/books/${BOOK}/progress`]);
});

/** A reader tab's watch with fakes for the channel, the client's 404 reports and the page's visibility. */
function watch(statusOfBook: () => Promise<number> = async () => 200) {
  const channel = new Set<(change: LibraryChange) => void>();
  const notFound = new Set<(path: string) => void>();
  const visible = new Set<() => void>();
  let state = 'hidden';
  const deleted: number[] = [];
  const reasons: string[] = [];
  const checks = { count: 0 };
  const stop = watchDeletedBook({
    bookId: BOOK,
    subscribe: (onChange) => {
      channel.add(onChange);
      return () => channel.delete(onChange);
    },
    onNotFound: (listener) => {
      notFound.add(listener);
      return () => notFound.delete(listener);
    },
    statusOfBook: async () => {
      checks.count += 1;
      return statusOfBook();
    },
    visibility: {
      state: () => state,
      listen: (onChange) => {
        visible.add(onChange);
        return () => visible.delete(onChange);
      },
    },
    onDeleted: (why) => {
      deleted.push(1);
      reasons.push(why);
    },
  });
  return {
    stop,
    deleted,
    reasons,
    checks,
    say: (change: LibraryChange) => channel.forEach((listener) => listener(change)),
    notFound: (path: string) => notFound.forEach((listener) => listener(path)),
    show: () => {
      state = 'visible';
      visible.forEach((listener) => listener());
    },
    hide: () => {
      state = 'hidden';
      visible.forEach((listener) => listener());
    },
    listeners: () => channel.size + notFound.size + visible.size,
  };
}
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('a reader tab learns of the deletion from the library channel, once, and the tab then asks about the book no more; other books and updates change nothing', async () => {
  const w = watch();
  w.say({ book_id: OTHER, change: 'deleted' });
  w.say({ book_id: BOOK, change: 'updated' });
  assert.deepEqual(w.deleted, []);
  assert.equal(isBookGone(BOOK), false);
  w.say({ book_id: BOOK, change: 'deleted' });
  w.say({ book_id: BOOK, change: 'deleted' });
  assert.deepEqual(w.deleted, [1], 'the tab is told once');
  assert.equal(isBookGone(BOOK), true);
  assert.equal(w.checks.count, 0, 'the message needs no check');
});

test("a reader tab learns from the library channel that another tab restored a backup: its book is gone, as 'replaced', once", () => {
  const w = watch();
  w.say({ change: 'restored' });
  w.say({ change: 'restored' });
  w.say({ book_id: BOOK, change: 'deleted' });
  assert.deepEqual(w.reasons, ['replaced'], 'the tab is told once, that the library was replaced');
  assert.equal(isBookGone(BOOK), true, 'the tab asks about the old book no more');
});

test('a deletion is told as deleted', () => {
  const w = watch();
  w.say({ book_id: BOOK, change: 'deleted' });
  assert.deepEqual(w.reasons, ['deleted']);
});

test('a 404 on a request under /api/books/<id> means the book is gone; a 404 for another book does not', () => {
  const w = watch();
  w.notFound(`/api/books/${OTHER}/progress`);
  w.notFound('/api/preferences');
  assert.deepEqual(w.deleted, []);
  w.notFound(`/api/books/${BOOK}/bookmarks`);
  assert.deepEqual(w.deleted, [1]);
  assert.equal(isBookGone(BOOK), true);
});

test('a 404 on a bookmark or a highlight is checked against the book: gone only when the book answers 404', async () => {
  let status = 200;
  const w = watch(async () => status);
  w.notFound('/api/bookmarks/abc');
  await settle();
  assert.equal(w.checks.count, 1);
  assert.deepEqual(w.deleted, [], 'the book is there: only the record was missing');
  status = 404;
  w.notFound('/api/annotations/def');
  await settle();
  assert.deepEqual(w.deleted, [1]);
  assert.equal(isBookGone(BOOK), true);
});

test('a tab that becomes visible reads the book: 404 is a deletion, an answer or no answer is not; hiding the tab reads nothing', async () => {
  let status = 200;
  let fails = false;
  const w = watch(async () => {
    if (fails) throw new ApiFailure('runtime_stopped', 0, null);
    return status;
  });
  w.hide();
  assert.equal(w.checks.count, 0);
  w.show();
  await settle();
  assert.equal(w.checks.count, 1);
  assert.deepEqual(w.deleted, []);
  fails = true;
  w.show();
  await settle();
  assert.deepEqual(w.deleted, [], 'a runtime that does not answer is not a deletion');
  fails = false;
  status = 404;
  w.show();
  await settle();
  assert.deepEqual(w.deleted, [1]);
  w.show();
  await settle();
  assert.equal(w.checks.count, 3, 'once the deletion is known the book is not read again');
});

test('stopping the watch removes every listener and nothing is heard after it', () => {
  const w = watch();
  assert.equal(w.listeners(), 3);
  w.stop();
  assert.equal(w.listeners(), 0);
  w.say({ book_id: BOOK, change: 'deleted' });
  assert.deepEqual(w.deleted, []);
});

test('dropPendingChanges removes the position, the bookmarks and the highlights a tab held for the book, and only for that book', () => {
  const storage = new MemoryStorage();
  for (const id of [BOOK, OTHER]) {
    storage.setItem(positionPendingKey(id), '{}');
    storage.setItem(bookmarksPendingKey(id), '[]');
    storage.setItem(annotationsPendingKey(id), '[]');
  }
  dropPendingChanges(storage, BOOK);
  assert.deepEqual([...Array(storage.length).keys()].map((i) => storage.key(i)).sort(), [annotationsPendingKey(OTHER), bookmarksPendingKey(OTHER), positionPendingKey(OTHER)].sort());
  dropPendingChanges(null, BOOK);
});

test('the save controller stores no pending position for a book the tab knows is gone', () => {
  const rig = (storage: MemoryStorage) => {
    const controller = createSaveController(
      {
        bookId: BOOK,
        contentVersion: HASH,
        storage,
        now: () => 1_000,
        setTimer: () => 0,
        clearTimer: () => undefined,
        newOperationId: () => 'op-1-abcdef',
        put: () => new Promise(() => undefined),
        onChange: () => undefined,
      },
      { revision: 0, savedOffset: null, pending: null },
    );
    controller.position({ offset: 10, quote: 'q' });
  };
  const before = new MemoryStorage();
  rig(before);
  assert.notEqual(before.getItem(positionPendingKey(BOOK)), null, 'while the book is there a pending save is kept');
  markBookGone(BOOK);
  const after = new MemoryStorage();
  rig(after);
  assert.equal(after.getItem(positionPendingKey(BOOK)), null, 'once it is gone nothing is kept');
});

test('the bookmark controller stores no pending change for a book the tab knows is gone', async () => {
  const storage = new MemoryStorage();
  const api: BookmarkApi = {
    async listBookmarks() {
      return { bookmarks: [], nextCursor: null };
    },
    async createBookmark(): Promise<Bookmark> {
      throw new ApiFailure('runtime_stopped', 0, null);
    },
    async updateBookmark() {
      throw new ApiFailure('runtime_stopped', 0, null);
    },
    async deleteBookmark() {
      throw new ApiFailure('runtime_stopped', 0, null);
    },
  };
  const controller = createBookmarkController({ bookId: BOOK, tabId: 'tab-aaaaaaaa', api, storage, newOperationId: () => 'op-00000001', announce: () => undefined });
  await controller.load();
  const place: ReadingLocator = { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 5 } };
  controller.add(place, 'Kept');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.notEqual(storage.getItem(bookmarksPendingKey(BOOK)), null, 'a change that got no answer is kept while the book is there');
  markBookGone(BOOK);
  controller.add(place, 'Not kept');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(storage.getItem(bookmarksPendingKey(BOOK)), null, 'nothing is kept once the book is gone');
});

test('Delete book says what went wrong in the dialog: Retry only when asking again can help', () => {
  const said = (failure: ApiFailure) => deleteFailure(failure);
  assert.equal(said(new ApiFailure('runtime_stopped', 0, null)).retry, true);
  assert.match(said(new ApiFailure('runtime_stopped', 0, null)).message, /isn't running/);
  assert.equal(said(new ApiFailure('session_expired', 401, 'session_expired')).retry, false);
  assert.equal(said(new ApiFailure('http', 500, null)).retry, true);
  const busy = said(new ApiFailure('http', 409, 'book_busy'));
  assert.equal(busy.retry, false);
  assert.match(busy.message, /import/);
  assert.equal(said(new ApiFailure('http', 422, 'invalid_request')).retry, false);
  assert.match(said(new ApiFailure('http', 422, 'invalid_request')).message, /not deleted \(error 422\)/);
});

test('the status message names the book, and the library takes it once', () => {
  assert.equal(deletedStatus('The Quiet Tide'), 'Deleted "The Quiet Tide".');
  assert.equal(peekDeleted(), null);
  rememberDeleted('The Quiet Tide');
  assert.equal(peekDeleted(), 'The Quiet Tide');
  clearDeleted();
  assert.equal(peekDeleted(), null);
});

test('reportNotFound reaches every listener once and stops reaching a listener that stopped', () => {
  const heard: string[] = [];
  const stop = onApiNotFound((path) => heard.push(path));
  reportNotFound('/a');
  stop();
  reportNotFound('/b');
  assert.deepEqual(heard, ['/a']);
});

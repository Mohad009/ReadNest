// Deleting a book (DES-0004: Behaviour 7 to 9; Data, the deletion lifecycle; invariants I21, I22 and I24; Interfaces, DELETE
// /api/books/:id, GET /api/deletions, POST /api/deletions/:book_id/retry). The service and the routes over real imports in a real
// data folder; a removal that fails is a `removeFolder` that throws, as a file another program holds open makes it on Windows
// (the black-box version is tests/acceptance/ac-004-4.test.mjs).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDeleting, DeletionEntry, DeletionRetried } from '../src/lib/contracts.ts';
import { createDeletionService } from '../src/lib/local/deletions.ts';
import { startRuntime } from '../src/lib/local/runtime.ts';
import { reconcile } from '../src/lib/local/jobs.ts';
import { bookDir, removeTree } from '../src/lib/local/storage.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import * as deletionsRoute from '../app/api/deletions/route.ts';
import * as retryRoute from '../app/api/deletions/[book_id]/retry/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, until, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-deletions-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}): Harness => makeHarness(scratch, `d${(sequence += 1)}`, { install: true, ...options });

let operation = 0;
const opId = (kind = 'del'): string => `${kind}-op-${String((operation += 1)).padStart(8, '0')}`;
const body = (over: Record<string, unknown> = {}) => ({ operation_id: opId(), ...over });

const NOT_FOUND = { kind: 'refused', status: 404, code: 'not_found' };

async function readyBook(h: Harness, filename = 'the-quiet-tide.txt'): Promise<string> {
  const accepted = await importBytes(h, filename, fixture(filename));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return accepted.book_id;
}

const rows = (h: Harness, table: string, book: string): number => count(h.db, table, `book_id = '${book}'`);
const record = (h: Harness, book: string) => {
  const row = h.db.prepare('SELECT state, error_code, attempts FROM deletion_records WHERE book_id = ?').get(book) as { state: string; error_code: string | null; attempts: number } | undefined;
  // A row comes out of SQLite without a prototype; the tests compare plain objects.
  return row && { state: row.state, error_code: row.error_code, attempts: row.attempts };
};

/** Reading state, a live and a deleted bookmark and highlight, a favourite mark and a collection: everything the cascade must take. */
function seedRecords(h: Harness, book: string): { collection: string } {
  const at = '2026-01-01T00:00:00.000Z';
  h.db.prepare("INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES (?, '{}', 1, ?)").run(book, at);
  const bookmark = h.db.prepare("INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, '{}', 'x', 1, 1, ?, ?, 'tab-aaaaaaaa', ?)");
  bookmark.run(`${book}-b1`, book, at, at, null);
  bookmark.run(`${book}-b2`, book, at, at, at);
  const highlight = h.db.prepare("INSERT INTO annotations (id, book_id, kind, \"range\", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, 'highlight', '{}', 'yellow', '', 1, 1, ?, ?, 'tab-aaaaaaaa', ?)");
  highlight.run(`${book}-h1`, book, at, at, null);
  highlight.run(`${book}-h2`, book, at, at, at);
  const made = h.collections.create({ operation_id: opId('col'), name: 'Shelf' });
  assert.equal(made.kind, 'saved');
  const collection = (made as { data: { id: string } }).data.id;
  assert.equal(h.collections.setMember(collection, book, true, { operation_id: opId('mem') }).kind, 'saved');
  return { collection };
}

const request = (method: string, url: string, payload?: unknown): Request =>
  new Request(url, { method, headers: { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });

// ---------------------------------------------------------------------------------------------------------------
// DELETE: the transaction that hides the book
// ---------------------------------------------------------------------------------------------------------------

test('delete: the book is hidden and its deletion record written in one commit, and every read of it answers as if it were never there (I21)', async () => {
  const h = harness();
  const doomed = await readyBook(h);
  const kept = await readyBook(h, 'the-long-walk.txt');
  const answer = h.deletions.request(doomed, body());
  assert.deepEqual(answer, { kind: 'saved', data: { id: doomed, state: 'deleting' } });
  // Straight after the answer, before the cleanup has run: hidden, with its record.
  assert.equal(bookRow(h.db, doomed)?.state, 'deleting');
  assert.equal(count(h.db, 'deletion_records', `book_id = '${doomed}'`), 1);
  assert.equal(h.library.getBook(doomed), null, 'GET /api/books/:id');
  assert.deepEqual(
    h.library.listReady(30).books.map((book) => book.id),
    [kept],
    'the list holds only the book that was not deleted (I22)',
  );
  assert.deepEqual(await h.reader.openText(doomed), { kind: 'refused', status: 404, code: 'not_found' }, 'the text');
  assert.equal(h.progress.get(doomed), null, 'the position');
  assert.deepEqual(h.bookmarks.list(doomed, 10), NOT_FOUND, 'the bookmarks');
  assert.deepEqual(h.annotations.list(doomed, 10), NOT_FOUND, 'the highlights');
  assert.deepEqual(h.bookEdits.update(doomed, { operation_id: opId('ed'), expected_revision: 0, favorite: true }), NOT_FOUND, 'an edit');
  assert.deepEqual(h.deletions.request(doomed, body()), NOT_FOUND, 'a new delete of a book being deleted');
  assert.equal(h.library.hasCover(doomed), false);
  await h.deletions.idle();
  await h.close();
});

test('delete: a replay gets the same answer before and after the cleanup, a new delete of the book is 404, and one ID cannot name two requests', async () => {
  const h = harness();
  const book = await readyBook(h);
  const other = await readyBook(h, 'the-long-walk.txt');
  const first = body();
  const saved = h.deletions.request(book, first);
  assert.equal(saved.kind, 'saved');
  assert.deepEqual(h.deletions.request(book, first), { kind: 'replayed', data: { id: book, state: 'deleting' } }, 'while the cleanup is pending');
  await h.deletions.idle();
  assert.equal(bookRow(h.db, book), undefined, 'the cleanup has finished');
  assert.deepEqual(h.deletions.request(book, first), { kind: 'replayed', data: { id: book, state: 'deleting' } }, 'after the book is gone');
  assert.deepEqual(h.deletions.request(book, body()), NOT_FOUND, 'a new operation ID for a book that is gone');
  assert.deepEqual(h.deletions.request(other, first), { kind: 'refused', status: 409, code: 'operation_id_reused' }, 'the same ID for another book');
  assert.equal(bookRow(h.db, other)?.state, 'ready', 'the refused request changed nothing');
  await h.close();
});

test('delete: a book whose import is not finished is 409 book_busy, a book that is not ready or not there is 404, and nothing is written', async () => {
  const h = harness();
  const book = await readyBook(h);
  for (const state of ['importing', 'validating', 'processing']) {
    h.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, book);
    assert.deepEqual(h.deletions.request(book, body()), { kind: 'refused', status: 409, code: 'book_busy' }, state);
  }
  for (const state of ['failed', 'canceled', 'deleting']) {
    h.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, book);
    assert.deepEqual(h.deletions.request(book, body()), NOT_FOUND, state);
  }
  assert.deepEqual(h.deletions.request('00000000-0000-4000-8000-0000000000aa', body()), NOT_FOUND, 'no such book');
  assert.equal(count(h.db, 'deletion_records'), 0, 'a refused delete leaves no record');
  assert.equal(count(h.db, 'operations', "scope LIKE 'book-delete:%'"), 0, 'and no stored answer');
  assert.deepEqual(h.deletions.list(), []);
  await h.close();
});

test('delete: the body is {operation_id} and nothing else', async () => {
  const h = harness();
  const book = await readyBook(h);
  const invalid = { kind: 'refused', status: 400, code: 'invalid_request' };
  for (const bad of [null, 'x', [], {}, { operation_id: 7 }, { operation_id: 'short' }, { operation_id: opId(), expected_revision: 0 }, { operation_id: opId(), extra: true }]) {
    assert.deepEqual(h.deletions.request(book, bad), invalid, JSON.stringify(bad));
  }
  assert.equal(bookRow(h.db, book)?.state, 'ready');
  assert.equal(count(h.db, 'deletion_records'), 0);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The cleanup: files first, rows last
// ---------------------------------------------------------------------------------------------------------------

test('cleanup: the folder goes, then the book row with everything that cascades from it, tombstones included; collections and other books stay', async () => {
  const h = harness();
  const doomed = await readyBook(h);
  const kept = await readyBook(h, 'the-long-walk.txt');
  const { collection } = seedRecords(h, doomed);
  assert.equal(h.collections.setMember(collection, kept, true, { operation_id: opId('mem') }).kind, 'saved');
  assert.equal(rows(h, 'jobs', doomed), 1, 'setup: the import job');
  assert.ok(existsSync(bookDir(h.root, doomed)));

  assert.equal(h.deletions.request(doomed, body()).kind, 'saved');
  assert.deepEqual(h.deletions.list().map((entry) => [entry.book_id, entry.state, entry.error_code, entry.attempts]), [[doomed, 'pending', null, 0]]);
  await h.deletions.idle();

  assert.ok(!existsSync(bookDir(h.root, doomed)), 'the folder is gone');
  for (const table of ['reading_state', 'bookmarks', 'annotations', 'book_resources', 'collection_books', 'jobs', 'deletion_records']) assert.equal(rows(h, table, doomed), 0, table);
  assert.equal(count(h.db, 'books', `id = '${doomed}'`), 0);
  assert.deepEqual(h.deletions.list(), []);
  assert.deepEqual(h.collections.list().map((c) => [c.name, c.book_count]), [['Shelf', 1]], 'the collection remains with the book that stays');
  assert.ok(existsSync(bookDir(h.root, kept)), 'the other book keeps its folder');
  assert.equal(bookRow(h.db, kept)?.state, 'ready');
  await h.close();
});

test('cleanup: the rows are removed only after the files, so an interruption leaves a deleting book with its record', async () => {
  const seen: { stateWhenRemoving: string | undefined; recordWhenRemoving: boolean }[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h: Harness = harness({
    removeFolder: async (folder: string) => {
      const id = path.basename(folder);
      seen.push({ stateWhenRemoving: bookRow(h.db, id)?.state, recordWhenRemoving: record(h, id) !== undefined });
      await gate;
      await removeTree(folder);
    },
  });
  const book = await readyBook(h);
  h.deletions.request(book, body());
  await until(() => seen.length === 1, 'the cleanup to start removing');
  assert.deepEqual(seen, [{ stateWhenRemoving: 'deleting', recordWhenRemoving: true }], 'the book is hidden and recorded while its files are removed');
  assert.equal(count(h.db, 'books', `id = '${book}'`), 1, 'the row is still there while the files go');
  release();
  await h.deletions.idle();
  assert.equal(count(h.db, 'books', `id = '${book}'`), 0);
  await h.close();
});

test('cleanup: a folder that cannot be removed makes the deletion failed with cleanup_failed, the book stays hidden, and Retry and replays behave', async () => {
  let holding = true;
  const h = harness({
    removeFolder: async (folder: string) => {
      if (holding) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await removeTree(folder);
    },
  });
  const book = await readyBook(h);
  const title = h.library.getBook(book)?.title;
  assert.equal(h.deletions.request(book, body()).kind, 'saved');
  await h.deletions.idle();

  assert.deepEqual(h.deletions.list(), [{ book_id: book, title, state: 'failed', error_code: 'cleanup_failed', attempts: 1 }]);
  assert.equal(bookRow(h.db, book)?.state, 'deleting', 'hidden, not restored');
  assert.ok(existsSync(bookDir(h.root, book)));
  assert.equal(h.library.getBook(book), null);
  assert.equal(h.library.listReady(30).books.length, 0);
  assert.ok(h.logs.some((line) => line.includes('EBUSY') && !line.includes(book)), 'one line, with the code and no ID or path');

  // Retry while it is still held: pending, tried, failed again with one more attempt.
  const retryBody = body();
  assert.deepEqual(h.deletions.retry(book, retryBody), { kind: 'saved', data: { book_id: book, state: 'pending' } });
  assert.deepEqual(h.deletions.retry(book, retryBody), { kind: 'replayed', data: { book_id: book, state: 'pending' } }, 'a replay is answered the same, and does not try again');
  await h.deletions.idle();
  assert.deepEqual(record(h, book), { state: 'failed', error_code: 'cleanup_failed', attempts: 2 });

  // Let go, and retry: the cleanup completes.
  holding = false;
  assert.equal(h.deletions.retry(book, body()).kind, 'saved');
  await h.deletions.idle();
  assert.deepEqual(h.deletions.list(), []);
  assert.equal(bookRow(h.db, book), undefined);
  assert.ok(!existsSync(bookDir(h.root, book)));
  assert.deepEqual(h.deletions.retry(book, retryBody), { kind: 'replayed', data: { book_id: book, state: 'pending' } }, 'a replay after the deletion is complete');
  await h.close();
});

test('retry: 404 for a book with no deletion, 409 not_retryable for one that is not failed, 400 for a bad body', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = harness({ removeFolder: async (folder: string) => { await gate; await removeTree(folder); } });
  const book = await readyBook(h);
  const live = await readyBook(h, 'the-long-walk.txt');
  h.deletions.request(book, body());
  assert.deepEqual(h.deletions.retry(book, body()), { kind: 'refused', status: 409, code: 'not_retryable' }, 'a pending one');
  assert.deepEqual(h.deletions.retry(live, body()), NOT_FOUND, 'a book that is not being deleted');
  assert.deepEqual(h.deletions.retry('00000000-0000-4000-8000-0000000000aa', body()), NOT_FOUND);
  assert.deepEqual(h.deletions.retry(book, { operation_id: 'x' }), { kind: 'refused', status: 400, code: 'invalid_request' });
  assert.deepEqual(h.deletions.retry(book, { operation_id: opId(), more: 1 }), { kind: 'refused', status: 400, code: 'invalid_request' });
  assert.equal(record(h, book)?.state, 'pending');
  release();
  await h.deletions.idle();
  await h.close();
});

test('cleanup: deletions are cleaned one after another, in the order they were asked for, and the list shows each with the title the book had', async () => {
  const order: string[] = [];
  const h = harness({ removeFolder: async (folder: string) => { order.push(path.basename(folder)); await removeTree(folder); } });
  const first = await readyBook(h);
  const second = await readyBook(h, 'the-long-walk.txt');
  assert.equal(h.bookEdits.update(second, { operation_id: opId('ed'), expected_revision: 0, title: 'My edited title' }).kind, 'saved');
  const firstTitle = h.library.getBook(first)?.title;
  h.deletions.request(first, body());
  h.deletions.request(second, body());
  assert.deepEqual(h.deletions.list().map((entry) => entry.title), [firstTitle, 'My edited title']);
  await h.deletions.idle();
  assert.deepEqual(order, [first, second]);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Start-up resumption (I24)
// ---------------------------------------------------------------------------------------------------------------

/** What a stop straight after the DELETE leaves: the book `deleting`, its record `pending`, its folder whole. */
function interrupted(h: Harness, book: string, state: 'pending' | 'failed' = 'pending', requestedAt = '2026-01-01T00:00:00.000Z'): void {
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(book);
  h.db.prepare('INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, error_code, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(book, PROFILE, requestedAt, state, state === 'failed' ? 3 : 0, state === 'failed' ? 'cleanup_failed' : null, requestedAt);
}

test('resume: a deletion a stop interrupted is finished before start-up reports ready, whether its record is pending or failed', async () => {
  const h = harness();
  const pending = await readyBook(h);
  const failed = await readyBook(h, 'the-long-walk.txt');
  seedRecords(h, pending);
  interrupted(h, pending);
  interrupted(h, failed, 'failed', '2026-01-02T00:00:00.000Z');
  assert.deepEqual(h.deletions.list().map((entry) => [entry.state, entry.attempts]), [['pending', 0], ['failed', 3]]);
  assert.equal(h.library.listReady(30).books.length, 0, 'hidden throughout');

  assert.equal(await h.deletions.resume(), 2, 'two deletions tried again');
  assert.deepEqual(h.deletions.list(), []);
  for (const book of [pending, failed]) {
    assert.equal(count(h.db, 'books', `id = '${book}'`), 0, 'the rows are gone');
    assert.ok(!existsSync(bookDir(h.root, book)), 'the folder is gone');
  }
  assert.equal(rows(h, 'bookmarks', pending), 0);
  assert.equal(await h.deletions.resume(), 0, 'nothing is left to resume');
  await h.close();
});

test('resume: a deletion that fails again at the start stays failed with one more attempt, hidden', async () => {
  const h = harness({ removeFolder: async () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); } });
  const book = await readyBook(h);
  interrupted(h, book, 'failed');
  assert.equal(await h.deletions.resume(), 1);
  assert.deepEqual(record(h, book), { state: 'failed', error_code: 'cleanup_failed', attempts: 4 });
  assert.equal(bookRow(h.db, book)?.state, 'deleting');
  assert.ok(existsSync(bookDir(h.root, book)));
  await h.close();
});

test('resume: a deleting book without a record gets one (I24), and a record whose book is not deleting removes no folder', async () => {
  const h = harness();
  const lost = await readyBook(h);
  const live = await readyBook(h, 'the-long-walk.txt');
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(lost);
  // A stale record of a book that is ready: dropped, and the book's folder is not touched.
  h.db.prepare("INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, updated_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'pending', 0, '2026-01-01T00:00:00.000Z')").run(live, PROFILE);
  assert.equal(await h.deletions.resume(), 2);
  assert.equal(count(h.db, 'books', `id = '${lost}'`), 0);
  assert.ok(!existsSync(bookDir(h.root, lost)));
  assert.equal(bookRow(h.db, live)?.state, 'ready', 'the live book stays');
  assert.ok(existsSync(bookDir(h.root, live)), 'and keeps its folder');
  assert.equal(count(h.db, 'deletion_records'), 0);
  await h.close();
});

test('resume: a record with no book row removes only its own folder and then the record', async () => {
  const h = harness();
  const ghost = '00000000-0000-4000-8000-0000000000bb';
  const other = await readyBook(h);
  mkdirSync(bookDir(h.root, ghost), { recursive: true });
  writeFileSync(path.join(bookDir(h.root, ghost), 'original'), 'abc');
  h.db.prepare("INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, updated_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'pending', 0, '2026-01-01T00:00:00.000Z')").run(ghost, PROFILE);
  assert.equal(await h.deletions.resume(), 1);
  assert.ok(!existsSync(bookDir(h.root, ghost)));
  assert.equal(count(h.db, 'deletion_records'), 0);
  assert.ok(existsSync(bookDir(h.root, other)));
  await h.close();
});

test('reconcile leaves the folder of a deleting book to the cleanup, which removes it and reports a failure (I24)', async () => {
  const h = harness();
  const book = await readyBook(h);
  interrupted(h, book);
  assert.ok(existsSync(bookDir(h.root, book)));
  await reconcile({ db: h.db, dataRoot: h.root });
  assert.ok(existsSync(bookDir(h.root, book)), 'reconcile did not remove it');
  await h.deletions.resume();
  assert.ok(!existsSync(bookDir(h.root, book)));
  await h.close();
});

test('stop: a cleanup in progress finishes its book first, and none starts afterwards; the rest resume at the next start', async () => {
  const removed: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = harness({ removeFolder: async (folder: string) => { removed.push(path.basename(folder)); await gate; await removeTree(folder); } });
  const first = await readyBook(h);
  const second = await readyBook(h, 'the-long-walk.txt');
  h.deletions.request(first, body());
  h.deletions.request(second, body());
  await until(() => removed.length === 1, 'the first cleanup to start');
  const stopped = h.deletions.stop();
  release();
  await stopped;
  assert.deepEqual(removed, [first], 'the second was not started');
  assert.equal(count(h.db, 'books', `id = '${first}'`), 0, 'the first finished, rows included');
  assert.equal(record(h, second)?.state, 'pending', 'the second is still recorded for the next start');
  assert.equal(bookRow(h.db, second)?.state, 'deleting');
  // A new service on the same database, as the next start makes it.
  const next = createDeletionService({ db: h.db, dataRoot: h.root, profileId: PROFILE, grants: h.grants });
  assert.equal(await next.resume(), 1);
  assert.equal(count(h.db, 'books', `id = '${second}'`), 0);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------------------------------------------

test('DELETE /api/books/:id: 202 {id, state}, the same for a replay, 409 book_busy, 404, and 400 for a bad ID or body', async () => {
  const h = harness();
  const book = await readyBook(h);
  const url = `${ORIGIN}/api/books/${book}`;
  const first = body();
  const accepted = await bookRoute.DELETE(request('DELETE', url, first), idParams(book));
  assert.equal(accepted.status, 202);
  assert.deepEqual((await json<ApiSuccess<BookDeleting>>(accepted)).data, { id: book, state: 'deleting' });
  const replay = await bookRoute.DELETE(request('DELETE', url, first), idParams(book));
  assert.equal(replay.status, 202);
  assert.deepEqual((await json<ApiSuccess<BookDeleting>>(replay)).data, { id: book, state: 'deleting' });
  await h.deletions.idle();

  const gone = await bookRoute.DELETE(request('DELETE', url, body()), idParams(book));
  assert.equal(gone.status, 404);
  assert.equal((await json<ApiError>(gone)).error.code, 'not_found');
  assert.equal((await bookRoute.GET(get(url), idParams(book))).status, 404, 'GET answers 404 too');

  const importing = await readyBook(h, 'the-long-walk.txt');
  h.db.prepare("UPDATE books SET state = 'processing' WHERE id = ?").run(importing);
  const busy = await bookRoute.DELETE(request('DELETE', `${ORIGIN}/api/books/${importing}`, body()), idParams(importing));
  assert.equal(busy.status, 409);
  assert.equal((await json<ApiError>(busy)).error.code, 'book_busy');

  const hostile = await bookRoute.DELETE(request('DELETE', url, body()), idParams('../../etc'));
  assert.equal(hostile.status, 400);
  const noBody = await bookRoute.DELETE(new Request(url, { method: 'DELETE' }), idParams(importing));
  assert.equal(noBody.status, 400, 'a body is required');
  const wrongType = await bookRoute.DELETE(new Request(url, { method: 'DELETE', headers: { 'Content-Type': 'text/plain' }, body: '{}' }), idParams(importing));
  assert.equal(wrongType.status, 400);
  await h.close();
});

test('GET /api/deletions and POST /api/deletions/:book_id/retry', async () => {
  let holding = true;
  const h = harness({ removeFolder: async (folder: string) => { if (holding) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); await removeTree(folder); } });
  const book = await readyBook(h);
  const empty = await deletionsRoute.GET();
  assert.deepEqual((await json<ApiSuccess<DeletionEntry[]>>(empty)).data, []);
  h.deletions.request(book, body());
  await h.deletions.idle();
  const listed = await json<ApiSuccess<DeletionEntry[]>>(await deletionsRoute.GET());
  assert.deepEqual(listed.data.map((entry) => [entry.book_id, entry.state, entry.error_code, entry.attempts]), [[book, 'failed', 'cleanup_failed', 1]]);
  assert.ok(typeof listed.data[0]?.title === 'string' && listed.data[0].title.length > 0);

  const retryUrl = `${ORIGIN}/api/deletions/${book}/retry`;
  const params = { params: Promise.resolve({ book_id: book }) };
  holding = false;
  const retried = await retryRoute.POST(request('POST', retryUrl, body()), params);
  assert.equal(retried.status, 202);
  assert.deepEqual((await json<ApiSuccess<DeletionRetried>>(retried)).data, { book_id: book, state: 'pending' });
  await h.deletions.idle();
  assert.deepEqual((await json<ApiSuccess<DeletionEntry[]>>(await deletionsRoute.GET())).data, []);

  const again = await retryRoute.POST(request('POST', retryUrl, body()), params);
  assert.equal(again.status, 404, 'nothing left to retry');
  const hostile = await retryRoute.POST(request('POST', retryUrl, body()), { params: Promise.resolve({ book_id: 'x/../y' }) });
  assert.equal(hostile.status, 400);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const refused = deletionsRoute[method]();
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.get('allow'), 'GET');
  }
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) {
    const refused = retryRoute[method]();
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.get('allow'), 'POST');
  }
  await h.close();
});

test('importing the deleted book\'s file again makes a new book, even while the old one is being cleaned up (I3)', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const h = harness({ removeFolder: async (folder: string) => { await gate; await removeTree(folder); } });
  const old = await readyBook(h);
  seedRecords(h, old);
  h.deletions.request(old, body());
  const again = await importBytes(h, 'the-quiet-tide.txt', fixture('the-quiet-tide.txt'));
  await h.runner.idle();
  assert.notEqual(again.book_id, old);
  assert.equal(bookRow(h.db, again.book_id)?.state, 'ready');
  assert.equal(rows(h, 'bookmarks', again.book_id), 0, 'no bookmarks inherited');
  assert.equal(rows(h, 'reading_state', again.book_id), 0, 'no position inherited');
  release();
  await h.deletions.idle();
  assert.ok(existsSync(bookDir(h.root, again.book_id)), 'the cleanup of the old book did not touch the new one');
  assert.equal(bookRow(h.db, again.book_id)?.state, 'ready');
  await h.close();
});

test('the runtime finishes every interrupted deletion before it reports ready, and a failed one is tried again at the start (I24)', async () => {
  const dir = mkdtempSync(path.join(scratch, 'runtime-'));
  const env = { READNEST_PORT: '0', READNEST_DATA_DIR: dir };
  const createApp = async () => ({ handle: (_req: unknown, res: { end(): void }) => res.end() });
  const first = await startRuntime({ env, createApp: createApp as never });
  const profile = (first.db.prepare('SELECT id FROM profiles').get() as { id: string }).id;
  const ids = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2'];
  for (const [index, id] of ids.entries()) {
    first.db
      .prepare(
        `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
         VALUES (?, ?, 'txt', ?, 3, 'a.txt', 'A', 'deleting', '2026-01-01T00:00:00.000Z')`,
      )
      .run(id, profile, id.replaceAll('-', '').padEnd(64, '0'));
    first.db
      .prepare('INSERT INTO deletion_records (book_id, profile_id, requested_at, state, attempts, error_code, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, profile, '2026-01-01T00:00:00.000Z', index === 0 ? 'pending' : 'failed', index, index === 0 ? null : 'cleanup_failed', '2026-01-01T00:00:00.000Z');
    mkdirSync(path.join(dir, 'books', id, 'prepared'), { recursive: true });
    writeFileSync(path.join(dir, 'books', id, 'original'), 'abc');
  }
  await first.stop();

  const second = await startRuntime({ env, createApp: createApp as never });
  try {
    // Already done when startRuntime has returned: nothing is left to wait for.
    assert.deepEqual(second.services.deletions.list(), []);
    for (const id of ids) {
      assert.equal(count(second.db, 'books', `id = '${id}'`), 0, 'the rows are gone');
      assert.ok(!existsSync(path.join(dir, 'books', id)), 'the folder is gone');
    }
  } finally {
    await second.stop();
  }
});

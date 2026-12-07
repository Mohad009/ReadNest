// The progress service and routes (DES-0001, "Interfaces" PUT/GET /api/books/:id/progress; "Data ownership" reading_state and
// operations; invariants I4 and I5). The service decides; the routes only parse and answer. A real import makes the book, so
// the text length and content hash are the ones the worker produced.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, ProgressRecord, ProgressSaved, RevisionConflict, TxtLocatorV1 } from '../src/lib/contracts.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { createProgressService, OPERATIONS_RETAINED } from '../src/lib/local/progress.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import * as progressRoute from '../app/api/books/[id]/progress/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-progress-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}): Harness => makeHarness(scratch, `p${(sequence += 1)}`, { install: true, ...options });

type ReadyBook = { id: string; hash: string; length: number };

/** A ready book from a real import, so its content hash and text length are the worker's. */
async function readyBook(h: Harness, filename = 'the-quiet-tide.txt'): Promise<ReadyBook> {
  const accepted = await importBytes(h, filename, fixture(filename));
  await h.runner.idle();
  const row = bookRow(h.db, accepted.book_id);
  assert.equal(row?.state, 'ready');
  const hash = (h.db.prepare('SELECT content_hash FROM books WHERE id = ?').get(accepted.book_id) as { content_hash: string }).content_hash;
  return { id: accepted.book_id, hash, length: row?.text_length ?? 0 };
}

const locator = (book: ReadyBook, offset: number, over: Partial<TxtLocatorV1> | Record<string, unknown> = {}): TxtLocatorV1 =>
  ({ format: 'txt', schema_version: 1, content_version: book.hash, position: { text_offset: offset }, ...over }) as TxtLocatorV1;

const body = (operationId: string, expectedRevision: number, readingLocator: unknown) => ({
  operation_id: operationId,
  expected_revision: expectedRevision,
  reading_locator: readingLocator,
});

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('progress: a book with nothing saved reads revision 0 and no locator', async () => {
  const h = harness();
  const book = await readyBook(h);
  assert.deepEqual(h.progress.get(book.id), { revision: 0, locator: null });
  await h.close();
});

test('progress: a book that does not exist, or is not ready, has no progress to read or save', async () => {
  const h = harness();
  const book = await readyBook(h);
  const missing = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
  assert.equal(h.progress.get(missing), null);
  assert.deepEqual(h.progress.save(missing, body('missing-op-01', 0, locator(book, 1))), { kind: 'refused', status: 404, code: 'not_found' });
  h.db.prepare("UPDATE books SET state = 'failed', error_code = 'processing_failed' WHERE id = ?").run(book.id);
  assert.equal(h.progress.get(book.id), null);
  assert.deepEqual(h.progress.save(book.id, body('failed-op-01', 0, locator(book, 1))), { kind: 'refused', status: 404, code: 'not_found' });
  assert.equal(count(h.db, 'reading_state'), 0);
  await h.close();
});

test('progress: the first save at expected_revision 0 is revision 1, and each save on the current revision adds one', async () => {
  const h = harness();
  const book = await readyBook(h);
  const first = h.progress.save(book.id, body('first-save-01', 0, locator(book, 40)));
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  assert.equal(first.data.revision, 1);
  assert.match(first.data.saved_at, ISO_TIME);
  assert.deepEqual(h.progress.get(book.id), { revision: 1, locator: locator(book, 40), saved_at: first.data.saved_at });

  const second = h.progress.save(book.id, body('second-save-1', 1, locator(book, 120)));
  assert.equal(second.kind, 'saved');
  if (second.kind !== 'saved') return;
  assert.equal(second.data.revision, 2);
  assert.deepEqual(h.progress.get(book.id), { revision: 2, locator: locator(book, 120), saved_at: second.data.saved_at });
  assert.equal(count(h.db, 'reading_state'), 1, 'one row per book');
  await h.close();
});

test('progress: a save is committed before it is acknowledged, so a new connection to the file reads it (I4)', async () => {
  const h = harness();
  const book = await readyBook(h);
  const saved = h.progress.save(book.id, body('durable-op-1', 0, locator(book, 77, { quote: 'the tide' })));
  assert.equal(saved.kind, 'saved');
  // A second connection sees only committed data.
  const other = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const reopened = createProgressService({ db: other, profileId: PROFILE, prepared: h.prepared });
    const record = reopened.get(book.id);
    assert.equal(record?.revision, 1);
    assert.deepEqual(record?.locator, locator(book, 77, { quote: 'the tide' }));
  } finally {
    other.close();
  }
  await h.close();
});

test('progress: the library reports the saved offset and the book text length, and the other books are untouched', async () => {
  const h = harness();
  const book = await readyBook(h);
  assert.equal(h.library.getBook(book.id)?.progress, null);
  h.progress.save(book.id, body('library-op-01', 0, locator(book, 40)));
  assert.deepEqual(h.library.getBook(book.id)?.progress, { text_offset: 40, text_length: book.length });
  assert.deepEqual(h.library.listReady(30).books[0]?.progress, { text_offset: 40, text_length: book.length });
  await h.close();
});

test('progress: saving does not change the book (reading status, last opened)', async () => {
  const h = harness();
  const book = await readyBook(h);
  const before = bookRow(h.db, book.id);
  h.progress.save(book.id, body('untouched-op1', 0, locator(book, 5)));
  assert.deepEqual(bookRow(h.db, book.id), before);
  await h.close();
});

test('progress: reading_state goes with its book', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('cascade-op-01', 0, locator(book, 5)));
  assert.equal(count(h.db, 'reading_state'), 1);
  h.db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  assert.equal(count(h.db, 'reading_state'), 0);
  await h.close();
});

test('progress: a malformed request is invalid_request (400) and saves nothing', async () => {
  const h = harness();
  const book = await readyBook(h);
  const good = locator(book, 1);
  const cases: [string, unknown][] = [
    ['not an object', 'text'],
    ['an array', []],
    ['no operation_id', { expected_revision: 0, reading_locator: good }],
    ['a short operation_id', body('short', 0, good)],
    ['a long operation_id', body('x'.repeat(65), 0, good)],
    ['an operation_id with a space', body('has a space', 0, good)],
    ['an operation_id that is not text', body(12345678 as unknown as string, 0, good)],
    ['no expected_revision', { operation_id: 'no-expected-1', reading_locator: good }],
    ['a negative expected_revision', body('negative-rev-1', -1, good)],
    ['a fractional expected_revision', body('fraction-rev-1', 0.5, good)],
    ['an expected_revision that is text', body('text-rev-0001', '0' as unknown as number, good)],
    ['an unsafe expected_revision', body('huge-rev-0001', Number.MAX_SAFE_INTEGER + 1, good)],
    ['no reading_locator', { operation_id: 'no-locator-01', expected_revision: 0 }],
  ];
  for (const [why, request] of cases) {
    assert.deepEqual(h.progress.save(book.id, request), { kind: 'refused', status: 400, code: 'invalid_request' }, why);
  }
  assert.equal(count(h.db, 'reading_state'), 0);
  assert.equal(count(h.db, 'operations'), 0);
  await h.close();
});

test('progress: a locator that does not belong to the book is invalid_locator (422) and nothing changes (I5)', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('valid-first-1', 0, locator(book, 10)));
  const stored = h.progress.get(book.id);
  const cases: [string, unknown][] = [
    ['another format', locator(book, 1, { format: 'pdf' })],
    ['another schema version', locator(book, 1, { schema_version: 2 })],
    ['other content', locator(book, 1, { content_version: 'f'.repeat(64) })],
    ['no content_version', locator(book, 1, { content_version: undefined })],
    ['a negative offset', locator(book, -1)],
    ['an offset past the end', locator(book, book.length + 1)],
    ['a fractional offset', locator(book, 1.5)],
    ['an offset that is text', locator(book, '3' as unknown as number)],
    ['no position', locator(book, 1, { position: undefined })],
    ['a quote that is not text', locator(book, 1, { quote: 5 })],
    ['a quote over 200 characters', locator(book, 1, { quote: 'q'.repeat(201) })],
    ['a field the locator does not have', locator(book, 1, { extra: true })],
    ['a locator that is not an object', 'start'],
    ['a null locator', null],
  ];
  for (const [index, [why, readingLocator]] of cases.entries()) {
    assert.deepEqual(h.progress.save(book.id, body(`bad-locator-${index}`, 1, readingLocator)), { kind: 'refused', status: 422, code: 'invalid_locator' }, why);
  }
  assert.deepEqual(h.progress.get(book.id), stored);
  assert.equal(count(h.db, 'operations'), 1, 'a refused save leaves no operation behind');

  // The ends of the range and a 200-character quote are valid.
  assert.equal(h.progress.save(book.id, body('valid-start-01', 1, locator(book, 0))).kind, 'saved');
  assert.equal(h.progress.save(book.id, body('valid-end-0001', 2, locator(book, book.length, { quote: 'q'.repeat(200) }))).kind, 'saved');
  await h.close();
});

test('progress: the same operation_id with the same body returns the stored answer and changes nothing', async () => {
  const h = harness();
  const book = await readyBook(h);
  const request = body('replay-op-001', 0, locator(book, 40));
  const first = h.progress.save(book.id, request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  const later = h.progress.save(book.id, body('replay-op-002', 1, locator(book, 90)));
  assert.equal(later.kind, 'saved');

  // Even though the revision it was built on is stale now, the replay is the stored answer, and the later position stays.
  const replay = h.progress.save(book.id, request);
  assert.deepEqual(replay, { kind: 'replayed', data: first.data });
  assert.equal(h.progress.get(book.id)?.revision, 2);
  assert.deepEqual(h.progress.get(book.id)?.locator, locator(book, 90));
  assert.equal(count(h.db, 'operations'), 2);
  // The same body with its keys in another order is the same body.
  const reordered = { reading_locator: { position: { text_offset: 40 }, content_version: book.hash, schema_version: 1, format: 'txt' }, expected_revision: 0, operation_id: 'replay-op-001' };
  assert.deepEqual(h.progress.save(book.id, reordered), { kind: 'replayed', data: first.data });
  await h.close();
});

test('progress: an operation_id reused with another body is operation_id_reused (409) and changes nothing', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('reused-op-001', 0, locator(book, 40)));
  const other = [body('reused-op-001', 0, locator(book, 41)), body('reused-op-001', 1, locator(book, 40)), body('reused-op-001', 1, locator(book, 40, { quote: 'x' }))];
  for (const request of other) {
    assert.deepEqual(h.progress.save(book.id, request), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  }
  assert.equal(h.progress.get(book.id)?.revision, 1);
  assert.deepEqual(h.progress.get(book.id)?.locator, locator(book, 40));
  await h.close();
});

test('progress: a stale expected_revision is a conflict that carries the current record, and nothing changes', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('conflict-op-01', 0, locator(book, 10)));
  h.progress.save(book.id, body('conflict-op-02', 1, locator(book, 20)));
  const current = h.progress.get(book.id);
  assert.equal(current?.revision, 2);
  for (const expected of [0, 1, 3]) {
    assert.deepEqual(h.progress.save(book.id, body(`stale-op-000${expected}`, expected, locator(book, 99))), { kind: 'conflict', current });
  }
  assert.deepEqual(h.progress.get(book.id), current);
  assert.equal(count(h.db, 'operations'), 2, 'a conflict is not remembered, so the client can retry on the current revision');
  // Another tab that expected no save at all, on a book that has one.
  const fresh = harness();
  const other = await readyBook(fresh);
  assert.deepEqual(fresh.progress.save(other.id, body('unsaved-op-01', 4, locator(other, 1))), { kind: 'conflict', current: { revision: 0, locator: null } });
  await fresh.close();
  await h.close();
});

test('progress: the operations table keeps the latest 10,000 answers', async () => {
  const h = harness();
  const book = await readyBook(h);
  const insert = h.db.prepare("INSERT INTO operations (operation_id, scope, request_hash, response, created_at) VALUES (?, 'progress:old', ?, '{}', '2026-01-01T00:00:00.000Z')");
  h.db.exec('BEGIN');
  for (let index = 0; index < OPERATIONS_RETAINED; index += 1) insert.run(`old-operation-${index}`, 'a'.repeat(64));
  h.db.exec('COMMIT');
  assert.equal(h.progress.save(book.id, body('newest-op-001', 0, locator(book, 3))).kind, 'saved');
  assert.equal(count(h.db, 'operations'), OPERATIONS_RETAINED);
  assert.equal(count(h.db, 'operations', "operation_id = 'old-operation-0'"), 0, 'the oldest went');
  assert.equal(count(h.db, 'operations', "operation_id = 'newest-op-001'"), 1);
  await h.close();
});

// --- the routes ---

const put = (id: string, payload: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }): Promise<Response> =>
  progressRoute.PUT(new Request(`${ORIGIN}/api/books/${id}/progress`, { method: 'PUT', headers, body: typeof payload === 'string' ? payload : JSON.stringify(payload) }), idParams(id));

test('routes: PUT saves and GET reads back, in the {data, meta} envelope', async () => {
  const h = harness();
  const book = await readyBook(h);
  const empty = await progressRoute.GET(get(), idParams(book.id));
  assert.equal(empty.status, 200);
  assert.deepEqual((await json<ApiSuccess<ProgressRecord>>(empty)).data, { revision: 0, locator: null });

  const response = await put(book.id, body('route-save-001', 0, locator(book, 40)));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const saved = await json<ApiSuccess<ProgressSaved>>(response);
  assert.ok(saved.meta.request_id);
  assert.deepEqual(Object.keys(saved.data).sort(), ['revision', 'saved_at']);
  assert.equal(saved.data.revision, 1);

  const read = await json<ApiSuccess<ProgressRecord>>(await progressRoute.GET(get(), idParams(book.id)));
  assert.deepEqual(read.data, { revision: 1, locator: locator(book, 40), saved_at: saved.data.saved_at });
  assert.ok(read.meta.request_id);

  const replay = await json<ApiSuccess<ProgressSaved>>(await put(book.id, body('route-save-001', 0, locator(book, 40))));
  assert.deepEqual(replay.data, saved.data);
  const detail = await json<ApiSuccess<BookDetail>>(await bookRoute.GET(get(), idParams(book.id)));
  assert.deepEqual(detail.data.progress, { text_offset: 40, text_length: book.length });
  await h.close();
});

test('routes: the refusals carry their status and code, and a conflict carries the current record', async () => {
  const h = harness();
  const book = await readyBook(h);
  await put(book.id, body('route-first-01', 0, locator(book, 10)));
  const code = async (response: Response) => (await json<ApiError>(response)).error.code;

  const conflict = await put(book.id, body('route-stale-01', 0, locator(book, 20)));
  assert.equal(conflict.status, 409);
  const conflictBody = await json<RevisionConflict>(conflict);
  assert.equal(conflictBody.error.code, 'revision_conflict');
  assert.ok(conflictBody.request_id);
  assert.deepEqual(conflictBody.data.current, (h.progress.get(book.id)));

  const reused = await put(book.id, body('route-first-01', 0, locator(book, 11)));
  assert.equal(reused.status, 409);
  assert.equal(await code(reused), 'operation_id_reused');

  const invalid = await put(book.id, body('route-badloc-01', 1, locator(book, -5)));
  assert.equal(invalid.status, 422);
  assert.equal(await code(invalid), 'invalid_locator');

  const missing = await put('3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b', body('route-missing-1', 0, locator(book, 1)));
  assert.equal(missing.status, 404);
  assert.equal(await code(missing), 'not_found');
  const unreadGet = await progressRoute.GET(get(), idParams('3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b'));
  assert.equal(unreadGet.status, 404);
  await h.close();
});

test('routes: a request that is not a small JSON object is refused before it reaches the service', async () => {
  const h = harness();
  const book = await readyBook(h);
  const good = body('route-shape-001', 0, locator(book, 1));
  const refused = async (response: Response, status: number, expectedCode: string, why: string) => {
    assert.equal(response.status, status, why);
    assert.equal((await json<ApiError>(response)).error.code, expectedCode, why);
  };
  await refused(await put(book.id, '{not json'), 400, 'invalid_request', 'broken JSON');
  await refused(await put(book.id, ''), 400, 'invalid_request', 'an empty body');
  await refused(await put(book.id, 'null'), 400, 'invalid_request', 'null');
  await refused(await put(book.id, good, { 'Content-Type': 'text/plain' }), 400, 'invalid_request', 'not declared as JSON');
  await refused(await put(book.id, good, {}), 400, 'invalid_request', 'no content type');
  await refused(await put(book.id, { ...good, padding: 'x'.repeat(20_000) }), 413, 'invalid_request', 'a body over the limit');
  await refused(await put('not-a-uuid', good), 400, 'invalid_request', 'a bad id');
  assert.equal(count(h.db, 'reading_state'), 0);
  await h.close();
});

test('routes: GET refuses a malformed ID, and POST, PATCH and DELETE are not offered', async () => {
  const h = harness();
  const bad = await progressRoute.GET(get(), idParams('../../etc'));
  assert.equal(bad.status, 400);
  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    const response = await progressRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, PUT', method);
  }
  await h.close();
});

// --- restart, atomicity and contention (I4) ---

test('progress: a restart returns the same passage, the same replay and the next revision', async () => {
  const h = harness();
  const book = await readyBook(h);
  const quote = 'the tide \u{1F30A} turned';
  const request = body('restart-op-001', 0, locator(book, 77, { quote }));
  const first = h.progress.save(book.id, request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  const before = h.progress.get(book.id);
  await h.close();

  // A new connection to the same file, as after a stop and start.
  const reopened = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const service = createProgressService({ db: reopened, profileId: PROFILE, prepared: h.prepared });
    assert.deepEqual(service.get(book.id), before);
    assert.deepEqual(service.get(book.id)?.locator, locator(book, 77, { quote }));
    // The client may not have heard the answer; its retry under the same ID gets the stored one.
    assert.deepEqual(service.save(book.id, request), { kind: 'replayed', data: first.data });
    // The same ID with another body is still refused, and the numbering carries on from the stored revision.
    assert.deepEqual(service.save(book.id, body('restart-op-001', 0, locator(book, 78))), { kind: 'refused', status: 409, code: 'operation_id_reused' });
    assert.deepEqual(service.save(book.id, body('restart-op-002', 0, locator(book, 90))), { kind: 'conflict', current: before });
    const next = service.save(book.id, body('restart-op-003', 1, locator(book, 90)));
    assert.equal(next.kind === 'saved' && next.data.revision, 2);
  } finally {
    reopened.close();
  }
});

test('progress: a save that fails part way changes nothing and returns no revision (I4)', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('atomic-op-001', 0, locator(book, 10)));
  const before = h.progress.get(book.id);
  // The last write of a save is its operation row; make it fail after the reading state has been written.
  h.db.exec("CREATE TRIGGER fail_operations BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  assert.throws(() => h.progress.save(book.id, body('atomic-op-002', 1, locator(book, 20))), /disk trouble/);
  assert.equal(h.db.isTransaction, false, 'no transaction is left open');
  assert.deepEqual(h.progress.get(book.id), before, 'the earlier position and revision are still there');
  h.db.exec('DROP TRIGGER fail_operations');
  // The retry under the same ID is a fresh save on the same revision, since nothing was remembered.
  const retry = h.progress.save(book.id, body('atomic-op-002', 1, locator(book, 20)));
  assert.equal(retry.kind === 'saved' && retry.data.revision, 2);
  await h.close();
});

test('progress: two connections saving on one revision, only the first wins; a save behind a held write lock is not acknowledged', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.progress.save(book.id, body('race-op-00001', 0, locator(book, 10)));
  const other = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const rival = createProgressService({ db: other, profileId: PROFILE, prepared: h.prepared });
    const winner = h.progress.save(book.id, body('race-op-00002', 1, locator(book, 20)));
    assert.equal(winner.kind, 'saved');
    const loser = rival.save(book.id, body('race-op-00003', 1, locator(book, 30)));
    assert.equal(loser.kind, 'conflict');
    assert.deepEqual(loser.kind === 'conflict' && loser.current, h.progress.get(book.id));
    assert.equal(h.progress.get(book.id)?.revision, 2);

    // Another writer holds the write lock: the save cannot start, so it cannot be acknowledged, and its retry succeeds later.
    h.db.exec('PRAGMA busy_timeout = 0');
    other.exec('BEGIN IMMEDIATE');
    assert.throws(() => h.progress.save(book.id, body('race-op-00004', 2, locator(book, 40))), /locked|busy/i);
    other.exec('ROLLBACK');
    assert.equal(h.progress.get(book.id)?.revision, 2);
    assert.equal(count(h.db, 'operations', "operation_id = 'race-op-00004'"), 0);
    const retry = h.progress.save(book.id, body('race-op-00004', 2, locator(book, 40)));
    assert.equal(retry.kind === 'saved' && retry.data.revision, 3);
  } finally {
    other.close();
  }
  await h.close();
});

test('progress: an operation_id belongs to the one request it answered, across books and across malformed repeats', async () => {
  const h = harness();
  const book = await readyBook(h);
  const second = await readyBook(h, 'arabic-sample.txt');
  h.progress.save(book.id, body('scoped-op-001', 0, locator(book, 10)));
  // The same ID on another book is a different request, so it is not answered with this book's answer.
  assert.deepEqual(h.progress.save(second.id, body('scoped-op-001', 0, locator(second, 10))), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  assert.equal(h.progress.get(second.id)?.revision, 0);
  // A repeat of a used ID whose locator is not valid is not the same request.
  assert.deepEqual(h.progress.save(book.id, body('scoped-op-001', 0, locator(book, -1))), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  assert.equal(h.progress.get(book.id)?.revision, 1);
  await h.close();
});

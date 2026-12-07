// Reader preferences and the per-book direction (DES-0002: Behaviour 4 and 6; Data ownership; Interfaces GET/PUT
// /api/preferences and PUT /api/books/:id/direction; invariant I13). The services decide; the routes only parse and answer.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, DirectionRecord, PreferencesRecord, RevisionConflict } from '../src/lib/contracts.ts';
import { DEFAULT_LIBRARY_PREFERENCES, DEFAULT_PREFERENCES } from '../src/lib/contracts.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { createDirectionService, createPreferencesService } from '../src/lib/local/settings.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import * as directionRoute from '../app/api/books/[id]/direction/route.ts';
import * as preferencesRoute from '../app/api/preferences/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-settings-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `s${(sequence += 1)}`, { install: true });

async function readyBook(h: Harness, filename = 'the-quiet-tide.txt'): Promise<string> {
  const accepted = await importBytes(h, filename, fixture(filename));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return accepted.book_id;
}

/** What stands until preferences are saved: the reader's and the library's (DES-0004) defaults. */
const DEFAULTS = { ...DEFAULT_PREFERENCES, ...DEFAULT_LIBRARY_PREFERENCES };
const LIBRARY = DEFAULT_LIBRARY_PREFERENCES;
const WANTED = { theme: 'sepia', font_size: 26, font_family: 'sans', line_height: 1.8, page_width: 'wide' } as const;
const prefs = (operationId: string, expectedRevision: number, over: Record<string, unknown> = {}) => ({ operation_id: operationId, expected_revision: expectedRevision, ...WANTED, ...over });
const direction = (operationId: string, expectedRevision: number, value: unknown) => ({ operation_id: operationId, expected_revision: expectedRevision, direction: value });

// ---------------------------------------------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------------------------------------------

test('preferences: until saved they are the defaults at revision 0', async () => {
  const h = harness();
  assert.deepEqual(h.preferences.get(), { revision: 0, ...DEFAULTS });
  assert.deepEqual(DEFAULT_PREFERENCES, { theme: 'follow', font_size: 22, font_family: 'original', line_height: 1.65, page_width: 'comfortable' });
  assert.equal(count(h.db, 'preferences'), 0, 'reading them writes nothing');
  await h.close();
});

test('preferences: the first save at expected_revision 0 is revision 1 and each save on the current revision adds one', async () => {
  const h = harness();
  const first = h.preferences.save(prefs('prefs-save-001', 0));
  assert.deepEqual(first, { kind: 'saved', data: { revision: 1, ...WANTED, ...LIBRARY } });
  assert.deepEqual(h.preferences.get(), { revision: 1, ...WANTED, ...LIBRARY });
  const second = h.preferences.save(prefs('prefs-save-002', 1, { theme: 'dark', font_size: 16, line_height: 1.3, page_width: 'narrow', font_family: 'original' }));
  assert.deepEqual(second, { kind: 'saved', data: { revision: 2, theme: 'dark', font_size: 16, font_family: 'original', line_height: 1.3, page_width: 'narrow', ...LIBRARY } });
  assert.equal(count(h.db, 'preferences'), 1, 'one row per profile');
  // The ends of the ranges.
  assert.equal(h.preferences.save(prefs('prefs-save-003', 2, { font_size: 36, line_height: 2 })).kind, 'saved');
  assert.equal(h.preferences.get().font_size, 36);
  assert.equal(h.preferences.get().line_height, 2);
  await h.close();
});

test('preferences: a stale revision is a conflict that carries the current record, and nothing changes', async () => {
  const h = harness();
  h.preferences.save(prefs('prefs-stale-001', 0));
  h.preferences.save(prefs('prefs-stale-002', 1, { font_size: 30 }));
  const current = h.preferences.get();
  assert.equal(current.revision, 2);
  for (const expected of [0, 1, 3]) {
    assert.deepEqual(h.preferences.save(prefs(`prefs-stale-9${expected}`, expected, { theme: 'light' })), { kind: 'conflict', current });
  }
  assert.deepEqual(h.preferences.get(), current);
  assert.equal(count(h.db, 'operations'), 2, 'a conflict is not remembered, so the tab can retry on the revision it adopts');
  // A tab that thinks nothing is saved, when something is.
  assert.deepEqual(h.preferences.save(prefs('prefs-stale-100', 0)), { kind: 'conflict', current });
  // And one that expects a revision when nothing is saved.
  const fresh = harness();
  assert.deepEqual(fresh.preferences.save(prefs('prefs-fresh-001', 4)), { kind: 'conflict', current: { revision: 0, ...DEFAULTS } });
  await fresh.close();
  await h.close();
});

test('preferences: the same operation_id with the same body returns the stored answer; with another body it is operation_id_reused', async () => {
  const h = harness();
  const first = h.preferences.save(prefs('prefs-replay-01', 0));
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  h.preferences.save(prefs('prefs-replay-02', 1, { theme: 'light' }));
  // Even though the revision it was built on is stale now, the replay is the stored answer, and the later setting stays.
  assert.deepEqual(h.preferences.save(prefs('prefs-replay-01', 0)), { kind: 'replayed', data: first.data });
  assert.equal(h.preferences.get().theme, 'light');
  assert.equal(h.preferences.get().revision, 2);
  // The same body with its keys in another order is the same body.
  const reordered = { page_width: 'wide', line_height: 1.8, font_family: 'sans', font_size: 26, theme: 'sepia', expected_revision: 0, operation_id: 'prefs-replay-01' };
  assert.deepEqual(h.preferences.save(reordered), { kind: 'replayed', data: first.data });
  for (const other of [prefs('prefs-replay-01', 0, { font_size: 27 }), prefs('prefs-replay-01', 1)]) {
    assert.deepEqual(h.preferences.save(other), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  }
  assert.equal(h.preferences.get().revision, 2);
  assert.equal(count(h.db, 'operations'), 2);
  await h.close();
});

test('preferences: a request that is not complete and valid is invalid_request (400) and changes nothing', async () => {
  const h = harness();
  const cases: [string, unknown][] = [
    ['not an object', 'text'],
    ['an array', []],
    ['no operation_id', { expected_revision: 0, ...WANTED }],
    ['a short operation_id', prefs('short', 0)],
    ['an operation_id with a space', prefs('prefs bad id 1', 0)],
    ['no expected_revision', { operation_id: 'prefs-bad-0001', ...WANTED }],
    ['a negative expected_revision', prefs('prefs-bad-0002', -1)],
    ['a fractional expected_revision', prefs('prefs-bad-0003', 0.5)],
    ['an expected_revision that is text', prefs('prefs-bad-0004', '0' as unknown as number)],
    ['no theme', { ...prefs('prefs-bad-0005', 0), theme: undefined }],
    ['an unknown theme', prefs('prefs-bad-0006', 0, { theme: 'neon' })],
    ['an unknown font', prefs('prefs-bad-0007', 0, { font_family: 'comic' })],
    ['an unknown width', prefs('prefs-bad-0008', 0, { page_width: 'huge' })],
    ['a text size below 16', prefs('prefs-bad-0009', 0, { font_size: 15 })],
    ['a text size above 36', prefs('prefs-bad-0010', 0, { font_size: 37 })],
    ['a fractional text size', prefs('prefs-bad-0011', 0, { font_size: 20.5 })],
    ['a text size that is text', prefs('prefs-bad-0012', 0, { font_size: '20' })],
    ['a line spacing below 1.3', prefs('prefs-bad-0013', 0, { line_height: 1.29 })],
    ['a line spacing above 2', prefs('prefs-bad-0014', 0, { line_height: 2.01 })],
    ['a line spacing that is null', prefs('prefs-bad-0015', 0, { line_height: null })],
    ['a field preferences do not have', prefs('prefs-bad-0016', 0, { zoom: 2 })],
  ];
  for (const [why, request] of cases) {
    assert.deepEqual(h.preferences.save(request), { kind: 'refused', status: 400, code: 'invalid_request' }, why);
  }
  assert.deepEqual(h.preferences.get(), { revision: 0, ...DEFAULTS });
  assert.equal(count(h.db, 'operations'), 0);
  await h.close();
});

test('preferences: the library view and sort are saved with the reader\'s, on their own or together, and what a request leaves out keeps its saved value', async () => {
  const h = harness();
  const libraryOnly = (operationId: string, expectedRevision: number, over: Record<string, unknown>) => ({ operation_id: operationId, expected_revision: expectedRevision, ...over });
  // The library's choice before anything else is saved: the first row is made from the defaults for everything the request leaves out.
  const first = h.preferences.save(libraryOnly('lib-prefs-0001', 0, { library_view: 'list', library_sort: 'title' }));
  assert.deepEqual(first, { kind: 'saved', data: { revision: 1, ...DEFAULTS, library_view: 'list', library_sort: 'title' } });
  assert.equal(count(h.db, 'preferences'), 1);
  // The Appearance panel sends the five reader preferences and nothing else: the library's choice stays.
  const reader = h.preferences.save(prefs('lib-prefs-0002', 1));
  assert.deepEqual(reader, { kind: 'saved', data: { revision: 2, ...WANTED, library_view: 'list', library_sort: 'title' } });
  // One library key at a time; the other keeps its value, and so do the reader's.
  assert.deepEqual(h.preferences.save(libraryOnly('lib-prefs-0003', 2, { library_sort: 'last_opened' })), {
    kind: 'saved',
    data: { revision: 3, ...WANTED, library_view: 'list', library_sort: 'last_opened' },
  });
  assert.deepEqual(h.preferences.save(libraryOnly('lib-prefs-0004', 3, { library_view: 'grid' })), {
    kind: 'saved',
    data: { revision: 4, ...WANTED, library_view: 'grid', library_sort: 'last_opened' },
  });
  // Both groups together.
  assert.deepEqual(h.preferences.save(prefs('lib-prefs-0005', 4, { theme: 'dark', library_view: 'list', library_sort: 'author' })), {
    kind: 'saved',
    data: { revision: 5, ...WANTED, theme: 'dark', library_view: 'list', library_sort: 'author' },
  });
  assert.deepEqual({ ...h.db.prepare('SELECT library_view, library_sort, revision FROM preferences').get() }, { library_view: 'list', library_sort: 'author', revision: 5 });

  // The existing revision rule: a stale revision is a conflict with the current record, whichever group it changes.
  const current = h.preferences.get();
  assert.deepEqual(h.preferences.save(libraryOnly('lib-prefs-0006', 3, { library_view: 'grid' })), { kind: 'conflict', current });
  assert.deepEqual(h.preferences.get(), current);
  // A replay is the request as it was sent, answered whatever has been saved since; another request under its ID is refused.
  assert.deepEqual(h.preferences.save(libraryOnly('lib-prefs-0003', 2, { library_sort: 'last_opened' })), {
    kind: 'replayed',
    data: { revision: 3, ...WANTED, library_view: 'list', library_sort: 'last_opened' },
  });
  assert.deepEqual(h.preferences.save(libraryOnly('lib-prefs-0003', 2, { library_sort: 'title' })), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  await h.close();
});

test('preferences: an unknown library view or sort, a partial reader group and a request that names nothing are invalid_request (400)', async () => {
  const h = harness();
  const base = { operation_id: 'lib-bad-00001', expected_revision: 0 };
  const cases: [string, unknown][] = [
    ['an unknown view', { ...base, library_view: 'tiles' }],
    ['a sort the library does not have', { ...base, library_sort: 'newest' }],
    ['a view that is not text', { ...base, library_view: 1 }],
    ['a null sort', { ...base, library_sort: null }],
    ['an upper-case view', { ...base, library_view: 'GRID' }],
    ['nothing but the revision', base],
    ['two of the five reader preferences', { ...base, theme: 'dark', font_size: 20 }],
    ['four of the five reader preferences and a library key', { ...base, theme: 'dark', font_size: 20, font_family: 'sans', line_height: 1.5, library_view: 'list' }],
    ['a good view beside a bad sort', { ...base, library_view: 'list', library_sort: 'size' }],
  ];
  for (const [why, request] of cases) assert.deepEqual(h.preferences.save(request), { kind: 'refused', status: 400, code: 'invalid_request' }, why);
  assert.deepEqual(h.preferences.get(), { revision: 0, ...DEFAULTS });
  assert.equal(count(h.db, 'operations'), 0);
  assert.equal(count(h.db, 'preferences'), 0);
  await h.close();
});

test('preferences: a restart returns the same record, the same replay and the next revision', async () => {
  const h = harness();
  const request = prefs('prefs-restart-01', 0);
  const first = h.preferences.save(request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  await h.close();
  const reopened = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const service = createPreferencesService({ db: reopened, profileId: PROFILE });
    assert.deepEqual(service.get(), first.data);
    assert.deepEqual(service.save(request), { kind: 'replayed', data: first.data });
    assert.deepEqual(service.save(prefs('prefs-restart-02', 0)), { kind: 'conflict', current: first.data });
    assert.equal(service.save(prefs('prefs-restart-03', 1, { theme: 'dark' })).kind, 'saved');
  } finally {
    reopened.close();
  }
});

test('preferences: changing them leaves every reading position as it was (I13)', async () => {
  const h = harness();
  const book = await readyBook(h);
  const hash = (h.db.prepare('SELECT content_hash FROM books WHERE id = ?').get(book) as { content_hash: string }).content_hash;
  const locator = { format: 'txt', schema_version: 1, content_version: hash, position: { text_offset: 12 } };
  h.progress.save(book, { operation_id: 'position-save-1', expected_revision: 0, reading_locator: locator });
  const before = h.progress.get(book);
  h.preferences.save(prefs('prefs-position-1', 0));
  h.preferences.save(prefs('prefs-position-2', 1, { font_size: 34 }));
  assert.deepEqual(h.progress.get(book), before);
  await h.close();
});

test('preferences routes: GET reads, PUT saves, a stale PUT is 409 with the current record, and the other methods are not offered', async () => {
  const h = harness();
  const read = async () => json<ApiSuccess<PreferencesRecord>>(await preferencesRoute.GET());
  const put = (payload: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
    preferencesRoute.PUT(new Request(`${ORIGIN}/api/preferences`, { method: 'PUT', headers, body: typeof payload === 'string' ? payload : JSON.stringify(payload) }));

  const start = await read();
  assert.deepEqual(start.data, { revision: 0, ...DEFAULTS });
  assert.ok(start.meta.request_id);

  const saved = await put(prefs('route-prefs-001', 0));
  assert.equal(saved.status, 200);
  assert.match(saved.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual((await json<ApiSuccess<PreferencesRecord>>(saved)).data, { revision: 1, ...WANTED, ...LIBRARY });
  assert.deepEqual((await read()).data, { revision: 1, ...WANTED, ...LIBRARY });

  const stale = await put(prefs('route-prefs-002', 0, { font_size: 30 }));
  assert.equal(stale.status, 409);
  const conflict = await json<RevisionConflict<PreferencesRecord>>(stale);
  assert.equal(conflict.error.code, 'revision_conflict');
  assert.deepEqual(conflict.data.current, { revision: 1, ...WANTED, ...LIBRARY });

  const reused = await put(prefs('route-prefs-001', 0, { font_size: 30 }));
  assert.equal(reused.status, 409);
  assert.equal((await json<ApiError>(reused)).error.code, 'operation_id_reused');

  const invalid = await put(prefs('route-prefs-003', 1, { font_size: 99 }));
  assert.equal(invalid.status, 400);
  assert.equal((await json<ApiError>(invalid)).error.code, 'invalid_request');
  assert.equal((await put('{"operation_id":', { 'Content-Type': 'application/json' })).status, 400, 'not JSON');
  assert.equal((await put(prefs('route-prefs-004', 1), { 'Content-Type': 'text/plain' })).status, 400, 'not declared as JSON');
  assert.equal((await put(` ${'x'.repeat(5000)}`)).status, 413, 'a body over the cap');
  assert.deepEqual((await read()).data, { revision: 1, ...WANTED, ...LIBRARY }, 'none of the refusals changed anything');

  for (const method of [preferencesRoute.POST, preferencesRoute.PATCH, preferencesRoute.DELETE]) {
    const refused = method();
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.get('allow'), 'GET, PUT');
  }
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Direction
// ---------------------------------------------------------------------------------------------------------------

test('direction: a book has no override at first; ltr and rtl set it, "book" clears it, each with the next revision', async () => {
  const h = harness();
  const book = await readyBook(h);
  assert.equal(h.library.getBook(book)?.direction_override, null);
  assert.deepEqual(h.direction.save(book, direction('dir-save-00001', 0, 'ltr')), { kind: 'saved', data: { revision: 1, direction: 'ltr' } });
  assert.equal(h.library.getBook(book)?.direction_override, 'ltr');
  assert.deepEqual(h.direction.save(book, direction('dir-save-00002', 1, 'rtl')), { kind: 'saved', data: { revision: 2, direction: 'rtl' } });
  assert.equal(h.library.getBook(book)?.direction_override, 'rtl');
  assert.deepEqual(h.direction.save(book, direction('dir-save-00003', 2, 'book')), { kind: 'saved', data: { revision: 3, direction: 'book' } });
  assert.equal(h.library.getBook(book)?.direction_override, null);
  assert.equal(h.library.listReady(30).books[0]?.direction_override, null);
  await h.close();
});

test('direction: a stale revision is a conflict that carries the current setting, and nothing changes', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.direction.save(book, direction('dir-stale-00001', 0, 'ltr'));
  const current: DirectionRecord = { revision: 1, direction: 'ltr' };
  for (const expected of [0, 2]) {
    assert.deepEqual(h.direction.save(book, direction(`dir-stale-9000${expected}`, expected, 'rtl')), { kind: 'conflict', current });
  }
  assert.equal(h.library.getBook(book)?.direction_override, 'ltr');
  assert.equal(count(h.db, 'operations'), 1);
  // A setting that was cleared reads as "book" in the conflict.
  h.direction.save(book, direction('dir-stale-00002', 1, 'book'));
  assert.deepEqual(h.direction.save(book, direction('dir-stale-00003', 1, 'rtl')), { kind: 'conflict', current: { revision: 2, direction: 'book' } });
  await h.close();
});

test('direction: the revision belongs to the book, so another book starts at 0 again', async () => {
  const h = harness();
  const first = await readyBook(h, 'the-quiet-tide.txt');
  const second = await readyBook(h, 'mixed-direction.txt');
  h.direction.save(first, direction('dir-books-00001', 0, 'rtl'));
  assert.deepEqual(h.direction.save(second, direction('dir-books-00002', 0, 'ltr')), { kind: 'saved', data: { revision: 1, direction: 'ltr' } });
  assert.equal(h.library.getBook(first)?.direction_override, 'rtl');
  assert.equal(h.library.getBook(second)?.direction_override, 'ltr');
  await h.close();
});

test('direction: the same operation_id with the same body returns the stored answer; with another body or for another book, operation_id_reused', async () => {
  const h = harness();
  const book = await readyBook(h, 'the-quiet-tide.txt');
  const other = await readyBook(h, 'mixed-direction.txt');
  const first = h.direction.save(book, direction('dir-replay-0001', 0, 'rtl'));
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  h.direction.save(book, direction('dir-replay-0002', 1, 'ltr'));
  assert.deepEqual(h.direction.save(book, direction('dir-replay-0001', 0, 'rtl')), { kind: 'replayed', data: first.data });
  assert.equal(h.library.getBook(book)?.direction_override, 'ltr', 'the replay changed nothing');
  for (const reused of [() => h.direction.save(book, direction('dir-replay-0001', 0, 'ltr')), () => h.direction.save(other, direction('dir-replay-0001', 0, 'rtl'))]) {
    assert.deepEqual(reused(), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  }
  // The scopes are apart: a preferences save cannot answer for a direction save, nor the other way round.
  h.preferences.save(prefs('dir-replay-0003', 0));
  assert.deepEqual(h.direction.save(book, direction('dir-replay-0003', 2, 'ltr')), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  assert.equal(h.library.getBook(other)?.direction_override, null);
  await h.close();
});

test('direction: an unknown direction or a malformed request is invalid_request (400); a book that is not ready or not there is 404', async () => {
  const h = harness();
  const book = await readyBook(h);
  const cases: [string, unknown][] = [
    ['not an object', 'ltr'],
    ['an unknown direction', direction('dir-bad-000001', 0, 'diagonal')],
    ['no direction', { operation_id: 'dir-bad-000002', expected_revision: 0 }],
    ['a direction that is not text', direction('dir-bad-000003', 0, 1)],
    ['a null direction', direction('dir-bad-000004', 0, null)],
    ['a direction in capitals', direction('dir-bad-000005', 0, 'LTR')],
    ['no operation_id', { expected_revision: 0, direction: 'ltr' }],
    ['a negative expected_revision', direction('dir-bad-000006', -1, 'ltr')],
    ['a field direction does not have', { ...direction('dir-bad-000007', 0, 'ltr'), theme: 'dark' }],
  ];
  for (const [why, request] of cases) {
    assert.deepEqual(h.direction.save(book, request), { kind: 'refused', status: 400, code: 'invalid_request' }, why);
  }
  assert.equal(h.library.getBook(book)?.direction_override, null);
  assert.equal(count(h.db, 'operations'), 0);

  assert.deepEqual(h.direction.save('3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b', direction('dir-gone-00001', 0, 'ltr')), { kind: 'refused', status: 404, code: 'not_found' });
  h.db.prepare("UPDATE books SET state = 'failed', error_code = 'processing_failed' WHERE id = ?").run(book);
  assert.deepEqual(h.direction.save(book, direction('dir-gone-00002', 0, 'ltr')), { kind: 'refused', status: 404, code: 'not_found' });
  assert.equal(count(h.db, 'operations'), 0);
  await h.close();
});

test('direction: a restart returns the same setting, the same replay and the next revision', async () => {
  const h = harness();
  const book = await readyBook(h);
  const request = direction('dir-restart-001', 0, 'rtl');
  const first = h.direction.save(book, request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  await h.close();
  const reopened = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const service = createDirectionService({ db: reopened, profileId: PROFILE });
    assert.deepEqual(service.save(book, request), { kind: 'replayed', data: first.data });
    assert.deepEqual(service.save(book, direction('dir-restart-002', 0, 'ltr')), { kind: 'conflict', current: first.data });
    assert.deepEqual(service.save(book, direction('dir-restart-003', 1, 'book')), { kind: 'saved', data: { revision: 2, direction: 'book' } });
  } finally {
    reopened.close();
  }
});

test('direction: it works for an EPUB, whose package direction the override replaces and "book" restores', async () => {
  const h = harness();
  const bytes = readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'epub', 'arabic-lantern.epub'));
  const accepted = await importBytes(h, 'arabic-lantern.epub', bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  assert.deepEqual(h.direction.save(accepted.book_id, direction('dir-epub-000001', 0, 'ltr')), { kind: 'saved', data: { revision: 1, direction: 'ltr' } });
  assert.equal(h.library.getBook(accepted.book_id)?.direction_override, 'ltr');
  assert.deepEqual(h.direction.save(accepted.book_id, direction('dir-epub-000002', 1, 'book')), { kind: 'saved', data: { revision: 2, direction: 'book' } });
  assert.equal(h.library.getBook(accepted.book_id)?.direction_override, null);
  await h.close();
});

test('direction routes: PUT saves, a stale PUT is 409 with the current setting, a bad one is 400, and the other methods are not offered', async () => {
  const h = harness();
  const book = await readyBook(h);
  const put = (id: string, payload: unknown) =>
    directionRoute.PUT(new Request(`${ORIGIN}/api/books/${id}/direction`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }), idParams(id));

  const saved = await put(book, direction('route-dir-00001', 0, 'ltr'));
  assert.equal(saved.status, 200);
  assert.deepEqual((await json<ApiSuccess<DirectionRecord>>(saved)).data, { revision: 1, direction: 'ltr' });
  const detail = await json<ApiSuccess<BookDetail>>(await bookRoute.GET(get(`${ORIGIN}/api/books/${book}`), idParams(book)));
  assert.equal(detail.data.direction_override, 'ltr');

  const stale = await put(book, direction('route-dir-00002', 0, 'rtl'));
  assert.equal(stale.status, 409);
  const conflict = await json<RevisionConflict<DirectionRecord>>(stale);
  assert.equal(conflict.error.code, 'revision_conflict');
  assert.deepEqual(conflict.data.current, { revision: 1, direction: 'ltr' });

  const invalid = await put(book, direction('route-dir-00003', 1, 'diagonal'));
  assert.equal(invalid.status, 400);
  assert.equal((await json<ApiError>(invalid)).error.code, 'invalid_request');
  assert.equal((await put('3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b', direction('route-dir-00004', 0, 'ltr'))).status, 404);
  assert.equal((await put('not-a-uuid', direction('route-dir-00005', 0, 'ltr'))).status, 400, 'an ID that is not a UUID never reaches a query');

  for (const method of [directionRoute.GET, directionRoute.POST, directionRoute.PATCH, directionRoute.DELETE]) {
    const refused = method();
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.get('allow'), 'PUT');
  }
  await h.close();
});

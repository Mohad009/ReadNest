// The import, library and text routes (DES-0001, "Interfaces") called as Next.js calls them: a Request in, a Response out, with
// the runtime's services installed. The gate (Host, Origin, session) is covered by gate.test.ts and the acceptance tests.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, BookSummary, ImportAccepted, ImportStatus } from '../src/lib/contracts.ts';
import { MAX_BYTES, TXT_MAX_BYTES } from '../src/lib/contracts.ts';
import { installServices, type LocalServices } from '../src/lib/local/services.ts';
import { bookOriginal, preparedText } from '../src/lib/local/storage.ts';
import * as importsRoute from '../app/api/imports/route.ts';
import * as importStatusRoute from '../app/api/imports/[id]/route.ts';
import * as booksRoute from '../app/api/books/route.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import * as textRoute from '../app/api/books/[id]/text/route.ts';
import { PROFILE, bookRow, count, filesUnder, fixture, makeHarness, sha256, type Harness } from './helpers/library.ts';
import { get, idParams, importViaRoute, json, post } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-routes-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}): Harness => makeHarness(scratch, `h${(sequence += 1)}`, { install: true, ...options });

const ID = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';

test('POST /api/imports: 202 with the import, then GET /api/imports/:id reaches ready and the book is listed', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const response = await importsRoute.POST(post(bytes, 'the-quiet-tide.txt'));
  assert.equal(response.status, 202);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const body = await json<ApiSuccess<ImportAccepted>>(response);
  assert.ok(body.meta.request_id);
  assert.deepEqual(Object.keys(body.data).sort(), ['book_id', 'import_id', 'state']);
  assert.equal(body.data.state, 'validating');

  await h.runner.idle();
  const status = await json<ApiSuccess<ImportStatus>>(await importStatusRoute.GET(get(), idParams(body.data.import_id)));
  assert.deepEqual(status.data, { import_id: body.data.import_id, book_id: body.data.book_id, state: 'ready', error_code: null });

  const list = await json<ApiSuccess<BookSummary[], { next_cursor: string | null }>>(await booksRoute.GET(get()));
  assert.equal(list.data.length, 1);
  assert.deepEqual({ ...list.data[0] }, {
    id: body.data.book_id,
    title: 'The quiet tide',
    author: null,
    language: null,
    has_cover: false,
    direction_override: null,
    format: 'txt',
    state: 'ready',
    reading_status: 'to_read',
    favorite: false,
    revision: 0,
    collection_ids: [],
    content_hash: sha256(bytes),
    added_at: list.data[0]!.added_at,
    last_opened_at: null,
    progress: null,
  });
  assert.equal(list.meta.next_cursor, null);
  await h.close();
});

test('POST /api/imports: identical bytes are 200 duplicate_of, a refusal is a JSON error with its code', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const first = await importViaRoute(h, 'the-quiet-tide.txt', bytes);
  const again = await importsRoute.POST(post(bytes, 'copy.txt'));
  assert.equal(again.status, 200);
  assert.deepEqual((await json<ApiSuccess<unknown>>(again)).data, { duplicate_of: first.book_id });

  // The connection ends only when the rest of the body was left unread (over the limit); a refusal whose body was read
  // to its end leaves the connection alone, so a client that is still writing gets the answer (R-0001/F3).
  const cases: [Request, number, string, string | null][] = [
    [post(bytes, null), 400, 'invalid_request', null],
    [post(bytes, 'book.docx'), 415, 'unsupported_format', null],
    // A declared length over the limit with a short body: the body is read to its end before the 413, so the connection carries on.
    [post(bytes, 'big.txt', { 'Content-Length': String(TXT_MAX_BYTES + 1) }), 413, 'file_too_large', null],
    // A refused name is read up to the largest limit (100 MiB, DES-0002) before the answer; past it the connection ends.
    [post(Buffer.alloc(Math.max(...Object.values(MAX_BYTES)) + 1, 0x61), 'book.docx'), 415, 'unsupported_format', 'close'],
  ];
  for (const [request, status, code, connection] of cases) {
    const response = await importsRoute.POST(request);
    assert.equal(response.status, status, code);
    const error = await json<ApiError>(response);
    assert.equal(error.error.code, code);
    assert.ok(error.request_id);
    assert.ok(!error.error.message.includes('big.txt') && !error.error.message.includes(h.root), 'a safe message');
    assert.equal(response.headers.get('connection'), connection, `${status} ${code}: the connection ends only for a body left unread`);
  }
  assert.equal(count(h.db, 'books'), 1);
  await h.close();
});

test('POST /api/imports: a file over the limit is 413 while streaming, with nothing left in staging', async () => {
  const h = harness();
  const response = await importsRoute.POST(post(Buffer.alloc(TXT_MAX_BYTES + 1, 0x61), 'big.txt'));
  assert.equal(response.status, 413);
  assert.equal((await json<ApiError>(response)).error.code, 'file_too_large');
  assert.deepEqual(filesUnder(path.join(h.root, 'staging')), []);
  await h.close();
});

test('POST /api/imports: not enough disk is 507 disk_full', async () => {
  const h = harness({ freeBytes: async () => 1024 });
  const response = await importsRoute.POST(post(Buffer.from('hello\n'), 'a.txt'));
  assert.equal(response.status, 507);
  assert.equal((await json<ApiError>(response)).error.code, 'disk_full');
  await h.close();
});

test('POST /api/imports: only POST is offered, and the others say so in JSON', async () => {
  const h = harness();
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) {
    const response = await importsRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'POST');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  }
  for (const [route, allow] of [[booksRoute, 'GET'], [importStatusRoute, 'GET'], [textRoute, 'GET']] as const) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = route[method]();
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), allow);
    }
  }
  // A book is read with GET, changed with PATCH and deleted with DELETE (DES-0004).
  for (const method of ['POST', 'PUT'] as const) {
    const response = bookRoute[method]();
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, PATCH, DELETE');
  }
  await h.close();
});

test('GET /api/books: ready books only, newest first, in pages with a cursor', async () => {
  const h = harness();
  const ids: string[] = [];
  for (let n = 1; n <= 5; n += 1) ids.push((await importViaRoute(h, `book-${n}.txt`, Buffer.from(`Book number ${n}.\n`))).book_id);
  // added_at has millisecond precision; make the order explicit so the test does not depend on the clock.
  ids.forEach((id, index) => h.db.prepare('UPDATE books SET added_at = ? WHERE id = ?').run(`2026-03-0${index + 1}T10:00:00.000Z`, id));
  h.db.prepare("UPDATE books SET added_at = '2026-03-03T10:00:00.000Z' WHERE id = ?").run(ids[3]); // a tie with ids[2]: the ID decides
  const failed = await importViaRoute(h, 'bad.txt', Buffer.from('%PDF-1.7\n', 'latin1'));
  assert.equal(bookRow(h.db, failed.book_id)?.state, 'failed');

  const page = async (query: string) => json<ApiSuccess<BookSummary[], { next_cursor: string | null }>>(await booksRoute.GET(get(`http://127.0.0.1:47110/api/books${query}`)));
  const everything = await page('');
  const order = everything.data.map((book) => book.id);
  assert.equal(order.length, 5, 'the failed book is not listed');
  assert.ok(!order.includes(failed.book_id));
  assert.deepEqual(order[0], ids[4], 'the newest first');
  assert.equal(order.at(-1), ids[0]);
  assert.equal(everything.meta.next_cursor, null);

  const walked: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const next = await page(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    assert.ok(next.data.length <= 2);
    walked.push(...next.data.map((book) => book.id));
    cursor = next.meta.next_cursor;
    if (cursor === null) break;
    assert.equal(next.data.length, 2, 'a page with a successor is full');
  }
  assert.deepEqual(walked, order, 'the pages add up to the whole list, with no repeats or gaps');
  assert.deepEqual((await page('?limit=5')).meta.next_cursor, null, 'exactly the last page has no cursor');
  assert.ok((await page('?limit=4')).meta.next_cursor);
  await h.close();
});

test('GET /api/books: the page size defaults to 30, is capped at 100, and bad parameters are refused', async () => {
  const h = harness();
  const insert = h.db.prepare(
    `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
     VALUES (?, ?, 'txt', ?, 1, 'a.txt', ?, 'ready', ?)`,
  );
  for (let n = 0; n < 105; n += 1) {
    const hex = n.toString(16).padStart(8, '0');
    insert.run(`${hex}-0000-4000-8000-000000000000`, PROFILE, hex.padEnd(64, '0'), `Book ${n}`, `2026-01-01T00:00:00.${String(n).padStart(3, '0')}Z`);
  }
  const page = async (query: string) => booksRoute.GET(get(`http://127.0.0.1:47110/api/books${query}`));
  const sizeOf = async (query: string) => (await json<ApiSuccess<unknown[]>>(await page(query))).data.length;
  assert.equal(await sizeOf(''), 30);
  assert.equal(await sizeOf('?limit=7'), 7);
  assert.equal(await sizeOf('?limit=100'), 100);
  assert.equal(await sizeOf('?limit=500'), 100);
  for (const query of ['?limit=0', '?limit=-1', '?limit=abc', '?limit=1.5', '?limit=']) {
    const response = await page(query);
    assert.equal(response.status, 400, query);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_request', query);
  }
  // A cursor nobody handed out (DES-0004, Interfaces) is 422 invalid_cursor, whatever is wrong with it.
  for (const query of ['?cursor=%00', '?cursor=', '?cursor=bm90IGEgY3Vyc29y', `?cursor=${Buffer.from('2026-01-01T00:00:00.000Z|../x').toString('base64url')}`, `?cursor=${'A'.repeat(9000)}`]) {
    const response = await page(query);
    assert.equal(response.status, 422, query.slice(0, 60));
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_cursor', query.slice(0, 60));
  }
  await h.close();
});

test('GET /api/books/:id and /api/imports/:id: any state, parsed IDs, 404 for the unknown', async () => {
  const h = harness();
  const bad = await importViaRoute(h, 'bad.txt', Buffer.from('%PDF-1.7\n', 'latin1'));
  const detail = await json<ApiSuccess<BookDetail>>(await bookRoute.GET(get(), idParams(bad.book_id)));
  assert.equal(detail.data.state, 'failed');
  assert.equal(detail.data.error_code, 'binary_content');
  assert.equal(detail.data.title, 'Bad');
  const status = await json<ApiSuccess<ImportStatus>>(await importStatusRoute.GET(get(), idParams(bad.import_id)));
  assert.deepEqual(status.data, { import_id: bad.import_id, book_id: bad.book_id, state: 'failed', error_code: 'binary_content' });

  for (const route of [bookRoute, importStatusRoute]) {
    const missing = await route.GET(get(), idParams(ID));
    assert.equal(missing.status, 404);
    assert.equal((await json<ApiError>(missing)).error.code, 'not_found');
    // A book's ID is not an import's ID, and the other way round.
    assert.equal((await route.GET(get(), idParams(route === bookRoute ? bad.import_id : bad.book_id))).status, 404);
  }
  await h.close();
});

const HOSTILE = ['', '..', '.', '../../owner.lock', '..\\..\\owner.lock', 'C:\\Windows\\win.ini', '\\\\localhost\\c$\\x', `${ID}\0`, ` ${ID}`, `${ID}/text`, ID.slice(1), 'library.sqlite', '%2e%2e', `${ID}%2f..`];

test('routes that reach storage select it by a parsed UUID: a hostile ID is refused before any service or file is touched', async () => {
  const touched: string[] = [];
  const trap = (name: string) => () => {
    touched.push(name);
    throw new Error(`${name} must not be reached`);
  };
  const fake = {
    dataRoot: scratch,
    library: { listReady: trap('listReady'), getBook: trap('getBook'), getImport: trap('getImport') },
    reader: { openText: trap('openText') },
    imports: { accept: trap('accept') },
    runner: { wake: trap('wake'), idle: trap('idle'), stop: trap('stop') },
  } as unknown as LocalServices;
  const uninstall = installServices(fake);
  try {
    for (const id of HOSTILE) {
      for (const [name, route] of [['book', bookRoute], ['import', importStatusRoute], ['text', textRoute]] as const) {
        const response = await route.GET(get(), idParams(id));
        assert.equal(response.status, 400, `${name} ${JSON.stringify(id)}`);
        assert.equal((await json<ApiError>(response)).error.code, 'invalid_request');
      }
    }
    assert.deepEqual(touched, []);
  } finally {
    uninstall();
  }
});

test('GET /api/books/:id/text: the normalised text as text/plain, and opening sets Reading and last_opened_at (D-029)', async () => {
  const h = harness();
  const bytes = Buffer.from('\ufeffFirst\r\nSecond\r\nكتاب\r\n', 'utf8');
  const { book_id } = await importViaRoute(h, 'story.txt', bytes);
  assert.equal(bookRow(h.db, book_id)?.reading_status, 'to_read');
  assert.equal(bookRow(h.db, book_id)?.last_opened_at, null);

  const response = await textRoute.GET(get(), idParams(book_id));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(await response.text(), 'First\nSecond\nكتاب\n');
  assert.equal(bookRow(h.db, book_id)?.reading_status, 'reading');
  const opened = bookRow(h.db, book_id)?.last_opened_at;
  assert.match(opened ?? '', /^\d{4}-\d\d-\d\dT/);

  // Opening again does not change a status the reader set themselves.
  h.db.prepare("UPDATE books SET reading_status = 'finished' WHERE id = ?").run(book_id);
  await (await textRoute.GET(get(), idParams(book_id))).text();
  assert.equal(bookRow(h.db, book_id)?.reading_status, 'finished');
  await h.close();
});

test('GET /api/books/:id/text: the original is hashed first, and a changed or missing file is 409 content_mismatch', async () => {
  const h = harness();
  const { book_id } = await importViaRoute(h, 'story.txt', Buffer.from('The original text.\n'));
  writeFileSync(bookOriginal(h.root, book_id), 'The original text?\n');
  const changed = await textRoute.GET(get(), idParams(book_id));
  assert.equal(changed.status, 409);
  assert.equal((await json<ApiError>(changed)).error.code, 'content_mismatch');
  assert.equal(bookRow(h.db, book_id)?.reading_status, 'to_read', 'a refused open changes nothing');
  assert.equal(bookRow(h.db, book_id)?.last_opened_at, null);

  writeFileSync(bookOriginal(h.root, book_id), 'The original text.\n');
  assert.equal((await textRoute.GET(get(), idParams(book_id))).status, 200, 'restored bytes open again');

  rmSync(bookOriginal(h.root, book_id));
  assert.equal((await textRoute.GET(get(), idParams(book_id))).status, 409, 'a missing original');
  writeFileSync(bookOriginal(h.root, book_id), 'The original text.\n');
  writeFileSync(preparedText(h.root, book_id), 'Too short');
  assert.equal((await textRoute.GET(get(), idParams(book_id))).status, 409, 'prepared text that does not match the stored length');
  await h.close();
});

test('GET /api/books/:id/text: a book that is not ready, or not there, is 404', async () => {
  const h = harness();
  const bad = await importViaRoute(h, 'bad.txt', Buffer.from('%PDF-1.7\n', 'latin1'));
  for (const id of [bad.book_id, ID]) {
    const response = await textRoute.GET(get(), idParams(id));
    assert.equal(response.status, 404);
    assert.equal((await json<ApiError>(response)).error.code, 'not_found');
  }
  await h.close();
});

test('routes without the runtime: a JSON 503, never a crash', async () => {
  for (const response of [await booksRoute.GET(get()), await bookRoute.GET(get(), idParams(ID)), await importStatusRoute.GET(get(), idParams(ID)), await textRoute.GET(get(), idParams(ID)), await importsRoute.POST(post(Buffer.from('x'), 'a.txt'))]) {
    assert.equal(response.status, 503);
    assert.equal((await json<ApiError>(response)).error.code, 'processing_failed');
  }
});

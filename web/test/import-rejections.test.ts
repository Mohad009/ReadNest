// The import behaviour of AC-001-4 (UPL-04/05/08, LOC-05/07; DES-0001: Behaviour 4, Worker, Data ownership I1 and I2, Interfaces,
// Failure and recovery), with the route handlers called as Next.js calls them and the real permission-restricted worker.
// The black-box acceptance tests of AC-001-4 first save a reading position (PUT /api/books/:id/progress, T-0004), so until that
// route exists this is the evidence of what the import does:
//   (1) a binary or non-UTF-8 file named .txt fails with a stable code;      (2) a file over the limit is 413 file_too_large;
//   (3) no partial book becomes ready;                                        (4) nothing is left under staging/ or work/;
//   (5) a rejected file is not a duplicate when it is imported again;        (6) the books imported before are unchanged.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, BookSummary, ImportAccepted, ImportStatus } from '../src/lib/contracts.ts';
import { TXT_MAX_BYTES, isRetryableFailure } from '../src/lib/contracts.ts';
import type { RunnerOptions } from '../src/lib/local/jobs.ts';
import { bookDir, bookOriginal, preparedManifest, preparedText } from '../src/lib/local/storage.ts';
import { runWorker, workerCommand } from '../src/lib/local/worker-process.ts';
import * as importsRoute from '../app/api/imports/route.ts';
import * as importStatusRoute from '../app/api/imports/[id]/route.ts';
import * as booksRoute from '../app/api/books/route.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import * as textRoute from '../app/api/books/[id]/text/route.ts';
import { failingMove, fakeWorker, quickTimeout } from './helpers/injection.ts';
import { bodyOf, count, entriesOf, filesUnder, fixture, makeHarness, sha256, type Harness, type HarnessOptions } from './helpers/library.ts';
import { ORIGIN, get, idParams, importViaRoute, json, post } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-rejections-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
async function withHarness(options: HarnessOptions, body: (h: Harness) => Promise<void>): Promise<void> {
  const h = makeHarness(scratch, `h${(sequence += 1)}`, { install: true, ...options });
  try {
    await body(h);
  } finally {
    await h.close();
  }
}

// ---- what the tests look at -------------------------------------------------------------------------------------------------

const listed = async (): Promise<BookSummary[]> => (await json<ApiSuccess<BookSummary[]>>(await booksRoute.GET(get(`${ORIGIN}/api/books?limit=100`)))).data;
const detailOf = async (id: string): Promise<BookDetail> => (await json<ApiSuccess<BookDetail>>(await bookRoute.GET(get(), idParams(id)))).data;
const statusOf = async (id: string): Promise<ImportStatus> => (await json<ApiSuccess<ImportStatus>>(await importStatusRoute.GET(get(), idParams(id)))).data;

/** The route of a book's text: for a book that is not ready it is a 404 not_found, and it must not change anything. */
async function assertNoText(id: string, why: string): Promise<void> {
  const response = await textRoute.GET(get(), idParams(id));
  assert.equal(response.status, 404, `${why}: its text is not served`);
  assert.equal((await json<ApiError>(response)).error.code, 'not_found', why);
}

/** What a client sees of one book, and what is stored for it: its rows and a digest of every file kept for it. */
async function snapshotOf(h: Harness, bookId: string) {
  const dir = bookDir(h.root, bookId);
  return {
    list: await listed(),
    detail: await detailOf(bookId),
    book: { ...(h.db.prepare('SELECT * FROM books WHERE id = ?').get(bookId) as object) },
    job: { ...(h.db.prepare('SELECT * FROM jobs WHERE book_id = ?').get(bookId) as object) },
    files: Object.fromEntries(filesUnder(dir).map((file) => [file, sha256(readFileSync(path.join(dir, file)))])),
  };
}

type Snapshot = Awaited<ReturnType<typeof snapshotOf>>;

/** One ready book that has been opened (Reading, last_opened_at), the reading activity this task has; saved positions are T-0004's. */
async function seedLibrary(h: Harness): Promise<{ bookId: string; before: Snapshot; snapshot: () => Promise<Snapshot> }> {
  const bytes = fixture('the-quiet-tide.txt');
  const { book_id: bookId } = await importViaRoute(h, 'the-quiet-tide.txt', bytes);
  assert.equal((await detailOf(bookId)).state, 'ready');
  const opened = await textRoute.GET(get(), idParams(bookId));
  assert.equal(opened.status, 200);
  assert.equal(await opened.text(), bytes.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n').normalize('NFC'));
  assert.equal((await detailOf(bookId)).reading_status, 'reading');
  const snapshot = (): Promise<Snapshot> => snapshotOf(h, bookId);
  const before = await snapshot();
  assert.deepEqual(
    before.list.map((book) => book.id),
    [bookId],
  );
  return { bookId, before, snapshot };
}

/**
 * I2 and I1 after an import has settled, as DES-0002 I9 revises I2: under staging/ only the original of each retryable failure
 * (keeps_original), each one a failed job with a retryable code; nothing under work/ (not even an empty folder); no disk reservation is
 * still held (LOC-05), books/ holds exactly the ready books, and each ready book has its original, its text and a manifest that
 * parses and agrees with the book's row.
 */
function assertSettled(h: Harness, readyIds: string[], why: string): void {
  const kept = h.db.prepare('SELECT id, state, error_code FROM jobs WHERE keeps_original = 1 ORDER BY id').all() as { id: string; state: string; error_code: string | null }[];
  for (const job of kept) assert.ok(job.state === 'failed' && isRetryableFailure(job.error_code), `${why}: job ${job.id} keeps its original only as a retryable failure`);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), kept.map((job) => job.id), `${why}: staging/ holds only the kept originals`);
  for (const job of kept) assert.deepEqual(entriesOf(path.join(h.root, 'staging', job.id)), ['original'], `${why}: a kept folder holds only the original`);
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), [], `${why}: nothing under work/`);
  const held = h.db.prepare("SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM jobs WHERE state IN ('queued', 'running')").get() as { bytes: number };
  assert.equal(held.bytes, 0, `${why}: no disk reservation is left held`);
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), [...readyIds].sort(), `${why}: books/ holds only the ready books`);
  const ready = h.db.prepare("SELECT id, content_hash, text_length FROM books WHERE state = 'ready' ORDER BY id").all() as { id: string; content_hash: string; text_length: number }[];
  assert.deepEqual(
    ready.map((row) => row.id),
    [...readyIds].sort(),
    `${why}: no book is ready but the expected ones`,
  );
  for (const row of ready) {
    assert.equal(sha256(readFileSync(bookOriginal(h.root, row.id))), row.content_hash, `${why}: the original of ${row.id} is the imported file`);
    const manifest = JSON.parse(readFileSync(preparedManifest(h.root, row.id), 'utf8')) as { content_version: string; text_length: number };
    assert.equal(manifest.content_version, row.content_hash, why);
    assert.equal(manifest.text_length, row.text_length, why);
    assert.equal(readFileSync(preparedText(h.root, row.id), 'utf8').length, row.text_length, why);
  }
}

// ---- (1), (3), (4), (6): the rejected files -----------------------------------------------------------------------------------

type Rejected = { why: string; filename: string; bytes: Buffer; code: string };

const REJECTED: Rejected[] = [
  {
    why: 'Latin-1 text (a lone 0xE9 is not valid UTF-8)',
    filename: 'secret-diary-latin1.txt',
    bytes: Buffer.concat([Buffer.from('Dear reader,\nwe met at the caf', 'latin1'), Buffer.from([0xe9]), Buffer.from(' by the harbour.\n', 'latin1')]),
    code: 'not_utf8',
  },
  {
    why: 'a UTF-8 sequence cut off at the end of the file',
    filename: 'secret-diary-cut-off.txt',
    bytes: Buffer.concat([Buffer.from('The price was 5 ', 'utf8'), Buffer.from([0xe2, 0x82])]),
    code: 'not_utf8',
  },
  {
    why: 'a PDF (%PDF signature)',
    filename: 'secret-diary-scan.txt',
    bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1'),
    code: 'binary_content',
  },
  {
    why: 'a ZIP container (PK\\x03\\x04 signature)',
    filename: 'secret-diary-archive.txt',
    bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetypeapplication/epub+zip', 'latin1')]),
    code: 'binary_content',
  },
  {
    why: 'NUL bytes in the first 8 KiB',
    filename: 'secret-diary-nul.txt',
    bytes: Buffer.concat([Buffer.from('Hello', 'utf8'), Buffer.from([0x00, 0x00]), Buffer.from(' world\n', 'utf8')]),
    code: 'binary_content',
  },
  { why: 'an empty file', filename: 'secret-diary-empty.txt', bytes: Buffer.alloc(0), code: 'empty_file' },
];

/** What the routes show of an import while the worker is looking at it. */
type View = { import_id: string; importState: string; bookState: string; listed: string[]; textStatus: number };

async function viewFromOutside(h: Harness): Promise<View> {
  const running = h.db.prepare("SELECT id AS import_id, book_id FROM jobs WHERE state = 'running'").get() as { import_id: string; book_id: string };
  return {
    import_id: running.import_id,
    importState: (await statusOf(running.import_id)).state,
    bookState: (await detailOf(running.book_id)).state,
    listed: (await listed()).map((book) => book.id),
    textStatus: (await textRoute.GET(get(), idParams(running.book_id))).status,
  };
}

test('import rejection (AC-001-4: 1, 3, 4, 6): a binary or non-UTF-8 file named .txt fails with its stable code, is never ready, and leaves nothing', async () => {
  const holder: { h?: Harness } = {};
  const views: View[] = [];
  const observe: Partial<RunnerOptions> = {
    runWorker: async (input) => {
      views.push(await viewFromOutside(holder.h!));
      return runWorker(input);
    },
  };
  await withHarness({ runner: observe }, async (h) => {
    holder.h = h;
    const seeded = await seedLibrary(h);

    for (const { why, filename, bytes, code } of REJECTED) {
      views.length = 0;
      // Validation is the worker's: the request itself is accepted, and the book is not ready.
      const response = await importsRoute.POST(post(bytes, filename, { 'Content-Length': String(bytes.length) }));
      assert.equal(response.status, 202, why);
      const accepted = (await json<ApiSuccess<ImportAccepted>>(response)).data;
      assert.equal(accepted.state, 'validating', `${why}: accepted, not ready`);
      await h.runner.idle();

      // While the worker looked at it the book was processing, not listed and not readable.
      assert.equal(views.length, 1, `${why}: the worker ran once`);
      assert.deepEqual(views[0], { import_id: accepted.import_id, importState: 'processing', bookState: 'processing', listed: [seeded.bookId], textStatus: 404 }, why);

      // Afterwards it is failed with the worker's code, and asking again gives the same answer.
      for (let ask = 1; ask <= 2; ask += 1) {
        const statusResponse = await importStatusRoute.GET(get(), idParams(accepted.import_id));
        const text = await statusResponse.text();
        assert.deepEqual((JSON.parse(text) as ApiSuccess<ImportStatus>).data, { import_id: accepted.import_id, book_id: accepted.book_id, state: 'failed', error_code: code }, `${why} (ask ${ask})`);
        assert.ok(!text.includes('secret-diary') && !text.includes(h.root), `${why}: the answer carries no file name or path`);
      }
      const detail = await detailOf(accepted.book_id);
      assert.equal(detail.state, 'failed', why);
      assert.equal(detail.error_code, code, why);
      assert.equal(detail.progress, null, why);
      await assertNoText(accepted.book_id, why);

      assert.deepEqual(await listed(), seeded.before.list, `${why}: the library still lists only the earlier book`);
      assertSettled(h, [seeded.bookId], why);
      assert.deepEqual(await seeded.snapshot(), seeded.before, `${why}: the earlier book is unchanged`);
    }

    assert.equal(count(h.db, 'books', "state = 'ready'"), 1);
    assert.ok(
      h.logs.every((line) => !line.includes('secret-diary') && !line.includes(h.root)),
      'the log carries no file name or path',
    );

    // Rejections wedge nothing: the next good file imports.
    const next = await importViaRoute(h, 'arabic-sample.txt', fixture('arabic-sample.txt'));
    assert.equal((await detailOf(next.book_id)).state, 'ready');
    assert.deepEqual(await seeded.snapshot(), { ...seeded.before, list: await listed() }, 'the earlier book is still unchanged');
    assertSettled(h, [seeded.bookId, next.book_id], 'after a good import');
  });
});

// ---- (2): over the size limit ------------------------------------------------------------------------------------------------

test('import rejection (AC-001-4: 2, 3, 4, 6): a file over the limit is 413 file_too_large, declared or streamed, and nothing is created or changed', async () => {
  await withHarness({}, async (h) => {
    const seeded = await seedLibrary(h);
    const before = { books: count(h.db, 'books'), jobs: count(h.db, 'jobs'), wakes: h.wakes.count };
    // Valid UTF-8 text one byte over the limit, so the only reason to refuse it is its size.
    const oversized = Buffer.alloc(TXT_MAX_BYTES + 1, 0x61);
    const requests: [string, () => Request][] = [
      ['a declared length over the limit', () => post(oversized, 'secret-diary-marker.txt', { 'Content-Length': String(oversized.length) })],
      ['no declared length, streamed in 1 MiB chunks', () => post(bodyOf(oversized, 1024 * 1024), 'secret-diary-marker.txt')],
    ];
    for (const [how, request] of requests) {
      const response = await importsRoute.POST(request());
      assert.equal(response.status, 413, how);
      assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
      assert.equal(response.headers.get('connection'), 'close', `${how}: the rest of the body is not waited for`);
      const text = await response.text();
      const body = JSON.parse(text) as ApiError;
      assert.equal(body.error.code, 'file_too_large', how);
      assert.equal(typeof body.error.message, 'string', how);
      assert.equal(typeof body.request_id, 'string', `${how}: the error carries request_id`);
      assert.ok(!text.includes('secret-diary-marker') && !text.includes(h.root), `${how}: the message carries no file name or path`);

      assert.deepEqual({ books: count(h.db, 'books'), jobs: count(h.db, 'jobs'), wakes: h.wakes.count }, before, `${how}: no book or job was created and the runner was not woken`);
      assert.deepEqual(await listed(), seeded.before.list, `${how}: no book was added`);
      assertSettled(h, [seeded.bookId], how);
      assert.deepEqual(await seeded.snapshot(), seeded.before, `${how}: the earlier book is unchanged`);
    }

    // The limit is a limit on size alone: the next ordinary file imports.
    const next = await importViaRoute(h, 'mixed-direction.txt', fixture('mixed-direction.txt'));
    assert.equal((await detailOf(next.book_id)).state, 'ready');
    assertSettled(h, [seeded.bookId, next.book_id], 'after a good import');
  });
});

// ---- (5): no false duplicate -------------------------------------------------------------------------------------------------

test('import rejection (AC-001-4: 5, 6): a rejected file imported again is a fresh attempt with the same code, never duplicate_of', async () => {
  await withHarness({}, async (h) => {
    const seeded = await seedLibrary(h);

    for (const { why, filename, bytes, code } of [REJECTED[0]!, REJECTED[2]!]) {
      const books: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const response = await importsRoute.POST(post(bytes, filename, { 'Content-Length': String(bytes.length) }));
        assert.equal(response.status, 202, `${why}, attempt ${attempt}: a new import, not a duplicate`);
        const body = (await json<ApiSuccess<ImportAccepted>>(response)).data;
        assert.ok(!('duplicate_of' in body), why);
        await h.runner.idle();
        assert.deepEqual(await statusOf(body.import_id), { import_id: body.import_id, book_id: body.book_id, state: 'failed', error_code: code }, `${why}, attempt ${attempt}`);
        // The failed row of the earlier attempt was replaced by this one (DES-0001, Risks: retry is import again).
        for (const earlier of books) assert.equal((await bookRoute.GET(get(), idParams(earlier))).status, 404, `${why}: the earlier failed attempt is gone`);
        books.push(body.book_id);
        assert.equal(count(h.db, 'books', `content_hash = '${sha256(bytes)}'`), 1, `${why}: one row for these bytes`);
        assertSettled(h, [seeded.bookId], `${why}, attempt ${attempt}`);
      }
      assert.equal(new Set(books).size, 3, `${why}: every attempt is its own book`);
    }
    assert.deepEqual(await seeded.snapshot(), seeded.before, 'the earlier book is unchanged');

    // The control: bytes that are a book in the library are still reported as that book, and create nothing.
    const copy = fixture('the-quiet-tide.txt');
    const again = await importsRoute.POST(post(copy, 'a-copy.txt', { 'Content-Length': String(copy.length) }));
    assert.equal(again.status, 200);
    assert.deepEqual((await json<ApiSuccess<unknown>>(again)).data, { duplicate_of: seeded.bookId });
    assertSettled(h, [seeded.bookId], 'after a true duplicate');
    assert.deepEqual(await seeded.snapshot(), seeded.before, 'the earlier book is unchanged by a duplicate');
  });
});

// ---- (3), (4), (6): the worker or the publish step breaks -----------------------------------------------------------------------

type Break = { why: string; code: string; runner?: () => Partial<RunnerOptions>; sql?: { arm: string; disarm: string } };

const BREAKS: Break[] = [
  { why: 'the worker crashes', code: 'processing_failed', runner: () => ({ workerCommand: fakeWorker('crash') }) },
  { why: 'the worker hangs past its wall clock', code: 'processing_timeout', runner: () => ({ workerCommand: fakeWorker('hang'), runWorker: quickTimeout(700) }) },
  { why: 'the worker writes a manifest that does not parse', code: 'processing_failed', runner: () => ({ workerCommand: fakeWorker('garbage-manifest') }) },
  { why: 'moving the prepared text fails', code: 'processing_failed', runner: () => ({ rename: failingMove(2) }) },
  { why: 'moving the original runs out of disk', code: 'disk_full', runner: () => ({ rename: failingMove(1, 'ENOSPC') }) },
  {
    why: 'the commit that publishes the book fails',
    code: 'processing_failed',
    sql: {
      arm: "CREATE TRIGGER refuse_ready BEFORE UPDATE OF state ON books WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END",
      disarm: 'DROP TRIGGER refuse_ready',
    },
  },
];

test('import rejection (AC-001-4: 3, 4, 6): when the worker or the publish step breaks, no partial book becomes ready and nothing is left', async () => {
  // The injected faults apply to the imports after the seed only, so the runner reads them from here.
  const armed: Partial<RunnerOptions> = {};
  const runner: Partial<RunnerOptions> = {
    workerCommand: (input) => (armed.workerCommand ?? workerCommand)(input),
    runWorker: (input) => (armed.runWorker ?? runWorker)(input),
    rename: (from, to) => (armed.rename ?? rename)(from, to),
  };
  await withHarness({ runner }, async (h) => {
    const seeded = await seedLibrary(h);

    for (const [index, { why, code, runner: faults, sql }] of BREAKS.entries()) {
      Object.assign(armed, { workerCommand: undefined, runWorker: undefined, rename: undefined }, faults?.());
      if (sql) h.db.exec(sql.arm);
      let accepted: ImportAccepted;
      try {
        accepted = await importViaRoute(h, 'secret-diary-breaks.txt', Buffer.from(`A book whose import breaks, number ${index}.\n`));
      } finally {
        if (sql) h.db.exec(sql.disarm);
      }

      assert.deepEqual(await statusOf(accepted.import_id), { import_id: accepted.import_id, book_id: accepted.book_id, state: 'failed', error_code: code }, why);
      assert.equal((await detailOf(accepted.book_id)).state, 'failed', why);
      await assertNoText(accepted.book_id, why);
      assert.deepEqual(await listed(), seeded.before.list, `${why}: the library still lists only the earlier book`);
      assertSettled(h, [seeded.bookId], why);
      assert.deepEqual(await seeded.snapshot(), seeded.before, `${why}: the earlier book is unchanged`);
    }

    Object.assign(armed, { workerCommand: undefined, runWorker: undefined, rename: undefined });
    const next = await importViaRoute(h, 'story.txt', Buffer.from('A story that imports fine.\n'));
    assert.equal((await detailOf(next.book_id)).state, 'ready', 'once the fault is gone the runner imports again');
    assertSettled(h, [seeded.bookId, next.book_id], 'after the faults');
  });
});

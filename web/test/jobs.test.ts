// The job runner (DES-0001, "Job runner"; invariants I1 and I2): a good import is published transactionally, a rejected one
// fails with its code, and every way a job can break (a crash, a kill, a timeout, hostile output, a failed move, a failed
// commit) leaves no book `ready`, no file under staging/ or work/, and no other book changed.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { TXT_NORMALISATION, isRetryableFailure } from '../src/lib/contracts.ts';
import { createJobRunner, reconcile, type RunnerOptions } from '../src/lib/local/jobs.ts';
import { bookDir, bookOriginal, preparedManifest, preparedText, stagingDir, workDir } from '../src/lib/local/storage.ts';
import { runWorker } from '../src/lib/local/worker-process.ts';
import { failingMove, fakeWorker as fake, quickTimeout } from './helpers/injection.ts';
import { bookRow, count, entriesOf, filesUnder, fixture, importBytes, jobRow, makeHarness, sha256, until, type Harness, type HarnessOptions } from './helpers/library.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-jobs-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options: HarnessOptions & { name?: string } = {}): Harness => makeHarness(scratch, options.name ?? `h${(sequence += 1)}`, options);

/** Nothing of the job is left under staging/ or work/, and books/ holds only `ready`. */
function assertClean(h: Harness, readyBookIds: string[] = []): void {
  // DES-0002 I9: staging/ holds exactly the originals of retryable failures (keeps_original), nothing else.
  const kept = (h.db.prepare('SELECT id, state, error_code FROM jobs WHERE keeps_original = 1 ORDER BY id').all() as { id: string; state: string; error_code: string | null }[]);
  for (const job of kept) assert.ok(job.state === 'failed' && isRetryableFailure(job.error_code), `job ${job.id} keeps its original only as a retryable failure (${job.state}, ${job.error_code})`);
  assert.deepEqual(filesUnder(path.join(h.root, 'staging')), kept.map((job) => path.join(job.id, 'original')), 'staging/ holds only the kept originals');
  assert.deepEqual(filesUnder(path.join(h.root, 'work')), [], 'no work file');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), kept.map((job) => job.id), 'no other staging folder');
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), [], 'no work folder');
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), [...readyBookIds].sort(), 'books/ holds only the ready books');
}

async function run(h: Harness, filename: string, bytes: Uint8Array) {
  const accepted = await importBytes(h, filename, bytes);
  await h.runner.idle();
  return accepted;
}

test('runner: a valid TXT import becomes ready, published transactionally, with its files in place (I1)', async () => {
  const seen: { book: string | undefined; job: string | undefined }[] = [];
  const holder: { h?: Harness } = {};
  const h = (holder.h = harness({
    runner: {
      runWorker: async (input) => {
        const row = holder.h!.db.prepare("SELECT books.state AS book, jobs.state AS job FROM jobs JOIN books ON books.id = jobs.book_id").get() as { book: string; job: string };
        seen.push({ ...row });
        return runWorker(input);
      },
    },
  }));
  const bytes = fixture('the-quiet-tide.txt');
  const { import_id, book_id } = await run(h, 'the-quiet-tide.txt', bytes);

  assert.deepEqual(seen, [{ book: 'processing', job: 'running' }], 'while the worker runs the book is processing and the job running');
  const book = bookRow(h.db, book_id);
  assert.equal(book?.state, 'ready');
  assert.equal(book?.error_code, null);
  assert.equal(book?.text_length, bytes.toString('utf8').replace(/\r\n?/g, '\n').length);
  const job = jobRow(h.db, import_id);
  assert.equal(job?.state, 'succeeded');
  assert.equal(job?.error_code, null);
  assert.equal(job?.attempts, 0);

  assert.deepEqual(readFileSync(bookOriginal(h.root, book_id)), bytes, 'the original is stored untouched');
  const manifest = JSON.parse(readFileSync(preparedManifest(h.root, book_id), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(manifest, { format: 'txt', schema_version: 1, normalisation: TXT_NORMALISATION, content_version: sha256(bytes), text_length: book?.text_length, title_guess: null });
  assert.equal(readFileSync(preparedText(h.root, book_id), 'utf8').length, book?.text_length);
  assert.deepEqual(filesUnder(bookDir(h.root, book_id)), ['original', path.join('prepared', 'manifest.json'), path.join('prepared', 'text.txt')]);
  assertClean(h, [book_id]);
  assert.equal(h.logs.length, 0, 'a good import logs nothing');
  await h.close();
});

test('runner: CRLF text is stored with LF and the BOM removed, and the original keeps its bytes', async () => {
  const h = harness();
  const bytes = Buffer.from('﻿line one\r\nline two\rcafé\n', 'utf8');
  const { book_id } = await run(h, 'crlf.txt', bytes);
  assert.equal(bookRow(h.db, book_id)?.state, 'ready');
  assert.equal(readFileSync(preparedText(h.root, book_id), 'utf8'), 'line one\nline two\ncafé\n');
  assert.deepEqual(readFileSync(bookOriginal(h.root, book_id)), bytes);
  await h.close();
});

test('runner: Arabic and mixed-direction text go through the real worker', async () => {
  const h = harness();
  for (const name of ['arabic-sample.txt', 'mixed-direction.txt']) {
    const { book_id } = await run(h, name, fixture(name));
    assert.equal(bookRow(h.db, book_id)?.state, 'ready', name);
  }
  assert.equal(count(h.db, 'books', "state = 'ready'"), 2);
  await h.close();
});

const REJECTIONS: { why: string; bytes: Buffer; code: string }[] = [
  { why: 'empty', bytes: Buffer.alloc(0), code: 'empty_file' },
  { why: 'a PDF', bytes: Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1'), code: 'binary_content' },
  { why: 'a ZIP', bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetype')]), code: 'binary_content' },
  { why: 'NUL bytes', bytes: Buffer.concat([Buffer.from('Hello'), Buffer.from([0, 0]), Buffer.from('world')]), code: 'binary_content' },
  { why: 'Latin-1', bytes: Buffer.concat([Buffer.from('the caf'), Buffer.from([0xe9]), Buffer.from(' by the sea')]), code: 'not_utf8' },
  { why: 'a cut-off sequence', bytes: Buffer.concat([Buffer.from('price 5 '), Buffer.from([0xe2, 0x82])]), code: 'not_utf8' },
];

test('runner: the real worker rejects what is not UTF-8 text, the book fails with a stable code, and nothing is left (I2)', async () => {
  const h = harness();
  const good = await run(h, 'good.txt', fixture('the-quiet-tide.txt'));
  const before = JSON.stringify(h.library.getBook(good.book_id));
  for (const { why, bytes, code } of REJECTIONS) {
    const { import_id, book_id } = await run(h, 'rejected.txt', bytes);
    const book = bookRow(h.db, book_id);
    assert.equal(book?.state, 'failed', why);
    assert.equal(book?.error_code, code, why);
    assert.equal(book?.text_length, null, why);
    assert.equal(jobRow(h.db, import_id)?.state, 'failed', why);
    assert.equal(jobRow(h.db, import_id)?.error_code, code, why);
    assert.equal(h.library.getImport(import_id)?.error_code, code, why);
    assert.deepEqual(h.library.listReady(100).books.map((entry) => entry.id), [good.book_id], `${why}: only the good book is listed`);
    assertClean(h, [good.book_id]);
    assert.equal(JSON.stringify(h.library.getBook(good.book_id)), before, `${why}: the earlier book is unchanged`);
  }
  assert.ok(h.logs.every((line) => !/rejected|good\.txt|secret/.test(line) && !line.includes(h.root)), 'the log carries no file name or path');
  await h.close();
});

const FAILURES: { mode: string; code: string; runner?: Partial<RunnerOptions> }[] = [
  { mode: 'crash', code: 'processing_failed' },
  { mode: 'die', code: 'processing_failed' },
  { mode: 'no-manifest', code: 'processing_failed' },
  { mode: 'garbage-manifest', code: 'processing_failed' },
  { mode: 'wrong-hash', code: 'processing_failed' },
  { mode: 'wrong-length', code: 'processing_failed' },
  { mode: 'extra-key', code: 'processing_failed' },
  { mode: 'unnormalised', code: 'processing_failed' },
  { mode: 'text-is-a-folder', code: 'processing_failed' },
  { mode: 'reject-unknown-code', code: 'processing_failed' },
  { mode: 'reject-garbage', code: 'processing_failed' },
  { mode: 'reject-no-file', code: 'processing_failed' },
  { mode: 'flood', code: 'processing_failed' },
  { mode: 'hang', code: 'processing_timeout', runner: { runWorker: quickTimeout(700) } },
];

test('runner: a crash, a kill, a timeout, hostile output or an output flood fails the job, and nothing is left (I2)', async () => {
  for (const { mode, code, runner } of FAILURES) {
    const h = harness({ runner: { workerCommand: fake(mode), ...runner } });
    const { import_id, book_id } = await run(h, 'a.txt', Buffer.from('Some text.\n'));
    assert.equal(bookRow(h.db, book_id)?.state, 'failed', mode);
    assert.equal(bookRow(h.db, book_id)?.error_code, code, mode);
    assert.equal(jobRow(h.db, import_id)?.state, 'failed', mode);
    assert.equal(jobRow(h.db, import_id)?.error_code, code, mode);
    assert.equal(count(h.db, 'books', "state = 'ready'"), 0, mode);
    // A retryable failure keeps its original for Retry or Discard; a rejection keeps nothing (DES-0002, Failure).
    assert.equal(jobRow(h.db, import_id)?.keeps_original, isRetryableFailure(code) ? 1 : 0, `${mode}: kept original`);
    assertClean(h);
    await h.close();
  }
});

test('runner: a worker that outlives its wall clock is killed', async () => {
  // The wall clock starts when the worker is spawned, and the test needs the worker to have started (it writes its pid) before the
  // clock runs out. A clock of 500 ms was shorter than a Node start-up on a loaded machine, so the worker was killed before it wrote
  // its pid and the test failed waiting for it. 5 s is far longer than any start-up and still ends the hanging worker.
  const h = harness({ runner: { workerCommand: fake('hang'), runWorker: quickTimeout(5_000) } });
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Some text.\n'));
  await until(() => existsSync(path.join(workDir(h.root, accepted.import_id), 'pid')), 'the worker to start');
  const pid = Number(readFileSync(path.join(workDir(h.root, accepted.import_id), 'pid'), 'utf8'));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.error_code, 'processing_timeout');
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the worker process is gone');
  await h.close();
});

test('runner: stopping kills the worker and leaves the job running; reconcile requeues it and the next start finishes it', async () => {
  const h = harness({ runner: { workerCommand: fake('hang') } });
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Some text.\n'));
  await until(() => existsSync(path.join(workDir(h.root, accepted.import_id), 'pid')), 'the worker to start');
  const pid = Number(readFileSync(path.join(workDir(h.root, accepted.import_id), 'pid'), 'utf8'));

  await h.runner.stop();
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the worker process was killed');
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'running', 'an interrupted job is not failed');
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'processing');
  assert.ok(existsSync(path.join(stagingDir(h.root, accepted.import_id), 'original')), 'its upload is kept for the next start');

  const report = await reconcile({ db: h.db, dataRoot: h.root });
  assert.deepEqual(report, { requeued: 1, failed: 0, foldersRemoved: 1 });
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'queued');
  assert.equal(jobRow(h.db, accepted.import_id)?.attempts, 1);
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'validating');
  assert.deepEqual(filesUnder(path.join(h.root, 'work')), [], 'the half-written output is gone');

  const second = createJobRunner({ db: h.db, dataRoot: h.root });
  second.wake();
  await second.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'succeeded');
  assert.equal(jobRow(h.db, accepted.import_id)?.attempts, 1, 'the interrupted attempt stays counted');
  assertClean(h, [accepted.book_id]);
  h.db.close();
});

test('runner: the worker is killed from outside mid-job, and the runner carries on with the next job', async () => {
  let started = 0;
  const h = harness({
    runner: {
      workerCommand: ({ format, original, workDir: work }) => fake(++started === 1 ? 'die' : 'ok')!({ format, original, workDir: work }),
    },
  });
  const first = await importBytes(h, 'first.txt', Buffer.from('First.\n'));
  const second = await importBytes(h, 'second.txt', Buffer.from('Second.\n'));
  await h.runner.idle();
  assert.equal(bookRow(h.db, first.book_id)?.error_code, 'processing_failed');
  assert.equal(bookRow(h.db, second.book_id)?.state, 'ready');
  assertClean(h, [second.book_id]);
  await h.close();
});

test('runner: a job is not retried forever, three interrupted starts fail it with processing_failed', async () => {
  const h = harness({ runner: { workerCommand: fake('hang') } });
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Some text.\n'));
  await h.runner.stop();
  // Pretend the job was running when the process died, three starts in a row.
  for (let start = 1; start <= 3; start += 1) {
    h.db.prepare("UPDATE jobs SET state = 'running' WHERE id = ?").run(accepted.import_id);
    h.db.prepare("UPDATE books SET state = 'processing' WHERE id = ?").run(accepted.book_id);
    const report = await reconcile({ db: h.db, dataRoot: h.root });
    assert.deepEqual([report.requeued, report.failed], start < 3 ? [1, 0] : [0, 1], `start ${start}`);
  }
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'failed');
  assert.equal(jobRow(h.db, accepted.import_id)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, accepted.import_id)?.attempts, 3);
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'failed');
  assert.equal(bookRow(h.db, accepted.book_id)?.error_code, 'processing_failed');
  assertClean(h);
  h.db.close();
});

test('runner: a failed move (each step) is processing_failed, leaves no ready book, and the earlier book is unchanged', async () => {
  for (const step of [1, 2, 3]) {
    const h = harness({ runner: { rename: failingMove(step) } });
    const { import_id, book_id } = await run(h, 'a.txt', fixture('the-quiet-tide.txt'));
    assert.equal(bookRow(h.db, book_id)?.state, 'failed', `step ${step}`);
    assert.equal(bookRow(h.db, book_id)?.error_code, 'processing_failed', `step ${step}`);
    assert.equal(jobRow(h.db, import_id)?.state, 'failed', `step ${step}`);
    assert.equal(count(h.db, 'books', "state = 'ready'"), 0);
    assert.equal(existsSync(bookDir(h.root, book_id)), false, `step ${step}: no half-moved books/<id>`);
    assertClean(h);
    await h.close();
  }
});

test('runner: a move that runs out of disk is disk_full', async () => {
  const h = harness({ runner: { rename: failingMove(2, 'ENOSPC') } });
  const { book_id } = await run(h, 'a.txt', fixture('the-quiet-tide.txt'));
  assert.equal(bookRow(h.db, book_id)?.error_code, 'disk_full');
  assertClean(h);
  await h.close();
});

test('runner: a failed move changes no other book (I2)', async () => {
  let calls = 0;
  const h = harness({
    runner: {
      rename: async (from, to) => {
        calls += 1;
        if (calls > 3) throw new Error('injected move failure');
        await rename(from, to);
      },
    },
  });
  const good = await run(h, 'good.txt', Buffer.from('A good book.\n'));
  const snapshot = JSON.stringify([h.library.getBook(good.book_id), filesUnder(bookDir(h.root, good.book_id))]);
  const bad = await run(h, 'bad.txt', Buffer.from('A book whose move fails.\n'));
  assert.equal(bookRow(h.db, bad.book_id)?.state, 'failed');
  assert.equal(JSON.stringify([h.library.getBook(good.book_id), filesUnder(bookDir(h.root, good.book_id))]), snapshot);
  assert.deepEqual(h.library.listReady(10).books.map((book) => book.id), [good.book_id]);
  assertClean(h, [good.book_id]);
  await h.close();
});

test('runner: a ready commit that fails rolls back, leaves the connection usable and cleans up', async () => {
  const h = harness();
  h.db.exec(`CREATE TRIGGER refuse_ready BEFORE UPDATE OF state ON books WHEN NEW.state = 'ready' BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END`);
  const { import_id, book_id } = await run(h, 'a.txt', fixture('the-quiet-tide.txt'));
  assert.equal(bookRow(h.db, book_id)?.state, 'failed');
  assert.equal(bookRow(h.db, book_id)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, import_id)?.state, 'failed', 'the job did not succeed without its book');
  assert.equal(h.db.isTransaction, false);
  assert.equal(existsSync(bookDir(h.root, book_id)), false, 'the files moved for the failed publish were removed');
  assertClean(h);

  h.db.exec('DROP TRIGGER refuse_ready');
  const again = await run(h, 'a.txt', fixture('the-quiet-tide.txt'));
  assert.equal(bookRow(h.db, again.book_id)?.state, 'ready', 'the same file imports fine afterwards');
  await h.close();
});

test('runner: a deferred constraint that fails at COMMIT is rolled back too, so the next job still runs', async () => {
  const h = harness();
  // A deferred foreign key is checked at COMMIT: succeeding the job inside the publish transaction fails there.
  h.db.exec(`
    CREATE TABLE audit (job_id TEXT NOT NULL REFERENCES missing_parent(id) DEFERRABLE INITIALLY DEFERRED) STRICT;
    CREATE TABLE missing_parent (id TEXT PRIMARY KEY) STRICT;
    CREATE TRIGGER audit_ready AFTER UPDATE OF state ON books WHEN NEW.state = 'ready' BEGIN INSERT INTO audit (job_id) VALUES (NEW.id); END;
  `);
  const first = await run(h, 'a.txt', Buffer.from('First.\n'));
  assert.equal(bookRow(h.db, first.book_id)?.state, 'failed');
  assert.equal(h.db.isTransaction, false, 'no transaction is left open');
  h.db.exec('DROP TRIGGER audit_ready');
  const second = await run(h, 'b.txt', Buffer.from('Second.\n'));
  assert.equal(bookRow(h.db, second.book_id)?.state, 'ready', 'the runner is not wedged');
  assertClean(h, [second.book_id]);
  await h.close();
});

test('runner: a staged file that has gone missing fails the job', async () => {
  const h = harness({ manualWake: true });
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Some text.\n'));
  rmSync(path.join(stagingDir(h.root, accepted.import_id), 'original'));
  h.runner.wake();
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.error_code, 'processing_failed');
  assertClean(h);
  await h.close();
});

test('runner: jobs run one at a time, oldest first', async () => {
  let running = 0;
  let peak = 0;
  const order: string[] = [];
  const h = harness({
    manualWake: true,
    runner: {
      runWorker: async (input) => {
        running += 1;
        peak = Math.max(peak, running);
        order.push(path.basename(path.dirname(input.command.args.at(-1)!)) === 'work' ? path.basename(input.command.args.at(-1)!) : '?');
        try {
          return await runWorker(input);
        } finally {
          running -= 1;
        }
      },
    },
  });
  const imports = [];
  for (const name of ['one', 'two', 'three', 'four']) imports.push(await importBytes(h, `${name}.txt`, Buffer.from(`${name}\n`)));
  h.runner.wake();
  h.runner.wake();
  await h.runner.idle();
  assert.equal(peak, 1);
  assert.deepEqual(order, imports.map((entry) => entry.import_id));
  assert.equal(count(h.db, 'books', "state = 'ready'"), 4);
  await h.close();
});

test('runner: an import accepted while the runner is busy is picked up without another wake', async () => {
  const h = harness();
  const first = await importBytes(h, 'first.txt', Buffer.from('First.\n'));
  const second = await importBytes(h, 'second.txt', Buffer.from('Second.\n'));
  await h.runner.idle();
  const third = await importBytes(h, 'third.txt', Buffer.from('Third.\n'));
  await h.runner.idle();
  for (const accepted of [first, second, third]) assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  await h.close();
});

test('runner: after stop it takes no more work', async () => {
  const h = harness({ manualWake: true });
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Some text.\n'));
  await h.runner.stop();
  h.runner.wake();
  await h.runner.idle();
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'queued');
  h.db.close();
});

test('runner: a rejected re-import of the same bytes is a fresh attempt with the same code (UPL-08)', async () => {
  const h = harness();
  const bytes = Buffer.from('%PDF-1.7\n', 'latin1');
  const first = await run(h, 'a.txt', bytes);
  const second = await run(h, 'a.txt', bytes);
  assert.notEqual(second.book_id, first.book_id);
  assert.equal(bookRow(h.db, first.book_id), undefined, 'the failed row is replaced');
  assert.equal(bookRow(h.db, second.book_id)?.error_code, 'binary_content');
  assert.equal(count(h.db, 'books'), 1);
  assertClean(h);
  await h.close();
});

test('runner: the real worker runs in a data folder whose path has spaces, a comma and non-ASCII letters', async () => {
  const h = harness({ name: 'a data folder, with spaces and éا' });
  const { book_id } = await run(h, 'story.txt', Buffer.from('Some text.\n'));
  assert.equal(bookRow(h.db, book_id)?.state, 'ready');
  assertClean(h, [book_id]);
  await h.close();
});

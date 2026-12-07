// Start-up reconcile (DES-0001, "Startup reconcile, before serving"): interrupted jobs are requeued or failed, folders with no
// live job are deleted, and books/<id> folders whose book is not ready are deleted. Ready books are never touched.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { MAX_ATTEMPTS, reconcile } from '../src/lib/local/jobs.ts';
import { startRuntime } from '../src/lib/local/runtime.ts';
import { bookDir, bookOriginal, preparedDir, stagedOriginal, stagingDir, workDir } from '../src/lib/local/storage.ts';
import { workerCommand } from '../src/lib/local/worker-process.ts';
import { PROFILE, bodyOf, bookRow, count, entriesOf, filesUnder, fixture, jobRow, makeHarness, until, type Harness } from './helpers/library.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-reconcile-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `h${(sequence += 1)}`, { manualWake: true });
let ids = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`;

type Seed = { book: string; job: string };

/** A book and its job in the given states, with a staged original, as the import request would leave them. */
function seed(h: Harness, { book = 'validating', job = 'queued', attempts = 0, files = true } = {}): Seed {
  const bookId = uuid();
  const jobId = uuid();
  h.db
    .prepare(
      `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
       VALUES (?, ?, 'txt', ?, 3, 'a.txt', 'A', ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(bookId, PROFILE, bookId.replaceAll('-', '').padEnd(64, '0'), book);
  h.db.prepare("INSERT INTO jobs (id, book_id, kind, state, attempts, reserved_bytes, created_at) VALUES (?, ?, 'prepare', ?, ?, 10, '2026-01-01T00:00:00.000Z')").run(jobId, bookId, job, attempts);
  if (files) {
    mkdirSync(stagingDir(h.root, jobId));
    writeFileSync(stagedOriginal(h.root, jobId), 'abc');
  }
  return { book: bookId, job: jobId };
}

function readyBook(h: Harness): string {
  const { book } = seed(h, { book: 'ready', job: 'succeeded', files: false });
  mkdirSync(preparedDir(h.root, book), { recursive: true });
  writeFileSync(bookOriginal(h.root, book), 'abc');
  writeFileSync(path.join(preparedDir(h.root, book), 'text.txt'), 'abc');
  return book;
}

test('reconcile: a job that was running goes back to queued with attempts + 1, and keeps its upload', async () => {
  const h = harness();
  const s = seed(h, { book: 'processing', job: 'running', attempts: 0 });
  mkdirSync(workDir(h.root, s.job));
  writeFileSync(path.join(workDir(h.root, s.job), 'text.txt'), 'partial');
  const report = await reconcile({ db: h.db, dataRoot: h.root });
  assert.deepEqual(report, { requeued: 1, failed: 0, foldersRemoved: 1 });
  assert.equal(jobRow(h.db, s.job)?.state, 'queued');
  assert.equal(jobRow(h.db, s.job)?.attempts, 1);
  assert.equal(bookRow(h.db, s.book)?.state, 'validating');
  assert.deepEqual(filesUnder(path.join(h.root, 'staging')), [path.join(s.job, 'original')]);
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), [], "the interrupted attempt's output is deleted");
  h.db.close();
});

test(`reconcile: after ${MAX_ATTEMPTS} interrupted attempts a job is failed with processing_failed and keeps its original for Retry (DES-0002)`, async () => {
  const h = harness();
  const last = seed(h, { book: 'processing', job: 'running', attempts: MAX_ATTEMPTS - 1 });
  const earlier = seed(h, { book: 'processing', job: 'running', attempts: MAX_ATTEMPTS - 2 });
  const report = await reconcile({ db: h.db, dataRoot: h.root });
  assert.deepEqual([report.requeued, report.failed], [1, 1]);
  assert.equal(jobRow(h.db, last.job)?.state, 'failed');
  assert.equal(jobRow(h.db, last.job)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, last.job)?.attempts, MAX_ATTEMPTS);
  assert.equal(bookRow(h.db, last.book)?.state, 'failed');
  assert.equal(bookRow(h.db, last.book)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, last.job)?.keeps_original, 1, 'a retryable failure keeps its original (DES-0002 overrides DES-0001 I2 here)');
  assert.equal(jobRow(h.db, earlier.job)?.state, 'queued');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), [last.job, earlier.job].sort(), 'the job that runs again and the kept original keep their uploads');
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), [], 'no work folder');
  h.db.close();
});

test("reconcile: Readnest's own staging and work folders with no live job are deleted, whatever they hold, and each is logged", async () => {
  const h = harness();
  const live = seed(h);
  const finished = seed(h, { book: 'ready', job: 'succeeded' });
  const failed = seed(h, { book: 'failed', job: 'failed' });
  const stray = uuid();
  mkdirSync(path.join(stagingDir(h.root, stray), 'deep'), { recursive: true });
  writeFileSync(path.join(stagingDir(h.root, stray), 'deep', 'original'), 'x');
  mkdirSync(workDir(h.root, live.job));
  mkdirSync(workDir(h.root, stray));

  const lines: string[] = [];
  const report = await reconcile({ db: h.db, dataRoot: h.root, log: (line) => lines.push(line) });
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), [live.job], 'a queued job keeps its upload; nothing else stays');
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), []);
  assert.equal(existsSync(stagingDir(h.root, finished.job)), false);
  assert.equal(existsSync(stagingDir(h.root, failed.job)), false);
  assert.equal(report.foldersRemoved, 5, 'staging: stray, finished, failed; work: live job and stray');
  for (const removed of [`staging/${stray}`, `staging/${finished.job}`, `staging/${failed.job}`, `work/${live.job}`, `work/${stray}`]) {
    assert.ok(lines.some((line) => line.includes(removed)), `${removed} is logged: ${lines.join(' | ')}`);
  }
  h.db.close();
});

test('reconcile: an entry whose name is not one of Readnest\'s IDs is never deleted, in staging, work or books', async () => {
  const h = harness();
  const stray = uuid();
  mkdirSync(stagingDir(h.root, stray));
  const others = [
    ['staging', 'not-a-job.tmp'],
    ['staging', 'draft.txt'],
    ['work', 'junk'],
    ['work', 'project'],
    ['books', 'my-novel.epub'],
    ['books', 'stray-folder'],
    ['books', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'], // Readnest names its folders in lower case
  ] as const;
  for (const [folder, name] of others) {
    const target = path.join(h.root, folder, name);
    if (name.includes('.')) writeFileSync(target, 'x');
    else {
      mkdirSync(target);
      writeFileSync(path.join(target, 'inside.txt'), 'x');
    }
  }
  // A file or link that merely has a UUID for a name is not a folder Readnest made.
  writeFileSync(path.join(h.root, 'work', uuid()), 'x');

  const lines: string[] = [];
  const before = filesUnder(h.root);
  const report = await reconcile({ db: h.db, dataRoot: h.root, log: (line) => lines.push(line) });
  assert.deepEqual(report, { requeued: 0, failed: 0, foldersRemoved: 1 }, 'only its own leftover');
  assert.equal(existsSync(stagingDir(h.root, stray)), false);
  assert.deepEqual(filesUnder(h.root), before, 'every file is still there');
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes(`staging/${stray}`));
  h.db.close();
});

test('reconcile: a books/<id> folder whose book is not ready is deleted, a ready one is not', async () => {
  const h = harness();
  const ready = readyBook(h);
  const readyFiles = filesUnder(bookDir(h.root, ready));
  const failed = seed(h, { book: 'failed', job: 'failed', files: false });
  const processing = seed(h, { book: 'processing', job: 'running', files: false });
  const halfMoved = seed(h, { book: 'validating', job: 'queued', files: false });
  for (const id of [failed.book, processing.book, halfMoved.book, uuid()]) {
    mkdirSync(preparedDir(h.root, id), { recursive: true });
    writeFileSync(bookOriginal(h.root, id), 'abc');
  }
  mkdirSync(path.join(h.root, 'books', 'stray-folder'));

  await reconcile({ db: h.db, dataRoot: h.root });
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), [ready, 'stray-folder'].sort(), 'its own non-ready folders go; a folder with another name is not Readnest\'s');
  assert.deepEqual(filesUnder(bookDir(h.root, ready)), readyFiles, 'the ready book is untouched');
  assert.equal(bookRow(h.db, ready)?.state, 'ready');
  h.db.close();
});

test('reconcile: a book still in flight with no job to finish it is failed', async () => {
  const h = harness();
  const orphan = seed(h, { book: 'validating', job: 'failed', files: false });
  h.db.prepare('DELETE FROM jobs WHERE id = ?').run(orphan.job);
  const importing = seed(h, { book: 'importing', job: 'succeeded', files: false });
  h.db.prepare('DELETE FROM jobs WHERE id = ?').run(importing.job);
  const report = await reconcile({ db: h.db, dataRoot: h.root });
  assert.equal(report.failed, 2);
  for (const book of [orphan.book, importing.book]) {
    assert.equal(bookRow(h.db, book)?.state, 'failed');
    assert.equal(bookRow(h.db, book)?.error_code, 'processing_failed');
  }
  h.db.close();
});

test('reconcile: ready, failed and canceled books and finished jobs are left as they are, and a second run changes nothing', async () => {
  const h = harness();
  readyBook(h);
  seed(h, { book: 'failed', job: 'failed', files: false });
  seed(h, { book: 'canceled', job: 'canceled', files: false });
  seed(h, { book: 'validating', job: 'queued' });
  const dump = () => JSON.stringify([h.db.prepare('SELECT * FROM books ORDER BY id').all(), h.db.prepare('SELECT * FROM jobs ORDER BY id').all(), filesUnder(h.root).filter((f) => !/library\.sqlite/.test(f))]);
  await reconcile({ db: h.db, dataRoot: h.root });
  const once = dump();
  assert.deepEqual(await reconcile({ db: h.db, dataRoot: h.root }), { requeued: 0, failed: 0, foldersRemoved: 0 });
  assert.equal(dump(), once);
  assert.equal(count(h.db, 'books'), 4);
  h.db.close();
});

test('restart: a job interrupted by a stop is finished by the next runtime on the same folder', async () => {
  const dir = mkdtempSync(path.join(scratch, 'restart-'));
  const env = { READNEST_PORT: '0', READNEST_DATA_DIR: dir };
  const createApp = async () => ({ handle: (_req: unknown, res: { end(): void }) => res.end() });

  // First run: the worker is a process that never finishes, so the stop interrupts the job mid-way.
  const hang = path.join(import.meta.dirname, 'helpers', 'fake-worker.ts');
  const first = await startRuntime({
    env,
    createApp,
    overrides: {
      runner: {
        workerCommand: ({ original, workDir: work }) => ({ ...workerCommand({ format: 'txt', original, workDir: work }), command: process.execPath, args: [hang, 'hang', original, work] }),
      },
    },
  });
  const bytes = fixture('the-quiet-tide.txt');
  const outcome = await first.services.imports.accept({ filename: encodeURIComponent('the-quiet-tide.txt'), contentLength: bytes.length, body: bodyOf(bytes) });
  assert.equal(outcome.kind, 'accepted');
  if (outcome.kind !== 'accepted') return;
  await until(() => existsSync(path.join(workDir(dir, outcome.data.import_id), 'pid')), 'the worker to start');
  await first.stop();

  // Second run: reconcile requeues it before serving, and the real worker finishes it.
  const second = await startRuntime({ env, createApp });
  try {
    await until(() => bookRow(second.db, outcome.data.book_id)?.state === 'ready', 'the requeued job to finish');
    assert.equal(jobRow(second.db, outcome.data.import_id)?.attempts, 1);
    assert.equal(jobRow(second.db, outcome.data.import_id)?.state, 'succeeded');
    // The book is ready as soon as its commit is done; the job's empty staging and work folders are deleted just after it.
    await until(() => entriesOf(path.join(dir, 'staging')).length === 0 && entriesOf(path.join(dir, 'work')).length === 0, 'the folders of the finished job to be deleted');
    assert.deepEqual(entriesOf(path.join(dir, 'staging')), []);
    assert.deepEqual(entriesOf(path.join(dir, 'work')), []);
    assert.deepEqual(entriesOf(path.join(dir, 'books')), [outcome.data.book_id]);
  } finally {
    await second.stop();
  }
});

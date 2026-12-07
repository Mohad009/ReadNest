// Cancel, retry and Discard (DES-0002, Behaviour 2, Interfaces, Failure; I9), and migration 5. A retryable failure keeps its
// staged original and its reservation until Retry, Discard or a re-import; a cancel and the job's own end race in one transaction.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { RunnerOptions } from '../src/lib/local/jobs.ts';
import { MIGRATIONS, migrate, userVersion } from '../src/lib/local/migrations.ts';
import { reservationFor } from '../src/lib/local/imports.ts';
import { preparedDir, stagedOriginal, stagingDir, workDir } from '../src/lib/local/storage.ts';
import { failingMove, fakeWorker as fake } from './helpers/injection.ts';
import { STORED_TYPES, trickyEpub } from './helpers/tricky-epub.ts';
import { bookRow, count, entriesOf, importBytes, jobRow, makeHarness, until, type HarnessOptions } from './helpers/library.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-control-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
let n = 0;
const harness = (options: HarnessOptions = {}) => makeHarness(scratch, `h${(n += 1)}`, options);

/** A worker whose mode can be switched between imports. */
function switchable(initial: string) {
  let mode = initial;
  const workerCommand: RunnerOptions['workerCommand'] = (input) => fake(mode)!(input);
  return { workerCommand, set: (next: string) => (mode = next) };
}

test('cancel: a queued import becomes canceled and its folders go; a running one is killed and cleaned up', async () => {
  const worker = switchable('hang');
  const h = harness({ runner: { workerCommand: worker.workerCommand } });
  const running = await importBytes(h, 'a.txt', Buffer.from('First.\n'));
  await until(() => existsSync(path.join(workDir(h.root, running.import_id), 'pid')), 'the worker to start');
  const queued = await importBytes(h, 'b.txt', Buffer.from('Second.\n'));
  assert.equal(jobRow(h.db, queued.import_id)?.state, 'queued');

  assert.equal(await h.runner.cancel(queued.import_id), 'canceled');
  assert.equal(jobRow(h.db, queued.import_id)?.state, 'canceled');
  assert.equal(bookRow(h.db, queued.book_id)?.state, 'canceled');
  assert.equal(existsSync(stagingDir(h.root, queued.import_id)), false);

  assert.equal(await h.runner.cancel(running.import_id), 'canceled');
  await h.runner.idle();
  assert.equal(jobRow(h.db, running.import_id)?.state, 'canceled');
  assert.equal(bookRow(h.db, running.book_id)?.state, 'canceled');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), []);
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), []);
  assert.equal(await h.runner.cancel(running.import_id), 'not_cancelable', 'a canceled import cannot be cancelled again');
  await h.close();
});

test('cancel: a ready or rejected import is not cancelable, and an unknown one is not found', async () => {
  // The real worker: a valid text, and bytes that are not text at all (a rejection of the file, not a retryable failure).
  const h = harness();
  const ready = await importBytes(h, 'a.txt', Buffer.from('Fine.\n'));
  await h.runner.idle();
  const rejected = await importBytes(h, 'b.txt', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
  await h.runner.idle();
  assert.equal(bookRow(h.db, rejected.book_id)?.error_code, 'binary_content');
  assert.equal(jobRow(h.db, rejected.import_id)?.keeps_original, 0, 'a rejection keeps nothing');
  assert.equal(await h.runner.cancel(rejected.import_id), 'not_cancelable');
  assert.equal(await h.runner.retry(rejected.import_id), 'not_retryable');
  assert.equal(await h.runner.cancel(ready.import_id), 'not_cancelable');
  assert.equal(await h.runner.cancel('99999999-9999-4999-8999-999999999999'), 'not_found');
  assert.equal(await h.runner.retry(ready.import_id), 'not_retryable');
  await h.close();
});

test('retry: a retryable failure keeps its original and reservation; Retry requeues it with fresh attempts and it becomes ready once', async () => {
  const worker = switchable('crash');
  const h = harness({ runner: { workerCommand: worker.workerCommand } });
  const bytes = Buffer.from('A book that fails once.\n');
  const accepted = await importBytes(h, 'a.txt', bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, accepted.import_id)?.keeps_original, 1);
  assert.equal(existsSync(stagedOriginal(h.root, accepted.import_id)), true, 'the original is kept');
  assert.deepEqual(entriesOf(path.join(h.root, 'work')), [], 'the work folder is not');

  h.db.prepare('UPDATE jobs SET attempts = 3 WHERE id = ?').run(accepted.import_id);
  worker.set('ok');
  assert.equal(await h.runner.retry(accepted.import_id), 'queued');
  assert.equal(jobRow(h.db, accepted.import_id)?.attempts, 0, 'a manual retry gets a fresh set of attempts');
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  assert.equal(jobRow(h.db, accepted.import_id)?.keeps_original, 0);
  assert.equal(count(h.db, 'books'), 1, 'no duplicate');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.equal(await h.runner.retry(accepted.import_id), 'not_retryable', 'a ready import is not retryable');
  await h.close();
});

test('discard: cancel on a retryable failure removes the kept original and releases its reservation', async () => {
  const bytes = Buffer.from('A book whose kept original is in the way.\n');
  const reserved = reservationFor(bytes.length);
  let free = 0;
  const worker = switchable('crash');
  const h = harness({ runner: { workerCommand: worker.workerCommand }, freeBytes: async () => free });
  free = 10 * 1024 * 1024 * 1024;
  const failed = await importBytes(h, 'a.txt', bytes);
  await h.runner.idle();
  assert.equal(jobRow(h.db, failed.import_id)?.keeps_original, 1);

  // Just enough free space for one more import if, and only if, the kept original's reservation is released.
  const headroom = 100 * 1024 * 1024;
  const next = Buffer.from('Another.\n');
  free = reserved + reservationFor(next.length) + headroom - 1;
  const refused = await h.imports.accept({ filename: encodeURIComponent('b.txt'), contentLength: next.length, body: new Blob([next]).stream() });
  assert.deepEqual(refused, { kind: 'refused', status: 507, code: 'disk_full' }, 'the kept original stays reserved');

  assert.equal(await h.runner.cancel(failed.import_id), 'canceled');
  assert.equal(jobRow(h.db, failed.import_id)?.state, 'canceled');
  assert.equal(jobRow(h.db, failed.import_id)?.keeps_original, 0);
  assert.equal(bookRow(h.db, failed.book_id)?.state, 'canceled');
  assert.equal(existsSync(stagingDir(h.root, failed.import_id)), false, 'Discard removes the original');
  assert.equal(await h.runner.retry(failed.import_id), 'not_retryable', 'a discarded import cannot be retried');

  worker.set('ok');
  const accepted = await h.imports.accept({ filename: encodeURIComponent('b.txt'), contentLength: next.length, body: new Blob([next]).stream() });
  assert.equal(accepted.kind, 'accepted', 'its reservation is released');
  await h.close();
});

test('re-import: importing the same file again replaces a retryable failure and removes its kept original', async () => {
  const worker = switchable('crash');
  const h = harness({ runner: { workerCommand: worker.workerCommand } });
  const bytes = Buffer.from('The same bytes twice.\n');
  const first = await importBytes(h, 'a.txt', bytes);
  await h.runner.idle();
  assert.equal(existsSync(stagedOriginal(h.root, first.import_id)), true);
  worker.set('ok');
  const second = await importBytes(h, 'a.txt', bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, second.book_id)?.state, 'ready');
  assert.equal(bookRow(h.db, first.book_id), undefined, 'the failed book is replaced');
  assert.equal(existsSync(stagingDir(h.root, first.import_id)), false, 'and its kept original is gone');
  await h.close();
});

test('cancel race: a cancel that commits while the job is publishing wins, and the job discards its output', async () => {
  const race: { cancel?: (id: string) => Promise<string>; jobId: string } = { jobId: '' };
  let calls = 0;
  const raceMove: RunnerOptions['rename'] = async (from, to) => {
    calls += 1;
    if (calls === 1) assert.equal(await race.cancel?.(race.jobId), 'canceled', 'the cancel commits mid-publish');
    await rename(from, to);
  };
  const h = harness({ runner: { workerCommand: fake('ok'), rename: raceMove }, manualWake: true });
  race.cancel = (id) => h.runner.cancel(id);
  const accepted = await importBytes(h, 'a.txt', Buffer.from('Racing.\n'));
  race.jobId = accepted.import_id;
  h.runner.wake();
  await h.runner.idle();
  assert.equal(jobRow(h.db, accepted.import_id)?.state, 'canceled');
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'canceled', 'no ready commit after the cancel');
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), [], 'the half-published book is removed');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  await h.close();
});

test('migration 5: an M-0001 library keeps its books, jobs and positions; foreign keys still hold and are back on', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, MIGRATIONS.slice(0, 4));
  db.prepare("INSERT INTO profiles (id, created_at) VALUES ('p', '2026-01-01T00:00:00.000Z')").run();
  db.prepare(
    "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, text_length, added_at) VALUES ('b', 'p', 'txt', ?, 3, 'a.txt', 'A', 'ready', 3, '2026-01-01T00:00:00.000Z')",
  ).run('a'.repeat(64));
  db.prepare("INSERT INTO jobs (id, book_id, kind, state, reserved_bytes, created_at) VALUES ('j', 'b', 'prepare', 'succeeded', 10, '2026-01-01T00:00:00.000Z')").run();
  db.prepare("INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES ('b', '{}', 2, '2026-01-01T00:00:00.000Z')").run();

  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 5)), { from: 4, to: 5 });
  assert.equal(userVersion(db), 5);
  const book = db.prepare('SELECT format, source_title, text_length, has_cover, direction_override, direction_revision, source_author FROM books').get();
  assert.deepEqual({ ...book }, { format: 'txt', source_title: 'A', text_length: 3, has_cover: 0, direction_override: null, direction_revision: 0, source_author: null });
  assert.equal(count(db, 'jobs'), 1, 'the job survived the rebuild of books');
  assert.equal(count(db, 'reading_state'), 1, 'the position survived it too');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1, 'foreign keys are back on');
  db.prepare("DELETE FROM books WHERE id = 'b'").run();
  assert.equal(count(db, 'jobs'), 0, 'jobs still go with their book');
  assert.equal(count(db, 'reading_state'), 0, 'and so do positions');
  db.close();
});

test('the real worker and runner publish only sanitised files with allow-listed types, whatever the package declares (R1-F1)', async () => {
  const h = harness();
  const accepted = await importBytes(h, 'tricky.epub', trickyEpub());
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready', `the book is ready (${bookRow(h.db, accepted.book_id)?.error_code})`);
  const rows = h.db.prepare('SELECT href, file_key, media_type FROM book_resources WHERE book_id = ?').all(accepted.book_id) as { href: string; file_key: string; media_type: string }[];
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.match(row.media_type, STORED_TYPES, `${row.href}: ${row.media_type}`);
    const text = readFileSync(path.join(preparedDir(h.root, accepted.book_id), 'r', row.file_key), 'utf8');
    for (const banned of ['<script', 'h:script', 'onclick', 'onload', 'alert(']) assert.ok(!text.includes(banned), `${row.href} holds ${banned}`);
  }
  await h.close();
});

test('a retryable failure after the original has moved into books/ moves it back, so Retry works (R1-F3)', async () => {
  const h = harness({ runner: { rename: failingMove(2) } }); // move 1: the original; move 2: the work folder into prepared/
  const accepted = await importBytes(h, 'the-lantern-walk.epub', readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'epub', 'the-lantern-walk.epub')));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.error_code, 'processing_failed');
  assert.equal(jobRow(h.db, accepted.import_id)?.keeps_original, 1, 'the original went back to staging');
  assert.equal(existsSync(stagedOriginal(h.root, accepted.import_id)), true);
  assert.deepEqual(entriesOf(path.join(h.root, 'books')), [], 'no half-published book');
  assert.equal(await h.runner.retry(accepted.import_id), 'queued');
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  await h.close();
});

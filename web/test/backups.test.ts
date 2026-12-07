// Full backups (DES-0005: Behaviour 4; Data ownership, Archive format version 1, migration 8 and the backup lifecycle; Interfaces,
// POST /api/backups, GET /api/archive-jobs/current, GET /api/backups/:id/file and POST /api/archive-jobs/:id/cancel; Failure;
// I27 and I31). The books are real imports; the archive is read back with a plain tar reader.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ArchiveJob, CurrentArchiveJobs, TextRange } from '../src/lib/contracts.ts';
import {
  BACKUP_KEEP_MS,
  LIBRARY_ENTRY,
  MANIFEST_ENTRY,
  backupFileName,
  originalEntry,
  type ArchiveJobOutcome,
  type LibraryJsonV1,
  type ManifestV1,
} from '../src/lib/local/backups.ts';
import { archiveDir, backupFile, bookOriginal, preparedText } from '../src/lib/local/storage.ts';
import * as backupsRoute from '../app/api/backups/route.ts';
import * as currentRoute from '../app/api/archive-jobs/current/route.ts';
import * as cancelRoute from '../app/api/archive-jobs/[id]/cancel/route.ts';
import { bookRow, fixture, importBytes, makeHarness, sha256, type Harness, type HarnessOptions } from './helpers/library.ts';
import { idParams, json, ORIGIN } from './helpers/routes.ts';
import { readTar } from './helpers/tar.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-backups-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options: HarnessOptions = {}): Harness => makeHarness(scratch, `b${(sequence += 1)}`, { install: true, ...options });

let operation = 0;
const opId = (): string => `backup-op-${String((operation += 1)).padStart(6, '0')}`;
const TAB = 'tab-aaaaaaaa';

async function readyTxt(h: Harness, name: string): Promise<{ id: string; bytes: Buffer; hash: string; text: string }> {
  const bytes = fixture(name);
  const accepted = await importBytes(h, name, bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return { id: accepted.book_id, bytes, hash: sha256(bytes), text: readFileSync(preparedText(h.root, accepted.book_id), 'utf8') };
}

function txtRange(book: { hash: string; text: string }, start: number, end: number): TextRange {
  const quote = { exact: book.text.slice(start, end), prefix: book.text.slice(Math.max(0, start - 64), start), suffix: book.text.slice(end, end + 64) };
  return { format: 'txt', schema_version: 1, content_version: book.hash, range: { start, end }, quote };
}

const saved = (outcome: ArchiveJobOutcome): ArchiveJob => {
  assert.ok(outcome.kind === 'saved' || outcome.kind === 'replayed', JSON.stringify(outcome));
  return outcome.data;
};

async function startBackup(h: Harness): Promise<ArchiveJob> {
  return saved(await h.backups.start({ operation_id: opId() }));
}

const jobRow = (h: Harness, id: string) =>
  h.db.prepare('SELECT state, attempts, error_code, error_detail, byte_size, expires_at FROM archive_jobs WHERE id = ?').get(id) as
    | { state: string; attempts: number; error_code: string | null; error_detail: string | null; byte_size: number | null; expires_at: string | null }
    | undefined;

/** Serves GET /api/backups/:id/file as the runtime does, on a loopback port. */
async function fileServer(h: Harness): Promise<{ url: (id: string) => string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const match = /^\/api\/backups\/([^/]+)\/file$/.exec(req.url ?? '');
    h.backups.serveFile(req, res, match?.[1] ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: (id) => `http://127.0.0.1:${port}/api/backups/${id}/file`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('backup: the archive holds the manifest, library.json and every original, with the hashes of the library (I27)', async () => {
  const h = harness();
  try {
    const tide = await readyTxt(h, 'the-quiet-tide.txt');
    const arabic = await readyTxt(h, 'arabic-sample.txt');
    // A position, a live and a deleted bookmark, a highlight with a note, a collection with one member, and the preferences.
    const locator = { format: 'txt', schema_version: 1, content_version: tide.hash, position: { text_offset: 40 } };
    assert.equal(h.progress.save(tide.id, { operation_id: opId(), expected_revision: 0, reading_locator: locator }).kind, 'saved');
    assert.equal(h.bookmarks.create(tide.id, { operation_id: opId(), tab_id: TAB, locator, label: 'Kept mark' }).kind, 'created');
    const gone = h.bookmarks.create(tide.id, { operation_id: opId(), tab_id: TAB, locator: { ...locator, position: { text_offset: 80 } }, label: 'Gone mark' });
    assert.equal(gone.kind, 'created');
    assert.equal(h.bookmarks.remove((gone as { data: { id: string } }).data.id, { operation_id: opId(), expected_revision: 1, tab_id: TAB }).kind, 'saved');
    assert.equal(h.annotations.create(arabic.id, { operation_id: opId(), tab_id: TAB, range: txtRange(arabic, 0, 5), color: 'green', note: 'A note' }).kind, 'created');
    const shelf = h.collections.create({ operation_id: opId(), name: 'Shelf' });
    assert.equal(shelf.kind, 'saved');
    const shelfId = (shelf as { data: { id: string } }).data.id;
    assert.equal(h.collections.setMember(shelfId, arabic.id, true, { operation_id: opId() }).kind, 'saved');
    assert.equal(h.preferences.save({ operation_id: opId(), expected_revision: 0, library_view: 'list' }).kind, 'saved');
    // A failed import is not part of the library.
    const failed = await importBytes(h, 'binary.txt', Buffer.from([0, 1, 2, 0, 0, 0, 3, 0]));
    await h.runner.idle();
    assert.notEqual(bookRow(h.db, failed.book_id)?.state, 'ready');

    const job = await startBackup(h);
    assert.equal(job.kind, 'backup');
    assert.equal(job.state, 'queued');
    await h.backups.idle();
    const row = jobRow(h, job.id);
    assert.equal(row?.state, 'ready');
    const archive = readFileSync(backupFile(h.root, job.id));
    assert.equal(row?.byte_size, archive.length);
    assert.equal(Date.parse(row?.expires_at ?? '') - Date.now() <= BACKUP_KEEP_MS, true);

    const entries = readTar(archive);
    assert.deepEqual(entries.map((entry) => entry.name), [MANIFEST_ENTRY, LIBRARY_ENTRY, originalEntry(tide.hash), originalEntry(arabic.hash)]);
    for (const entry of entries) {
      assert.equal(entry.typeflag, '0', `${entry.name} is a regular file`);
      assert.equal(entry.magic, 'ustar\0');
    }
    const manifest = JSON.parse(entries[0].bytes.toString('utf8')) as ManifestV1;
    assert.equal(manifest.format, 'readnest-backup');
    assert.equal(manifest.format_version, 1);
    assert.equal(manifest.app_version, '0.0.0-test');
    assert.equal(manifest.schema_version, 8);
    assert.equal(manifest.processing_version, 1);
    assert.deepEqual(manifest.locator_schema_versions, { txt: 1, epub: 1, pdf: 1 });
    assert.equal(manifest.book_count, 2);
    assert.deepEqual(manifest.library, { path: LIBRARY_ENTRY, byte_size: entries[1].size, sha256: sha256(entries[1].bytes) });
    assert.deepEqual(manifest.originals, [
      { sha256: tide.hash, byte_size: tide.bytes.length, format: 'txt' },
      { sha256: arabic.hash, byte_size: arabic.bytes.length, format: 'txt' },
    ]);
    // The originals are the library's, byte for byte.
    assert.ok(entries[2].bytes.equals(tide.bytes));
    assert.ok(entries[3].bytes.equals(arabic.bytes));

    const library = JSON.parse(entries[1].bytes.toString('utf8')) as LibraryJsonV1;
    assert.deepEqual(library.books.map((book) => [book.id, book.content_hash, book.source_filename]), [
      ['b1', tide.hash, 'the-quiet-tide.txt'],
      ['b2', arabic.hash, 'arabic-sample.txt'],
    ]);
    assert.deepEqual(library.reading_state.map((state) => [state.book, state.locator]), [['b1', locator]]);
    assert.deepEqual(library.bookmarks.map((mark) => [mark.book, mark.label]), [['b1', 'Kept mark']], 'a deleted bookmark is not in a backup');
    assert.deepEqual(library.annotations.map((note) => [note.book, note.color, note.note, (note.range as TextRange).quote.exact]), [['b2', 'green', 'A note', arabic.text.slice(0, 5)]]);
    assert.deepEqual(library.collections.map((collection) => [collection.id, collection.name]), [['c1', 'Shelf']]);
    assert.deepEqual(library.collection_books.map((member) => [member.collection, member.book]), [['c1', 'b2']]);
    assert.equal(library.preferences?.library_view, 'list');

    // Nothing that grants or proves access, and no internal ID, is in it.
    const all = archive.toString('latin1');
    for (const forbidden of [tide.id, arabic.id, shelfId, failed.book_id, job.id, 'operation_id', 'token_hash', 'session', 'launch', 'grant', 'tab-aaaaaaaa', 'deleted_at', h.root]) {
      assert.equal(all.includes(forbidden), false, `the archive holds no ${forbidden}`);
    }
  } finally {
    await h.close();
  }
});

test('backup: an empty library makes a valid archive with no books', async () => {
  const h = harness();
  try {
    const job = await startBackup(h);
    await h.backups.idle();
    const entries = readTar(readFileSync(backupFile(h.root, job.id)));
    assert.deepEqual(entries.map((entry) => entry.name), [MANIFEST_ENTRY, LIBRARY_ENTRY]);
    const library = JSON.parse(entries[1].bytes.toString('utf8')) as LibraryJsonV1;
    assert.deepEqual(library, { books: [], reading_state: [], bookmarks: [], annotations: [], collections: [], collection_books: [], preferences: null });
  } finally {
    await h.close();
  }
});

test('backup: one archive job at a time (I31), a replay gets the same job, and a reused operation ID is refused', async () => {
  const h = harness();
  try {
    await readyTxt(h, 'the-quiet-tide.txt');
    const operationId = opId();
    const first = saved(await h.backups.start({ operation_id: operationId }));
    assert.deepEqual(await h.backups.start({ operation_id: opId() }), { kind: 'refused', status: 409, code: 'job_busy' });
    const replay = await h.backups.start({ operation_id: operationId });
    assert.equal(replay.kind, 'replayed');
    assert.equal((replay as { data: ArchiveJob }).data.id, first.id);
    await h.backups.idle();
    assert.deepEqual(h.backups.cancel(first.id, { operation_id: operationId }), { kind: 'refused', status: 409, code: 'operation_id_reused' });
    for (const body of [null, {}, { operation_id: 'x' }, { operation_id: opId(), extra: 1 }]) {
      assert.deepEqual(await h.backups.start(body), { kind: 'refused', status: 400, code: 'invalid_request' }, JSON.stringify(body));
    }
    // A ready backup is not active: making another replaces it, and its file goes.
    const second = await startBackup(h);
    assert.equal(jobRow(h, first.id)?.state, 'expired');
    await h.backups.idle();
    assert.equal(existsSync(archiveDir(h.root, first.id)), false);
    assert.equal(jobRow(h, second.id)?.state, 'ready');
  } finally {
    await h.close();
  }
});

test('backup: 507 disk_full when the free space is below the originals, the database and 100 MiB', async () => {
  let free = 0;
  const h = harness({ backups: { freeBytes: async () => free } });
  try {
    const book = await readyTxt(h, 'the-quiet-tide.txt');
    const database = readFileSync(path.join(h.root, 'library.sqlite')).length;
    free = book.bytes.length + database + 100 * 1024 * 1024 - 1;
    assert.deepEqual(await h.backups.start({ operation_id: opId() }), { kind: 'refused', status: 507, code: 'disk_full' });
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM archive_jobs').get() as { n: number }).n, 0);
    free = 50 * 1024 * 1024 * 1024;
    await startBackup(h);
    await h.backups.idle();
  } finally {
    await h.close();
  }
});

test('backup: an original that is not the imported file fails the backup, naming the book, and leaves no file (I27)', async () => {
  const h = harness();
  try {
    const book = await readyTxt(h, 'the-quiet-tide.txt');
    const changed = Buffer.from(book.bytes);
    changed[0] ^= 1;
    writeFileSync(bookOriginal(h.root, book.id), changed);
    const job = await startBackup(h);
    await h.backups.idle();
    const row = jobRow(h, job.id);
    assert.equal(row?.state, 'failed');
    assert.equal(row?.error_code, 'backup_failed');
    assert.equal(row?.error_detail, 'The quiet tide');
    assert.equal(existsSync(archiveDir(h.root, job.id)), false);
    // A longer file fails too.
    writeFileSync(bookOriginal(h.root, book.id), Buffer.concat([book.bytes, Buffer.from('x')]));
    const longer = await startBackup(h);
    await h.backups.idle();
    assert.equal(jobRow(h, longer.id)?.state, 'failed');
  } finally {
    await h.close();
  }
});

test('backup: the file downloads once with its length, then Readnest keeps no copy; an incomplete send leaves it ready', async () => {
  const h = harness();
  const server = await fileServer(h);
  try {
    // A book of some 6 MiB, more than the connection buffers hold, so a client that goes away cuts the send short.
    const long = Buffer.from('A line of text in a long book, read slowly.\n'.repeat(140_000));
    await importBytes(h, 'long.txt', long);
    await h.runner.idle();
    const job = await startBackup(h);
    await h.backups.idle();
    const size = jobRow(h, job.id)?.byte_size as number;
    assert.ok(size > long.length);

    // HEAD changes nothing.
    const head = await fetch(server.url(job.id), { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(size));
    assert.equal(jobRow(h, job.id)?.state, 'ready');

    // A send cut off part-way leaves it ready.
    const partial = await new Promise<number>((resolve, reject) => {
      const req = http.get(server.url(job.id), (res) => {
        res.once('data', (chunk: Buffer) => {
          req.destroy();
          resolve(chunk.length);
        });
      });
      req.on('error', (error) => ((error as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(error)));
    });
    assert.ok(partial < size);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(jobRow(h, job.id)?.state, 'ready');
    assert.equal(existsSync(backupFile(h.root, job.id)), true);

    const response = await fetch(server.url(job.id));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/x-tar');
    assert.equal(response.headers.get('content-length'), String(size));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="readnest-backup-\d{4}-\d{2}-\d{2}-\d{4}\.tar"; filename\*=UTF-8''readnest-backup-/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, size);
    readTar(bytes);
    await waitFor(() => jobRow(h, job.id)?.state === 'downloaded', 'the backup to be downloaded');
    await waitFor(() => !existsSync(archiveDir(h.root, job.id)), 'its folder to go');

    // Once downloaded, or for anything that is not a ready backup, there is nothing to send.
    for (const id of [job.id, '0f0e0d0c-0b0a-4908-8706-050403020100']) {
      const again = await fetch(server.url(id));
      assert.equal(again.status, 404);
      assert.equal(((await again.json()) as { error: { code: string } }).error.code, 'not_found');
    }
    assert.equal((await fetch(server.url('..%2Flibrary.sqlite'))).status, 400);
    const post = await fetch(server.url(job.id), { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  } finally {
    await server.close();
    await h.close();
  }
});

test('backup: cancel stops a backup before it is downloaded and deletes its files; a finished one cannot be cancelled', async () => {
  const h = harness();
  try {
    await readyTxt(h, 'the-quiet-tide.txt');
    const ready = await startBackup(h);
    await h.backups.idle();
    const canceled = saved(h.backups.cancel(ready.id, { operation_id: opId() }));
    assert.equal(canceled.state, 'canceled');
    await waitFor(() => !existsSync(archiveDir(h.root, ready.id)), 'the canceled backup to be removed');
    assert.deepEqual(h.backups.cancel(ready.id, { operation_id: opId() }), { kind: 'refused', status: 409, code: 'not_cancelable' });
    assert.deepEqual(h.backups.cancel('0f0e0d0c-0b0a-4908-8706-050403020100', { operation_id: opId() }), { kind: 'refused', status: 404, code: 'not_found' });

    // A queued or running one stops and leaves nothing.
    const running = await startBackup(h);
    const stopped = saved(h.backups.cancel(running.id, { operation_id: opId() }));
    assert.equal(stopped.state, 'canceled');
    await h.backups.idle();
    assert.equal(jobRow(h, running.id)?.state, 'canceled');
    assert.equal(existsSync(archiveDir(h.root, running.id)), false);
    // Another can start at once.
    await startBackup(h);
    await h.backups.idle();
  } finally {
    await h.close();
  }
});

test('backup: a ready backup expires after 24 hours; current() shows the latest of each kind until a day after it finished', async () => {
  let clock = Date.parse('2026-12-05T14:32:00.000Z');
  const h = harness({ backups: { now: () => clock } });
  try {
    assert.deepEqual(h.backups.current(), { backup: null, restore: null });
    const job = await startBackup(h);
    await h.backups.idle();
    assert.equal(h.backups.current().backup?.state, 'ready');
    assert.equal(h.backups.current().backup?.expires_at, '2026-12-06T14:32:00.000Z');
    clock += BACKUP_KEEP_MS;
    const expired = h.backups.current().backup;
    assert.equal(expired?.id, job.id);
    assert.equal(expired?.state, 'expired');
    await waitFor(() => !existsSync(archiveDir(h.root, job.id)), 'the expired backup to be removed');
    clock += 24 * 60 * 60 * 1000 + 1;
    assert.deepEqual(h.backups.current(), { backup: null, restore: null });
  } finally {
    await h.close();
  }
});

test('backup: a deleted book keeps its files until the backup that may hold it ends (DES-0005, backup lifecycle)', async () => {
  const h = harness();
  try {
    const book = await readyTxt(h, 'the-quiet-tide.txt');
    const release = h.deletions.hold();
    assert.equal(h.deletions.request(book.id, { operation_id: opId() }).kind, 'saved');
    await h.deletions.idle();
    assert.equal(existsSync(bookOriginal(h.root, book.id)), true, 'held: the original stays');
    assert.equal(bookRow(h.db, book.id)?.state, 'deleting');
    release();
    release(); // a second call changes nothing
    await h.deletions.idle();
    assert.equal(existsSync(bookOriginal(h.root, book.id)), false, 'released: the cleanup ran');
    assert.equal(bookRow(h.db, book.id), undefined);
  } finally {
    await h.close();
  }
});

test('backup: at start-up an interrupted backup is made again, failing at the third attempt; leftovers are removed', async () => {
  const h = harness();
  try {
    await readyTxt(h, 'the-quiet-tide.txt');
    const job = await startBackup(h);
    await h.backups.idle();
    // As a stop during the copy leaves it: running, with a partial file.
    h.db.prepare("UPDATE archive_jobs SET state = 'running', byte_size = NULL, expires_at = NULL WHERE id = ?").run(job.id);
    const ready = await (async () => {
      h.db.prepare("INSERT INTO archive_jobs (id, profile_id, kind, state, byte_size, created_at, updated_at, expires_at) VALUES ('11111111-1111-4111-8111-111111111111', (SELECT id FROM profiles), 'backup', 'ready', 5, 'x', 'x', '2999-01-01T00:00:00.000Z')").run();
      mkdirSync(archiveDir(h.root, '11111111-1111-4111-8111-111111111111'));
      writeFileSync(backupFile(h.root, '11111111-1111-4111-8111-111111111111'), 'hello');
      return '11111111-1111-4111-8111-111111111111';
    })();
    const stray = path.join(h.root, 'archives', '22222222-2222-4222-8222-222222222222');
    mkdirSync(stray);
    const notOurs = path.join(h.root, 'archives', 'notes');
    mkdirSync(notOurs);

    assert.deepEqual(await h.backups.recover(), { requeued: 1, failed: 0 });
    assert.deepEqual(jobRow(h, job.id)?.state, 'queued');
    assert.equal(jobRow(h, job.id)?.attempts, 1);
    assert.equal(existsSync(archiveDir(h.root, job.id)), false, 'the partial file is gone');
    assert.equal(existsSync(stray), false, 'a folder with no job is removed');
    assert.equal(existsSync(notOurs), true, 'a folder not named by a Readnest ID is left alone');
    assert.equal(jobRow(h, ready)?.state, 'ready', 'a ready backup survives a restart');
    assert.equal(existsSync(backupFile(h.root, ready)), true);

    h.db.prepare("UPDATE archive_jobs SET state = 'running', attempts = 2 WHERE id = ?").run(job.id);
    assert.deepEqual(await h.backups.recover(), { requeued: 0, failed: 1 });
    assert.equal(jobRow(h, job.id)?.state, 'failed');
    assert.equal(jobRow(h, job.id)?.error_code, 'backup_failed');

    // A ready backup whose file is gone expires.
    rmSync(archiveDir(h.root, ready), { recursive: true });
    await h.backups.recover();
    assert.equal(jobRow(h, ready)?.state, 'expired');
  } finally {
    await h.close();
  }
});

test('backup routes: POST /api/backups, GET /api/archive-jobs/current and POST /api/archive-jobs/:id/cancel', async () => {
  const h = harness();
  try {
    const post = (url: string, body: unknown) => new Request(`${ORIGIN}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const started = await backupsRoute.POST(post('/api/backups', { operation_id: opId() }));
    assert.equal(started.status, 202);
    const job = (await json<{ data: ArchiveJob }>(started)).data;
    assert.deepEqual(Object.keys(job).sort(), ['byte_size', 'created_at', 'error_code', 'error_detail', 'expires_at', 'id', 'kind', 'progress', 'state', 'summary']);
    const busy = await backupsRoute.POST(post('/api/backups', { operation_id: opId() }));
    assert.equal(busy.status, 409);
    await h.backups.idle();
    const current = await json<{ data: CurrentArchiveJobs }>(currentRoute.GET());
    assert.equal(current.data.backup?.id, job.id);
    assert.equal(current.data.backup?.state, 'ready');
    assert.deepEqual(current.data.backup?.progress, { done: 0, total: 0 });
    assert.equal(current.data.restore, null);
    const canceled = await cancelRoute.POST(post(`/api/archive-jobs/${job.id}/cancel`, { operation_id: opId() }), idParams(job.id));
    assert.equal(canceled.status, 200);
    assert.equal((await json<{ data: ArchiveJob }>(canceled)).data.state, 'canceled');
    assert.equal((await cancelRoute.POST(post('/api/archive-jobs/nope/cancel', { operation_id: opId() }), idParams('nope'))).status, 400);
    assert.equal((await backupsRoute.GET()).status, 405);
  } finally {
    await h.close();
  }
});

test('backup: the file name is when the backup was made, in the PC time zone', () => {
  const iso = '2026-12-05T14:32:09.000Z';
  const at = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  assert.equal(backupFileName(iso), `readnest-backup-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}.tar`);
});

// Restoring a full backup (DES-0005: Behaviour 5 to 7; Data ownership, the restore lifecycle and the replace; Interfaces, POST
// /api/restores, POST /api/restores/:id/confirm, POST /api/archive-jobs/:id/cancel; Failure; I28, I29, I31). The archives are made by
// the real backup service, then changed entry by entry for the refusals; the books are prepared again by the real worker.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ArchiveJob, RestoreSummary, TextRange } from '../src/lib/contracts.ts';
import { LIBRARY_ENTRY, MANIFEST_ENTRY, originalEntry, type LibraryJsonV1, type ManifestV1 } from '../src/lib/local/backups.ts';
import { checkLibrary, checkManifest, RestoreError } from '../src/lib/local/restore-archive.ts';
import { MAX_UPLOAD_BYTES, type RestoreOutcome } from '../src/lib/local/restores.ts';
import { archiveDir, backupFile, bookDir, preparedText, restoreUpload, stagedPlan } from '../src/lib/local/storage.ts';
import { END_OF_ARCHIVE, fileEntry, fileHeader, readHeader } from '../src/lib/local/ustar.ts';
import * as restoresRoute from '../app/api/restores/route.ts';
import * as confirmRoute from '../app/api/restores/[id]/confirm/route.ts';
import * as cancelRoute from '../app/api/archive-jobs/[id]/cancel/route.ts';
import { bodyOf, bookRow, count, fixture, importBytes, makeHarness, sha256, until, type Harness, type HarnessOptions } from './helpers/library.ts';
import { idParams, json, ORIGIN } from './helpers/routes.ts';
import { readTar } from './helpers/tar.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-restores-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options: HarnessOptions = {}): Harness => makeHarness(scratch, `r${(sequence += 1)}`, { install: true, ...options });

let operation = 0;
const opId = (): string => `restore-op-${String((operation += 1)).padStart(6, '0')}`;
const TAB = 'tab-aaaaaaaa';
const JSON_HEADERS = { 'content-type': 'application/json' };

/** A header block as a hostile archive might hold it: any name and type flag, with its checksum right. */
function rawHeader(name: string, size: number, typeflag = '0'): Buffer {
  const block = Buffer.from(fileHeader('readnest-backup/x', size, 0));
  block.fill(0, 0, 100);
  block.write(name, 0, 100, 'latin1');
  block.write(typeflag, 156, 1, 'latin1');
  block.write('        ', 148, 8, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

async function readyTxt(h: Harness, name: string): Promise<{ id: string; hash: string; text: string }> {
  const bytes = fixture(name);
  const accepted = await importBytes(h, name, bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return { id: accepted.book_id, hash: sha256(bytes), text: readFileSync(preparedText(h.root, accepted.book_id), 'utf8') };
}

function txtRange(book: { hash: string; text: string }, start: number, end: number): TextRange {
  const quote = { exact: book.text.slice(start, end), prefix: book.text.slice(Math.max(0, start - 64), start), suffix: book.text.slice(end, end + 64) };
  return { format: 'txt', schema_version: 1, content_version: book.hash, range: { start, end }, quote };
}

const saved = (outcome: RestoreOutcome | { kind: string }): ArchiveJob => {
  assert.ok(outcome.kind === 'saved' || outcome.kind === 'replayed', JSON.stringify(outcome));
  return (outcome as { data: ArchiveJob }).data;
};

const jobRow = (h: Harness, id: string) =>
  h.db.prepare('SELECT state, attempts, error_code, error_detail, summary FROM archive_jobs WHERE id = ?').get(id) as
    | { state: string; attempts: number; error_code: string | null; error_detail: string | null; summary: string | null }
    | undefined;

/** A library of two TXT books with a position, a bookmark, a highlight, an edited title, a collection and preferences; its backup's bytes. */
async function sourceBackup(): Promise<{ archive: Buffer; tide: { hash: string; text: string }; arabic: { hash: string; text: string } }> {
  const h = harness();
  try {
    const tide = await readyTxt(h, 'the-quiet-tide.txt');
    const arabic = await readyTxt(h, 'arabic-sample.txt');
    const locator = { format: 'txt', schema_version: 1, content_version: tide.hash, position: { text_offset: 40 } };
    assert.equal(h.progress.save(tide.id, { operation_id: opId(), expected_revision: 0, reading_locator: locator }).kind, 'saved');
    assert.equal(h.bookmarks.create(tide.id, { operation_id: opId(), tab_id: TAB, locator, label: 'Kept mark' }).kind, 'created');
    assert.equal(h.annotations.create(arabic.id, { operation_id: opId(), tab_id: TAB, range: txtRange(arabic, 0, 5), color: 'green', note: 'A note' }).kind, 'created');
    assert.equal(h.bookEdits.update(tide.id, { operation_id: opId(), expected_revision: 0, title: 'My tide', favorite: true }).kind, 'saved');
    const shelf = h.collections.create({ operation_id: opId(), name: 'Shelf' });
    const shelfId = (shelf as { data: { id: string } }).data.id;
    assert.equal(h.collections.setMember(shelfId, arabic.id, true, { operation_id: opId() }).kind, 'saved');
    assert.equal(h.preferences.save({ operation_id: opId(), expected_revision: 0, library_view: 'list', library_sort: 'title' }).kind, 'saved');
    const job = saved(await h.backups.start({ operation_id: opId() }));
    await h.backups.idle();
    return { archive: readFileSync(backupFile(h.root, job.id)), tide, arabic };
  } finally {
    await h.close();
  }
}

let cached: Promise<Awaited<ReturnType<typeof sourceBackup>>> | null = null;
const source = (): ReturnType<typeof sourceBackup> => (cached ??= sourceBackup());

/** An archive rebuilt from entries (name and bytes), as the backup writes one. */
function rebuild(entries: { name: string; bytes: Buffer }[], tail: Buffer = END_OF_ARCHIVE): Buffer {
  return Buffer.concat([...entries.map((entry) => fileEntry(entry.name, entry.bytes, 0)), tail]);
}

/** The source archive with its manifest and library.json changed, and their hashes kept right. */
async function edited(change: (manifest: ManifestV1, library: LibraryJsonV1) => void): Promise<Buffer> {
  const entries = readTar((await source()).archive).map((entry) => ({ name: entry.name, bytes: entry.bytes }));
  const manifest = JSON.parse(entries[0].bytes.toString('utf8')) as ManifestV1;
  const library = JSON.parse(entries[1].bytes.toString('utf8')) as LibraryJsonV1;
  change(manifest, library);
  const libraryBytes = Buffer.from(JSON.stringify(library), 'utf8');
  manifest.library = { ...manifest.library, byte_size: libraryBytes.length, sha256: sha256(libraryBytes) };
  entries[1] = { name: LIBRARY_ENTRY, bytes: libraryBytes };
  entries[0] = { name: MANIFEST_ENTRY, bytes: Buffer.from(JSON.stringify(manifest), 'utf8') };
  return rebuild(entries);
}

async function upload(h: Harness, archive: Buffer, operationId = opId()): Promise<RestoreOutcome> {
  return h.restores.accept({ operationId, contentLength: archive.length, body: bodyOf(archive) });
}

/** Uploads and waits for the job to settle; returns its row. */
async function restoreTo(h: Harness, archive: Buffer): Promise<{ id: string; row: NonNullable<ReturnType<typeof jobRow>> }> {
  const job = saved(await upload(h, archive));
  await h.restores.idle();
  const row = jobRow(h, job.id);
  assert.ok(row);
  return { id: job.id, row };
}

const readyHashes = (h: Harness): string[] =>
  (h.db.prepare("SELECT content_hash FROM books WHERE state = 'ready' ORDER BY content_hash").all() as { content_hash: string }[]).map((row) => row.content_hash);

/** A library with one book of its own, to see it left alone or replaced. */
async function targetWithBook(options: HarnessOptions = {}): Promise<{ h: Harness; own: { id: string; hash: string } }> {
  const h = harness(options);
  const own = await readyTxt(h, 'the-long-walk.txt');
  return { h, own };
}

// ---- The ustar reader ----

test('ustar: a header the writer makes reads back as the same file entry; the end marker reads as the end', () => {
  assert.deepEqual(readHeader(fileHeader('readnest-backup/manifest.json', 1234, Date.now())), { kind: 'file', name: 'readnest-backup/manifest.json', size: 1234 });
  assert.deepEqual(readHeader(Buffer.alloc(512)), { kind: 'end' });
});

test('ustar: a broken checksum, another magic, a link, a folder, a device, a long-name header, an escaping name, a prefix and a base-256 size are refused', () => {
  const good = fileHeader('readnest-backup/x', 10, 0);
  const altered = (change: (block: Buffer) => void, fixChecksum = true): Buffer => {
    const block = Buffer.from(good);
    change(block);
    if (fixChecksum) {
      block.write('        ', 148, 8, 'ascii');
      let sum = 0;
      for (const byte of block) sum += byte;
      block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    }
    return block;
  };
  assert.deepEqual(readHeader(altered((block) => (block[0] = 0x41), false)), { kind: 'refused', reason: 'not_tar' });
  assert.deepEqual(readHeader(altered((block) => block.write('ustar  \0', 257, 8, 'latin1'))), { kind: 'refused', reason: 'not_tar' });
  for (const flag of ['1', '2', '3', '4', '5', '6', '7', 'L', 'x', 'g']) {
    assert.deepEqual(readHeader(altered((block) => block.write(flag, 156, 1, 'ascii'))), { kind: 'refused', reason: 'not_a_file' }, `typeflag ${flag}`);
  }
  for (const name of ['../escape', 'readnest-backup/../../x', '/etc/passwd', 'readnest-backup/./x', 'a\\b', 'C:x']) {
    assert.deepEqual(
      readHeader(altered((block) => {
        block.fill(0, 0, 100);
        block.write(name, 0, 100, 'latin1');
      })),
      { kind: 'refused', reason: 'bad_name' },
      name,
    );
  }
  assert.deepEqual(readHeader(altered((block) => block.write('outside', 345, 155, 'ascii'))), { kind: 'refused', reason: 'bad_name' });
  assert.deepEqual(
    readHeader(altered((block) => {
      block.fill(0, 124, 136);
      block[124] = 0x80;
      block[135] = 1;
    })),
    { kind: 'refused', reason: 'bad_size' },
  );
  assert.equal(readHeader(Buffer.alloc(100)).kind, 'refused');
});

// ---- The checks of manifest.json and library.json ----

test('restore-archive: versions newer than this release are incompatible; past the bounds is too large; a foreign format is not a backup', async () => {
  const entries = readTar((await source()).archive);
  const manifest = JSON.parse(entries[0].bytes.toString('utf8')) as ManifestV1;
  const release = { schemaVersion: manifest.schema_version };
  const codeOf = (value: unknown): string | null => {
    try {
      checkManifest(value, release);
      return null;
    } catch (error) {
      assert.ok(error instanceof RestoreError);
      return error.detail === null ? error.code : `${error.code}: ${error.detail}`;
    }
  };
  assert.equal(codeOf(manifest), null);
  assert.equal(codeOf({ ...manifest, format: 'other' }), 'restore_invalid');
  assert.equal(codeOf([]), 'restore_invalid');
  assert.equal(codeOf({ ...manifest, format_version: 2, anything: true }), 'restore_incompatible');
  assert.equal(codeOf({ ...manifest, schema_version: manifest.schema_version + 1 }), 'restore_incompatible');
  assert.equal(codeOf({ ...manifest, processing_version: 2 }), 'restore_incompatible');
  assert.equal(codeOf({ ...manifest, locator_schema_versions: { txt: 1, epub: 2, pdf: 1 } }), 'restore_incompatible');
  assert.match(codeOf({ ...manifest, book_count: 10_001 }) ?? '', /^restore_too_large/);
  assert.match(codeOf({ ...manifest, library: { ...manifest.library, byte_size: 256 * 1024 * 1024 + 1 } }) ?? '', /^restore_too_large/);
  assert.match(codeOf({ ...manifest, originals: [{ ...manifest.originals[0], byte_size: 32 * 1024 * 1024 + 1 }, manifest.originals[1]] }) ?? '', /^restore_too_large/);
  assert.match(codeOf({ ...manifest, extra: 1 }) ?? '', /^restore_invalid: /);
  assert.match(codeOf({ ...manifest, originals: [manifest.originals[0], manifest.originals[0]] }) ?? '', /^restore_invalid: it lists the same book twice/);
  assert.match(codeOf({ ...manifest, book_count: 3 }) ?? '', /^restore_invalid: /);
  assert.match(codeOf({ ...manifest, library: { ...manifest.library, path: '../library.json' } }) ?? '', /^restore_invalid: /);
});

test('restore-archive: library.json must hold exactly the records a backup writes, referring only to its own books and collections', async () => {
  const entries = readTar((await source()).archive);
  const manifest = JSON.parse(entries[0].bytes.toString('utf8')) as ManifestV1;
  const library = JSON.parse(entries[1].bytes.toString('utf8')) as LibraryJsonV1;
  const plan = checkLibrary(library, manifest);
  assert.equal(plan.books.length, 2);
  assert.equal(plan.books[0].title, 'My tide');
  assert.deepEqual(plan.preferences?.library_view, 'list');
  const refused = (change: (copy: LibraryJsonV1) => void): string => {
    const copy = structuredClone(library);
    change(copy);
    try {
      checkLibrary(copy, manifest);
      return 'accepted';
    } catch (error) {
      assert.ok(error instanceof RestoreError);
      return error.code;
    }
  };
  assert.equal(refused((copy) => ((copy as unknown as Record<string, unknown>).sessions = [])), 'restore_invalid');
  assert.equal(refused((copy) => ((copy.books[0] as unknown as Record<string, unknown>).path = '/x')), 'restore_invalid');
  assert.equal(refused((copy) => (copy.books[0].source_filename = '../../evil.txt')), 'restore_invalid');
  assert.equal(refused((copy) => (copy.books[0].content_hash = copy.books[1].content_hash)), 'restore_invalid');
  assert.equal(refused((copy) => copy.books.reverse()), 'restore_invalid');
  assert.equal(refused((copy) => (copy.bookmarks[0].book = 'b99')), 'restore_invalid');
  assert.equal(refused((copy) => (copy.annotations[0].color = 'red')), 'restore_invalid');
  assert.equal(refused((copy) => (copy.annotations[0].range = { format: 'txt' })), 'restore_invalid');
  assert.equal(refused((copy) => copy.collections.push({ ...copy.collections[0], id: 'c2', name: 'SHELF' })), 'restore_invalid');
  assert.equal(refused((copy) => (copy.collection_books[0].collection = 'c9')), 'restore_invalid');
  assert.equal(refused((copy) => (copy.preferences = { theme: 'neon' })), 'restore_invalid');
  assert.equal(refused((copy) => (copy.reading_state[0].saved_at = 'yesterday')), 'restore_invalid');
  assert.equal(refused((copy) => copy.reading_state.push(copy.reading_state[0])), 'restore_invalid');
  assert.equal(refused((copy) => (copy.books[0].edited_title = 'two\nlines')), 'restore_invalid');
  assert.equal(refused(() => undefined), 'accepted');
});

// ---- Restore, end to end ----

test('restore: staged, the library is untouched; confirmed, it is exactly the backup, under new IDs (I28, I29)', async () => {
  const { archive, tide, arabic } = await source();
  const { h, own } = await targetWithBook();
  try {
    const job = saved(await upload(h, archive));
    assert.equal(job.kind, 'restore');
    assert.equal(job.state, 'validating');
    await h.restores.idle();
    const staged = jobRow(h, job.id);
    assert.equal(staged?.state, 'staged', JSON.stringify(staged));
    const summary = JSON.parse(staged?.summary ?? 'null') as RestoreSummary;
    assert.deepEqual(summary.backup, { books: 2, highlights: 1, bookmarks: 1, collections: 1 });
    assert.deepEqual(summary.library, { books: 1, highlights: 0, bookmarks: 0, collections: 0 });
    assert.equal(existsSync(restoreUpload(h.root, job.id)), false, 'the upload is deleted once staged');
    // I28: nothing in the library has changed.
    assert.deepEqual(readyHashes(h), [own.hash]);
    assert.equal(existsSync(bookDir(h.root, own.id)), true);

    const done = saved(await h.restores.confirm(job.id, { operation_id: opId() }));
    assert.equal(done.state, 'done');
    assert.equal(bookRow(h.db, own.id)?.state, 'deleting');
    await h.deletions.idle();
    assert.equal(bookRow(h.db, own.id), undefined, 'the replaced book is cleaned up');
    assert.equal(existsSync(bookDir(h.root, own.id)), false);
    assert.equal(existsSync(archiveDir(h.root, job.id)), false);

    // I29: the archive's books with their hashes and records, and nothing else.
    assert.deepEqual(readyHashes(h), [tide.hash, arabic.hash].sort());
    const books = h.db.prepare("SELECT id, content_hash, edited_title, favorite, source_title FROM books WHERE state = 'ready'").all() as {
      id: string;
      content_hash: string;
      edited_title: string | null;
      favorite: number;
      source_title: string;
    }[];
    const restoredTide = books.find((book) => book.content_hash === tide.hash);
    const restoredArabic = books.find((book) => book.content_hash === arabic.hash);
    assert.ok(restoredTide && restoredArabic);
    assert.equal(restoredTide.edited_title, 'My tide');
    assert.equal(restoredTide.favorite, 1);
    assert.equal(restoredTide.source_title, 'The quiet tide');
    assert.equal(sha256(readFileSync(path.join(bookDir(h.root, restoredTide.id), 'original'))), tide.hash);
    assert.equal(readFileSync(preparedText(h.root, restoredArabic.id), 'utf8'), arabic.text);
    const position = h.progress.get(restoredTide.id);
    assert.deepEqual(position?.locator, { format: 'txt', schema_version: 1, content_version: tide.hash, position: { text_offset: 40 } });
    const marks = h.bookmarks.list(restoredTide.id, 100);
    assert.equal(marks.kind, 'listed');
    assert.deepEqual(marks.kind === 'listed' ? marks.data.map((mark) => mark.label) : [], ['Kept mark']);
    const notes = h.annotations.list(restoredArabic.id, 100);
    assert.deepEqual(notes.kind === 'listed' ? notes.data.map((note) => [note.note, note.color, note.range]) : [], [['A note', 'green', txtRange(arabic, 0, 5)]]);
    const collections = h.collections.list();
    assert.deepEqual(collections.map((collection) => [collection.name, collection.book_count]), [['Shelf', 1]]);
    const preferences = h.preferences.get();
    assert.equal(preferences.library_view, 'list');
    assert.equal(preferences.library_sort, 'title');
    // Nothing that proves access came across: no operation of the source library answers here.
    assert.equal(count(h.db, 'sessions'), 0);

    // Another confirmation of a restore already done is refused (the routes' test replays the same one).
    const replay = await h.restores.confirm(job.id, { operation_id: 'restore-op-replay-0001' });
    assert.equal(replay.kind, 'refused');
  } finally {
    await h.close();
  }
});

test('restore: the routes take the upload, confirm it and cancel another; a confirmation is replayed', async () => {
  const { archive } = await source();
  const h = harness();
  try {
    const operationId = opId();
    const request = (id = operationId, body: Buffer = archive) =>
      new Request(`${ORIGIN}/api/restores`, { method: 'POST', body: bodyOf(body), duplex: 'half', headers: { 'content-length': String(body.length), 'x-readnest-operation-id': id } } as RequestInit);
    const response = await restoresRoute.POST(request());
    assert.equal(response.status, 202);
    const job = (await json<{ data: ArchiveJob }>(response)).data;
    await h.restores.idle();
    // The upload replayed under its operation ID is the same job.
    const again = await restoresRoute.POST(request());
    assert.equal(again.status, 202);
    assert.equal((await json<{ data: ArchiveJob }>(again)).data.id, job.id);
    // Without an operation ID or a length, nothing is taken.
    const bare = await restoresRoute.POST(new Request(`${ORIGIN}/api/restores`, { method: 'POST', body: new Uint8Array(archive) }));
    assert.equal(bare.status, 400);

    const confirmId = opId();
    const confirm = () => confirmRoute.POST(new Request(`${ORIGIN}/api/restores/${job.id}/confirm`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ operation_id: confirmId }) }), idParams(job.id));
    const first = await confirm();
    assert.equal(first.status, 200);
    assert.equal((await json<{ data: ArchiveJob }>(first)).data.state, 'done');
    const replayed = await confirm();
    assert.equal(replayed.status, 200);
    const other = await confirmRoute.POST(new Request(`${ORIGIN}/api/restores/${job.id}/confirm`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ operation_id: opId() }) }), idParams(job.id));
    assert.equal(other.status, 409);
    assert.equal((await json<{ error: { code: string } }>(other)).error.code, 'not_staged');
    const missing = await confirmRoute.POST(new Request(`${ORIGIN}/api/restores/x/confirm`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }), idParams('x'));
    assert.equal(missing.status, 400);

    // A second restore, staged, then cancelled through the archive-jobs route: its files go, the library stays.
    const second = await restoresRoute.POST(request(opId()));
    const secondJob = (await json<{ data: ArchiveJob }>(second)).data;
    await h.restores.idle();
    assert.equal(jobRow(h, secondJob.id)?.state, 'staged');
    const before = readyHashes(h);
    const canceled = await cancelRoute.POST(new Request(`${ORIGIN}/api/archive-jobs/${secondJob.id}/cancel`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ operation_id: opId() }) }), idParams(secondJob.id));
    assert.equal(canceled.status, 200);
    assert.equal((await json<{ data: ArchiveJob }>(canceled)).data.state, 'canceled');
    await until(() => !existsSync(archiveDir(h.root, secondJob.id)), 'the cancelled restore\'s files to go');
    assert.deepEqual(readyHashes(h), before);
    const late = await confirmRoute.POST(new Request(`${ORIGIN}/api/restores/${secondJob.id}/confirm`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ operation_id: opId() }) }), idParams(secondJob.id));
    assert.equal(late.status, 409);
  } finally {
    await h.close();
  }
});

test('restore: a refused archive fails with a plain code, its files go and the library is untouched (I28)', async () => {
  const { archive, tide } = await source();
  const entries = readTar(archive).map((entry) => ({ name: entry.name, bytes: entry.bytes }));
  const linkHeader = rawHeader('readnest-backup/link', 0, '2');
  const escaping = Buffer.concat([rawHeader('readnest-backup/../../evil', 1), Buffer.from('x'), Buffer.alloc(511)]);
  const changedOriginal = Buffer.from(entries[2].bytes);
  changedOriginal[0] ^= 1;
  const cases: { what: string; archive: Buffer; code: string; detail?: RegExp | null }[] = [
    { what: 'not a tar file', archive: Buffer.from('just some text, not a backup at all'), code: 'restore_invalid', detail: null },
    { what: 'a tar of something else', archive: rebuild([{ name: 'notes/readme.txt', bytes: Buffer.from('hi') }]), code: 'restore_invalid', detail: null },
    { what: 'a newer format', archive: await edited((manifest) => ((manifest as { format_version: number }).format_version = 2)), code: 'restore_incompatible' },
    { what: 'a newer schema', archive: await edited((manifest) => (manifest.schema_version = 99)), code: 'restore_incompatible' },
    { what: 'too many books', archive: await edited((manifest) => (manifest.book_count = 10_001)), code: 'restore_too_large' },
    { what: 'an escaping path', archive: Buffer.concat([...entries.slice(0, 2).map((entry) => fileEntry(entry.name, entry.bytes, 0)), escaping, ...entries.slice(2).map((entry) => fileEntry(entry.name, entry.bytes, 0)), END_OF_ARCHIVE]), code: 'restore_invalid', detail: /outside the backup/ },
    { what: 'a link entry', archive: Buffer.concat([...entries.slice(0, 2).map((entry) => fileEntry(entry.name, entry.bytes, 0)), linkHeader, ...entries.slice(2).map((entry) => fileEntry(entry.name, entry.bytes, 0)), END_OF_ARCHIVE]), code: 'restore_invalid', detail: /not a file/ },
    { what: 'a repeated entry', archive: rebuild([...entries.slice(0, 3), entries[2], ...entries.slice(3)]), code: 'restore_invalid', detail: /unexpected or repeated/ },
    { what: 'a missing original', archive: rebuild(entries.slice(0, 3)), code: 'restore_invalid', detail: /missing/ },
    { what: 'an original that is not its hash', archive: rebuild([...entries.slice(0, 2), { name: entries[2].name, bytes: changedOriginal }, ...entries.slice(3)]), code: 'restore_failed', detail: /^My tide$/ },
    { what: 'library.json that is not the manifest\'s', archive: rebuild([entries[0], { name: LIBRARY_ENTRY, bytes: Buffer.from(`${entries[1].bytes.toString('utf8')} `) }, ...entries.slice(2)]), code: 'restore_invalid', detail: /entry is not the size|do not match/ },
    { what: 'bytes after the end', archive: rebuild(entries, Buffer.concat([END_OF_ARCHIVE, Buffer.alloc(512, 1)])), code: 'restore_invalid', detail: /after its end/ },
    { what: 'a truncated archive', archive: archive.subarray(0, archive.length - 2048), code: 'restore_invalid', detail: /ends too early|missing/ },
    {
      what: 'a position that is not in its book',
      archive: await edited((_manifest, library) => ((library.reading_state[0].locator as { position: { text_offset: number } }).position.text_offset = 10_000_000)),
      code: 'restore_invalid',
      detail: /My tide/,
    },
  ];
  const { h, own } = await targetWithBook();
  try {
    for (const each of cases) {
      const { id, row } = await restoreTo(h, each.archive);
      assert.equal(row.state, 'failed', `${each.what}: ${JSON.stringify(row)}`);
      assert.equal(row.error_code, each.code, each.what);
      if (each.detail === null) assert.equal(row.error_detail, null, each.what);
      else if (each.detail) assert.match(row.error_detail ?? '', each.detail, each.what);
      assert.equal(existsSync(archiveDir(h.root, id)), false, `${each.what}: its files are deleted`);
      assert.deepEqual(readyHashes(h), [own.hash], `${each.what}: the library is untouched`);
    }
    assert.notEqual(tide.hash, own.hash);
    // Nothing was left in work/ or books/ beyond the library's own book.
    assert.deepEqual(readdirSync(path.join(h.root, 'books')), [own.id]);
    assert.deepEqual(readdirSync(path.join(h.root, 'work')), []);
  } finally {
    await h.close();
  }
});

test('restore: a book the worker rejects fails the whole restore with its title, and nothing is restored', async () => {
  const binary = Buffer.from([0, 1, 2, 0, 0, 0, 3, 0, 9, 9]);
  const archive = await edited((manifest, library) => {
    manifest.originals[1] = { ...manifest.originals[1], sha256: sha256(binary), byte_size: binary.length };
    library.books[1] = { ...library.books[1], content_hash: sha256(binary), byte_size: binary.length, edited_title: 'Broken book' };
    library.annotations = [];
  });
  const entries = readTar(archive).map((entry) => ({ name: entry.name, bytes: entry.bytes }));
  entries[3] = { name: originalEntry(sha256(binary)), bytes: binary };
  const { h, own } = await targetWithBook();
  try {
    const { row } = await restoreTo(h, rebuild(entries));
    assert.equal(row.state, 'failed');
    assert.equal(row.error_code, 'restore_failed');
    assert.equal(row.error_detail, 'Broken book');
    assert.deepEqual(readyHashes(h), [own.hash]);
  } finally {
    await h.close();
  }
});

test('restore: the upload is refused over the bounds, short of disk, without an operation ID, and while another archive job is active (I31)', async () => {
  const { archive } = await source();
  const h = harness({ restores: { freeBytes: async () => 50 * 1024 * 1024 } });
  try {
    const tooLarge = await h.restores.accept({ operationId: opId(), contentLength: MAX_UPLOAD_BYTES + 1, body: bodyOf(Buffer.alloc(10)) });
    assert.deepEqual(tooLarge, { kind: 'refused', status: 413, code: 'restore_too_large', closeConnection: true });
    const full = await upload(h, archive);
    assert.equal(full.kind === 'refused' && full.code, 'disk_full');
    assert.equal((await h.restores.accept({ operationId: null, contentLength: archive.length, body: bodyOf(archive) })).kind, 'refused');
    const short = await h.restores.accept({ operationId: opId(), contentLength: archive.length + 10, body: bodyOf(archive) });
    assert.equal(short.kind === 'refused' && short.code, 'disk_full');
    assert.deepEqual(readdirSync(path.join(h.root, 'archives')), []);
  } finally {
    await h.close();
  }
  const busy = harness();
  try {
    const first = saved(await upload(busy, archive));
    await busy.restores.idle();
    assert.equal(jobRow(busy, first.id)?.state, 'staged');
    const second = await upload(busy, archive);
    assert.equal(second.kind === 'refused' && second.code, 'job_busy');
    const backup = await busy.backups.start({ operation_id: opId() });
    assert.equal(backup.kind === 'refused' && backup.code, 'job_busy');
    // A body shorter than its declared length is not kept.
    saved(busy.restores.cancel(first.id, { operation_id: opId() }));
    const truncated = await busy.restores.accept({ operationId: opId(), contentLength: archive.length + 10, body: bodyOf(archive) });
    assert.equal(truncated.kind === 'refused' && truncated.code, 'invalid_request');
    await until(() => readdirSync(path.join(busy.root, 'archives')).length === 0, 'the cancelled and refused uploads to be removed');
  } finally {
    await busy.close();
  }
});

test('restore: confirm is refused while an import is queued (restore_busy), and for a restore that is not staged (not_staged)', async () => {
  const { archive } = await source();
  const h = harness({ manualWake: true });
  try {
    const job = saved(await upload(h, archive));
    await h.restores.idle();
    assert.equal(jobRow(h, job.id)?.state, 'staged');
    await importBytes(h, 'the-long-walk.txt', fixture('the-long-walk.txt'));
    const busy = await h.restores.confirm(job.id, { operation_id: opId() });
    assert.equal(busy.kind === 'refused' && busy.code, 'restore_busy');
    assert.equal(jobRow(h, job.id)?.state, 'staged');
    h.runner.wake();
    await h.runner.idle();
    const done = saved(await h.restores.confirm(job.id, { operation_id: opId() }));
    assert.equal(done.state, 'done');
    // The import that finished before the replace is replaced with the rest of the library.
    await h.deletions.idle();
    assert.equal(readyHashes(h).length, 2);
    const again = await h.restores.confirm(job.id, { operation_id: opId() });
    assert.equal(again.kind === 'refused' && again.code, 'not_staged');
    assert.equal((await h.restores.confirm('00000000-0000-4000-8000-000000000000', { operation_id: opId() })).kind, 'refused');
  } finally {
    await h.close();
  }
});

test('restore: start-up restarts a restore stopped while checked, keeps a staged one, and fails one stopped while replacing (I28)', async () => {
  const { archive } = await source();
  const { h, own } = await targetWithBook();
  try {
    // Staged, then the runtime stopped while replacing: the job fails restore_interrupted and the library is as it was.
    const replacing = saved(await upload(h, archive));
    await h.restores.idle();
    h.db.prepare("UPDATE archive_jobs SET state = 'replacing' WHERE id = ?").run(replacing.id);
    assert.deepEqual(await h.restores.recover(), { requeued: 0, failed: 1 });
    assert.equal(jobRow(h, replacing.id)?.error_code, 'restore_interrupted');
    assert.deepEqual(readyHashes(h), [own.hash]);
    await h.backups.recover();
    assert.equal(existsSync(archiveDir(h.root, replacing.id)), false, "the backups' sweep removes a failed restore's folder");

    // Stopped while being checked: it is checked again from the kept upload, and is staged.
    const checking = saved(await upload(h, archive));
    await h.restores.idle();
    h.db.prepare("UPDATE archive_jobs SET state = 'preparing' WHERE id = ?").run(checking.id);
    writeFileSync(restoreUpload(h.root, checking.id), archive);
    rmSync(stagedPlan(h.root, checking.id));
    assert.deepEqual(await h.restores.recover(), { requeued: 1, failed: 0 });
    await h.backups.recover();
    assert.equal(existsSync(restoreUpload(h.root, checking.id)), true, 'the upload of a restore being checked is kept');
    h.restores.wake();
    await h.restores.idle();
    assert.equal(jobRow(h, checking.id)?.state, 'staged');
    assert.equal(jobRow(h, checking.id)?.attempts, 1);
    // A staged restore stays staged across a start.
    assert.deepEqual(await h.restores.recover(), { requeued: 0, failed: 0 });
    await h.backups.recover();
    assert.equal(jobRow(h, checking.id)?.state, 'staged');
    assert.equal(existsSync(stagedPlan(h.root, checking.id)), true);

    // The third interruption fails it.
    h.db.prepare("UPDATE archive_jobs SET state = 'validating', attempts = 2 WHERE id = ?").run(checking.id);
    assert.deepEqual(await h.restores.recover(), { requeued: 0, failed: 1 });
    assert.equal(jobRow(h, checking.id)?.error_code, 'restore_interrupted');
    assert.deepEqual(readyHashes(h), [own.hash]);
  } finally {
    await h.close();
  }
});

test('restore: a staged restore expires after 24 hours and its files go', async () => {
  const { archive } = await source();
  let clock = Date.now();
  const h = harness({ restores: { now: () => clock } });
  try {
    const job = saved(await upload(h, archive));
    await h.restores.idle();
    assert.equal(jobRow(h, job.id)?.state, 'staged');
    clock += 24 * 60 * 60 * 1000 + 1;
    h.restores.sweep();
    assert.equal(jobRow(h, job.id)?.state, 'expired');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(archiveDir(h.root, job.id)), false);
    const late = await h.restores.confirm(job.id, { operation_id: opId() });
    assert.equal(late.kind === 'refused' && late.code, 'not_staged');
  } finally {
    await h.close();
  }
});

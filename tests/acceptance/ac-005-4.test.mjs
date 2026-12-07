// AC-005-4 (DATA-06; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 5 to 7, Business rules "A backup
// archive is untrusted input", Data ownership (Archive format, version 1; the restore lifecycle; the replace), Interfaces (POST
// /api/restores, POST /api/restores/:id/confirm, POST /api/archive-jobs/:id/cancel), Failure, I28, I31): a restore validates and
// stages the archive first, asks for explicit confirmation, then replaces the whole library; a restore that fails validation or is
// interrupted leaves the existing library intact and restarts safely; a malformed, incompatible, oversized or path-escaping archive
// is refused with a plain error.
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, getProgress, importReady, listBooks, operationId, saveProgress, sha256, withDatabase } from './helpers/books.mjs';
import { sendJson, withRestartableRuntime } from './helpers/annotations.mjs';
import { awaitRestore, confirmRestore, currentJobs, downloadedBackup, editedArchive, postRestore, readTar, settledRestore, tarHeader, writeTar } from './helpers/backup.mjs';
import { errorCode } from './helpers/organise.mjs';
import { waitFor } from './helpers/runtime.mjs';

/** What the library shows: each ready book's content hash, sorted. */
async function libraryHashes(rt, cookie) {
  const books = await listBooks(rt, cookie);
  return books.map((book) => book.content_hash ?? book.content_version ?? book.id).sort();
}

/** The books' rows and the files under books/, which a refused or interrupted restore must leave exactly as they were (I28). */
function libraryOnDisk(dataDir) {
  const rows = withDatabase(dataDir, (db) => db.prepare("SELECT id, content_hash, state FROM books ORDER BY id").all().map((row) => ({ ...row })));
  return { rows, folders: readdirSync(path.join(dataDir, 'books')).sort() };
}

test('AC-005-4 a restore is checked and staged first, replaces the library only when confirmed, and a refused or interrupted one changes nothing', async () => {
  await withRestartableRuntime(async (current, cookieOf, restart) => {
    let rt = current();
    let cookie = cookieOf();

    // The library backed up: a TXT book with a position and an EPUB book.
    const tideBytes = fixture('txt/the-quiet-tide.txt');
    const tide = await importReady(rt, cookie, 'the-quiet-tide.txt', tideBytes);
    const tideHash = sha256(tideBytes);
    const locator = { format: 'txt', schema_version: 1, content_version: tideHash, position: { text_offset: 25 } };
    assert.equal((await saveProgress(rt, cookie, tide.book_id, { operationId: operationId('pos'), expectedRevision: 0, locator })).status, 200);
    const epubBytes = fixture('epub/the-lantern-walk.epub');
    await importReady(rt, cookie, 'the-lantern-walk.epub', epubBytes);
    const archive = await downloadedBackup(rt, cookie);

    // The library now: the EPUB is gone and another TXT book was added since the backup.
    const walkBytes = fixture('txt/the-long-walk.txt');
    const walk = await importReady(rt, cookie, 'the-long-walk.txt', walkBytes);
    const epubId = (await listBooks(rt, cookie)).find((book) => book.format === 'epub').id;
    const deleted = await sendJson(rt, cookie, 'DELETE', `/api/books/${epubId}`, { operation_id: operationId('del') });
    assert.equal(deleted.status, 202, deleted.text.slice(0, 200));
    await waitFor(() => withDatabase(rt.dataDir, (db) => db.prepare('SELECT count(*) AS n FROM books WHERE id = ?').get(epubId).n === 0), { what: 'the EPUB to be cleaned up' });
    const before = libraryOnDisk(rt.dataDir);
    const shown = await libraryHashes(rt, cookie);

    // ---- Refused archives: each fails with a plain code, its files go, and the library is exactly as it was ----
    const entries = readTar(archive).map((entry) => ({ name: entry.name, bytes: entry.bytes }));
    const damagedOriginal = Buffer.from(entries[2].bytes);
    damagedOriginal[10] ^= 0x20;
    const refusals = [
      { what: 'a file that is not a backup', bytes: Buffer.from('%PDF-1.7 not a backup at all\n'.repeat(40)), code: 'restore_invalid', detail: null },
      { what: 'an archive of something else', bytes: writeTar([{ name: 'photos/cat.jpg', bytes: Buffer.from('meow') }]), code: 'restore_invalid', detail: null },
      { what: 'a newer archive format', bytes: editedArchive(archive, (manifest) => (manifest.format_version = 2)), code: 'restore_incompatible' },
      { what: 'a newer database version', bytes: editedArchive(archive, (manifest) => (manifest.schema_version += 1)), code: 'restore_incompatible' },
      { what: 'a newer locator version', bytes: editedArchive(archive, (manifest) => (manifest.locator_schema_versions.epub = 2)), code: 'restore_incompatible' },
      { what: 'more books than a restore takes', bytes: editedArchive(archive, (manifest) => (manifest.book_count = 10_001)), code: 'restore_too_large' },
      { what: 'an original larger than an import', bytes: editedArchive(archive, (manifest) => (manifest.originals[0].byte_size = 32 * 1024 * 1024 + 1)), code: 'restore_too_large' },
      { what: 'a path that escapes the archive', bytes: writeTar([...entries.slice(0, 2), { name: '../../outside.txt', bytes: Buffer.from('x') }, ...entries.slice(2)]), code: 'restore_invalid', detail: /outside the backup/ },
      { what: 'an absolute path', bytes: writeTar([...entries.slice(0, 2), { name: '/tmp/readnest-evil', bytes: Buffer.from('x') }, ...entries.slice(2)]), code: 'restore_invalid', detail: /outside the backup/ },
      { what: 'a link entry', bytes: writeTar([...entries.slice(0, 2), { name: 'readnest-backup/originals/link', bytes: Buffer.alloc(0), typeflag: '2' }, ...entries.slice(2)]), code: 'restore_invalid', detail: /not a file/ },
      { what: 'a folder entry', bytes: writeTar([{ name: 'readnest-backup/originals', bytes: Buffer.alloc(0), typeflag: '5' }, ...entries]), code: 'restore_invalid', detail: null },
      { what: 'a duplicate entry', bytes: writeTar([...entries.slice(0, 3), entries[2], ...entries.slice(3)]), code: 'restore_invalid', detail: /unexpected or repeated/ },
      { what: 'an original that is not its hash', bytes: writeTar([...entries.slice(0, 2), { name: entries[2].name, bytes: damagedOriginal }, ...entries.slice(3)]), code: 'restore_failed', detail: /^The quiet tide$/ },
      { what: 'a truncated archive', bytes: archive.subarray(0, Math.floor(archive.length / 2 / 512) * 512), code: 'restore_invalid', detail: /ends too early/ },
      { what: 'bytes after the end', bytes: Buffer.concat([archive, Buffer.from('trailing')]), code: 'restore_invalid', detail: /after its end/ },
      { what: 'records that name a missing book', bytes: editedArchive(archive, (_manifest, library) => (library.reading_state[0].book = 'b99')), code: 'restore_invalid', detail: /a book it does not hold/ },
      { what: 'a position that is not in its book', bytes: editedArchive(archive, (_manifest, library) => (library.reading_state[0].locator.position.text_offset = 99_999_999)), code: 'restore_invalid', detail: /The quiet tide/ },
    ];
    for (const refusal of refusals) {
      const job = await settledRestore(rt, cookie, refusal.bytes);
      assert.equal(job.state, 'failed', `${refusal.what}: ${JSON.stringify(job)}`);
      assert.equal(job.error_code, refusal.code, refusal.what);
      if (refusal.detail === null) assert.equal(job.error_detail, null, `${refusal.what}: no detail`);
      else if (refusal.detail) assert.match(job.error_detail ?? '', refusal.detail, refusal.what);
      assert.ok(!(job.error_detail ?? '').includes(rt.dataDir), `${refusal.what}: the detail holds no path`);
      await waitFor(() => !existsSync(path.join(rt.dataDir, 'archives', job.id)), { what: `${refusal.what}: its files to go` });
      assert.deepEqual(libraryOnDisk(rt.dataDir), before, `${refusal.what}: the library is untouched`);
    }
    assert.deepEqual(await libraryHashes(rt, cookie), shown);

    // The upload itself: it needs the session, an operation ID and a length.
    assert.equal((await postRestore(rt, undefined, archive)).status, 401);
    const noOperation = await postRestore(rt, cookie, archive, { opId: '' });
    assert.equal(noOperation.status, 400);

    // ---- A good archive is staged, and nothing changes until it is confirmed ----
    const staged = await settledRestore(rt, cookie, archive);
    assert.equal(staged.state, 'staged', JSON.stringify(staged));
    assert.deepEqual(staged.summary.backup, { books: 2, highlights: 0, bookmarks: 0, collections: 0 });
    assert.deepEqual(staged.summary.library, { books: 2, highlights: 0, bookmarks: 0, collections: 0 });
    assert.equal(typeof staged.summary.created_at, 'string');
    assert.ok(staged.expires_at, 'a staged restore waits 24 hours for its confirmation');
    assert.deepEqual(libraryOnDisk(rt.dataDir), before, 'staged: the library is untouched');
    // One archive job at a time (I31).
    assert.equal(errorCode(await postRestore(rt, cookie, archive)), 'job_busy');
    assert.equal(errorCode(await sendJson(rt, cookie, 'POST', '/api/backups', { operation_id: operationId('bak') })), 'job_busy');

    // Interrupted while being checked: the next start checks it again from its upload and stages it; the library stays as it was.
    rt = await restart();
    cookie = cookieOf();
    assert.equal((await currentJobs(rt, cookie)).restore?.state, 'staged', 'a staged restore survives a restart');
    await rt.stop({ keepData: true });
    withDatabase(rt.dataDir, (db) => db.prepare("UPDATE archive_jobs SET state = 'preparing' WHERE id = ?").run(staged.id), { readOnly: false });
    writeFileSync(path.join(rt.dataDir, 'archives', staged.id, 'upload.tar'), archive);
    rt = await restart();
    cookie = cookieOf();
    const again = await awaitRestore(rt, cookie, staged.id);
    assert.equal(again.state, 'staged', `restarted from its upload: ${JSON.stringify(again)}`);
    assert.deepEqual(libraryOnDisk(rt.dataDir), before, 'restarted: the library is untouched');

    // Interrupted while replacing, with one staged book already moved into books/: the restore fails, the moved folder goes, and
    // the library is exactly as it was (the replace commits only with the job's `done`).
    await rt.stop({ keepData: true });
    const stagedBooks = readdirSync(path.join(rt.dataDir, 'archives', staged.id, 'books'));
    assert.equal(stagedBooks.length, 2);
    cpSync(path.join(rt.dataDir, 'archives', staged.id, 'books', stagedBooks[0]), path.join(rt.dataDir, 'books', stagedBooks[0]), { recursive: true });
    withDatabase(rt.dataDir, (db) => db.prepare("UPDATE archive_jobs SET state = 'replacing' WHERE id = ?").run(staged.id), { readOnly: false });
    rt = await restart();
    cookie = cookieOf();
    const interrupted = (await currentJobs(rt, cookie)).restore;
    assert.equal(interrupted.state, 'failed');
    assert.equal(interrupted.error_code, 'restore_interrupted');
    assert.deepEqual(libraryOnDisk(rt.dataDir), before, 'interrupted while replacing: the library is untouched');
    assert.equal(existsSync(path.join(rt.dataDir, 'archives', staged.id)), false);
    assert.equal(errorCode(await confirmRestore(rt, cookie, staged.id)), 'not_staged', 'a failed restore cannot be confirmed');

    // ---- Cancel before the replace ----
    const toCancel = await settledRestore(rt, cookie, archive);
    assert.equal(toCancel.state, 'staged');
    const canceled = await sendJson(rt, cookie, 'POST', `/api/archive-jobs/${toCancel.id}/cancel`, { operation_id: operationId('cnl') });
    assert.equal(canceled.status, 200, canceled.text.slice(0, 200));
    assert.equal(canceled.json().data.state, 'canceled');
    await waitFor(() => !existsSync(path.join(rt.dataDir, 'archives', toCancel.id)), { what: 'the cancelled restore to be removed' });
    assert.deepEqual(libraryOnDisk(rt.dataDir), before, 'cancelled: the library is untouched');

    // ---- Confirmed: the whole library is replaced by the backup ----
    const restore = await settledRestore(rt, cookie, archive);
    assert.equal(restore.state, 'staged');
    const confirmId = operationId('cfm');
    const confirmed = await confirmRestore(rt, cookie, restore.id, { opId: confirmId });
    assert.equal(confirmed.status, 200, confirmed.text.slice(0, 200));
    assert.equal(confirmed.json().data.state, 'done');
    const replayed = await confirmRestore(rt, cookie, restore.id, { opId: confirmId });
    assert.equal(replayed.status, 200, 'the same confirmation is answered again');
    assert.equal(errorCode(await confirmRestore(rt, cookie, restore.id)), 'not_staged', 'a restore is replaced once');

    const after = await listBooks(rt, cookie);
    assert.deepEqual(after.map((book) => book.format).sort(), ['epub', 'txt'], 'the deleted EPUB came back, the newer TXT book is gone');
    assert.ok(!after.some((book) => book.id === walk.book_id || book.id === tide.book_id), 'every restored book has a new ID');
    const restoredTide = after.find((book) => book.format === 'txt');
    assert.deepEqual((await getProgress(rt, cookie, restoredTide.id)).locator, locator, 'the position as it was at the backup');
    // The replaced books are cleaned up by the deletion path; nothing of them is left.
    await waitFor(() => withDatabase(rt.dataDir, (db) => db.prepare('SELECT count(*) AS n FROM deletion_records').get().n === 0), { what: 'the replaced books to be cleaned up' });
    assert.deepEqual(readdirSync(path.join(rt.dataDir, 'books')).sort(), after.map((book) => book.id).sort());
    assert.deepEqual(readdirSync(path.join(rt.dataDir, 'archives')), [], 'no restore files are left');
  });
});

// AC-005-3 (DATA-06; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 4, Business rules, Data ownership
// (Archive format, version 1; the backup lifecycle), Interfaces (POST /api/backups, GET /api/archive-jobs/current, GET
// /api/backups/:id/file), I27): a full backup is one versioned archive made by a durable background job, holding originals,
// metadata, annotations, bookmarks, reading locations, collections, preferences and the schema, content and locator versions,
// and never a credential, session, grant or queued operation; it downloads once and its originals' SHA-256 equal the library's.
// The job survives a restart while it waits for its download; the file is sent with its length and needs the session.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { contentHost, fixture, importReady, openBook, operationId, saveProgress, sha256 } from './helpers/books.mjs';
import { expectData, find, postAnnotation, postBookmark, sendJson, tabId, txtRange, txtText } from './helpers/annotations.mjs';
import { createdCollection, changedMembership } from './helpers/organise.mjs';
import { currentJobs, postBackup, readTar, readyBackup } from './helpers/backup.mjs';
import { assertAttachmentHeaders, assertRefused, getBytes } from './helpers/exports.mjs';
import { withRestartableRuntime } from './helpers/annotations.mjs';
import { waitFor } from './helpers/runtime.mjs';

const BOOKS = [
  { upload: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt', format: 'txt' },
  { upload: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub', format: 'epub' },
  { upload: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf', format: 'pdf' },
];

test('AC-005-3 a full backup is one versioned archive of the whole library, with nothing that grants access, and downloads once', async () => {
  await withRestartableRuntime(async (current, cookieOf, restart) => {
    let rt = current();
    let cookie = cookieOf();
    const tab = tabId();
    const sentIds = [];
    const op = (prefix) => {
      const id = operationId(prefix);
      sentIds.push(id);
      return id;
    };

    // A library with a position, a bookmark, a highlight with a note, a collection, a preference and an opened EPUB (a read grant).
    const books = [];
    for (const book of BOOKS) {
      const bytes = fixture(book.file);
      const imported = await importReady(rt, cookie, book.upload, bytes);
      books.push({ ...book, bytes, hash: sha256(bytes), id: imported.book_id });
    }
    const [txt, epub] = books;
    const text = await txtText(rt, cookie, txt.id);
    const locator = { format: 'txt', schema_version: 1, content_version: txt.hash, position: { text_offset: 30 } };
    const saved = await saveProgress(rt, cookie, txt.id, { operationId: op('pos'), expectedRevision: 0, locator });
    assert.equal(saved.status, 200, saved.text.slice(0, 200));
    expectData(await postBookmark(rt, cookie, txt.id, { operation_id: op('bm'), tab_id: tab, locator, label: 'Morning' }), 201, 'a bookmark');
    const tide = find(text, 'Every morning the tide went out');
    expectData(await postAnnotation(rt, cookie, txt.id, { operation_id: op('hl'), tab_id: tab, range: txtRange(txt.hash, text, tide.start, tide.end), color: 'blue', note: 'Tide note' }), 201, 'a highlight');
    const shelf = await createdCollection(rt, cookie, 'Night shelf');
    await changedMembership(rt, cookie, shelf.id, epub.id, true, 'add the EPUB to the shelf');
    const prefs = await sendJson(rt, cookie, 'PUT', '/api/preferences', { operation_id: op('pref'), expected_revision: 0, library_view: 'list' });
    assert.equal(prefs.status, 200, prefs.text.slice(0, 200));
    const grant = JSON.stringify(await openBook(rt, cookie, epub.id));
    const secrets = [...new Set(grant.match(/[A-Za-z0-9_-]{32,}/g) ?? [])].filter((token) => !/^[0-9a-f]+$/.test(token));
    assert.ok(secrets.length > 0, 'the read grant has a token to look for');

    // Starting a backup needs the session and the app's Origin; the content origin cannot.
    const noSession = await sendJson(rt, undefined, 'POST', '/api/backups', { operation_id: operationId('bak') });
    assert.equal(noSession.status, 401);

    const job = await readyBackup(rt, cookie);
    assert.equal(job.kind, 'backup');
    assert.deepEqual(job.progress, { done: 3, total: 3 });
    assert.ok(job.byte_size > 0);

    // Durable: a ready backup waits for its download across a restart.
    rt = await restart();
    cookie = cookieOf();
    assert.equal((await currentJobs(rt, cookie)).backup?.state, 'ready', 'the backup survives a restart');

    // Without the session, or from the content origin, nothing is sent.
    assertRefused(await getBytes(rt, `/api/backups/${job.id}/file`), 401, 'session_expired', 'a backup without a session');
    const fromContent = await getBytes(rt, `/api/backups/${job.id}/file`, { cookie, host: contentHost(rt) });
    assert.notEqual(fromContent.status, 200, 'the content origin does not serve backups');
    assert.equal(fromContent.headers['content-disposition'], undefined);

    const response = await getBytes(rt, `/api/backups/${job.id}/file`, { cookie });
    assert.equal(response.status, 200, response.text.slice(0, 200));
    assertAttachmentHeaders(response, 'application/x-tar', 'the backup');
    assert.match(response.headers['content-disposition'], /filename="readnest-backup-\d{4}-\d{2}-\d{2}-\d{4}\.tar"/);
    assert.equal(response.headers['content-length'], String(response.bytes.length), 'the file is sent with its length');
    assert.equal(response.bytes.length, job.byte_size);

    // One archive: the manifest, the records, then each original by its SHA-256, which is the library's.
    const entries = readTar(response.bytes);
    assert.deepEqual(entries.map((entry) => entry.name), ['readnest-backup/manifest.json', 'readnest-backup/library.json', ...books.map((book) => `readnest-backup/originals/${book.hash}`)]);
    for (const entry of entries) {
      assert.equal(entry.typeflag, '0', `${entry.name} is a regular file`);
      assert.equal(entry.magic, 'ustar\0', `${entry.name} is ustar`);
    }
    for (const [index, book] of books.entries()) {
      const entry = entries[index + 2];
      assert.equal(sha256(entry.bytes), book.hash, `${book.upload}: the original's SHA-256 is the library's`);
      assert.ok(entry.bytes.equals(book.bytes), `${book.upload}: byte for byte`);
    }
    const manifest = JSON.parse(entries[0].bytes.toString('utf8'));
    assert.equal(manifest.format, 'readnest-backup');
    assert.equal(manifest.format_version, 1);
    assert.equal(typeof manifest.app_version, 'string');
    assert.ok(Number.isInteger(manifest.schema_version) && manifest.schema_version >= 8, 'the schema version');
    assert.equal(manifest.processing_version, 1);
    assert.deepEqual(manifest.locator_schema_versions, { txt: 1, epub: 1, pdf: 1 });
    assert.equal(manifest.book_count, 3);
    assert.deepEqual(manifest.library, { path: 'readnest-backup/library.json', byte_size: entries[1].bytes.length, sha256: sha256(entries[1].bytes) });
    assert.deepEqual(manifest.originals, books.map((book) => ({ sha256: book.hash, byte_size: book.bytes.length, format: book.format })));

    const library = JSON.parse(entries[1].bytes.toString('utf8'));
    assert.deepEqual(library.books.map((book) => [book.format, book.content_hash, book.source_filename]), books.map((book) => [book.format, book.hash, book.upload]));
    const archiveIdOf = (book) => library.books.find((entry) => entry.content_hash === book.hash).id;
    assert.deepEqual(library.reading_state.map((state) => [state.book, state.locator]), [[archiveIdOf(txt), locator]]);
    assert.deepEqual(library.bookmarks.map((mark) => [mark.book, mark.label]), [[archiveIdOf(txt), 'Morning']]);
    assert.deepEqual(library.annotations.map((note) => [note.book, note.color, note.note, note.range.quote.exact]), [[archiveIdOf(txt), 'blue', 'Tide note', text.slice(tide.start, tide.end)]]);
    assert.deepEqual(library.collections.map((collection) => collection.name), ['Night shelf']);
    assert.deepEqual(library.collection_books.map((member) => member.book), [archiveIdOf(epub)]);
    assert.equal(library.preferences.library_view, 'list');

    // Never a credential, session, grant or queued operation, and no internal ID or path.
    const all = response.bytes.toString('latin1');
    const session = /readnest_session=([^;]+)/.exec(cookie)?.[1];
    for (const [what, value] of [
      ['the session', session],
      ['the launch token', rt.launchToken],
      ...secrets.map((token) => ['the read grant', token]),
      ...sentIds.map((id) => ['an operation ID', id]),
      ...books.map((book) => ['a book ID', book.id]),
      ['a collection ID', shelf.id],
      ['the backup job ID', job.id],
      ['the data folder', rt.dataDir],
      ['an operation record', 'operation_id'],
      ['a token hash', 'token_hash'],
    ]) {
      assert.ok(value, `${what} to look for`);
      assert.equal(all.includes(value), false, `the archive holds no ${what}`);
    }

    // It downloads once: Readnest keeps no copy.
    await waitFor(async () => (await currentJobs(rt, cookie)).backup?.state === 'downloaded', { what: 'the backup to be downloaded' });
    assert.deepEqual(readdirSync(path.join(rt.dataDir, 'archives')), [], 'no backup is left in the data folder');
    assertRefused(await getBytes(rt, `/api/backups/${job.id}/file`, { cookie }), 404, 'not_found', 'a second download');

    // One archive job at a time, and another backup can be made afterwards.
    const again = await postBackup(rt, cookie);
    assert.equal(again.status, 202);
    const busy = await postBackup(rt, cookie);
    if (busy.status !== 202) assertRefused(busy, 409, 'job_busy', 'a second backup while one is made');
  });
});

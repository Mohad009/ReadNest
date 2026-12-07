// AC-005-1 (DATA-01; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 1, Business rules, Interfaces
// (GET /api/books/:id/download, the safe file name), I26): GET /api/books/:id/download returns the original file with its
// SHA-256 unchanged and a safe file name, only for a ready book of the profile; a deleted or unknown book is the fixed 404.
// A stored file that is not the imported one sends nothing but 409 content_mismatch; the route needs the session and is not
// reachable from the content origin.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { contentHost, fixture, importReady, sha256 } from './helpers/books.mjs';
import { awaitCleaned, deletedBook } from './helpers/deletion.mjs';
import { assertAttachmentHeaders, assertRefused, getBytes, offeredName } from './helpers/exports.mjs';

const BOOKS = [
  { upload: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt', type: 'text/plain', offered: 'the-quiet-tide.txt' },
  { upload: 'The Lantern Walk: a "walk"?.epub', file: 'epub/the-lantern-walk.epub', type: 'application/epub+zip', offered: 'The Lantern Walk_ a _walk__.epub' },
  { upload: 'نهر الدفتر.PDF', file: 'pdf/the-river-notebook.pdf', type: 'application/pdf', offered: 'نهر الدفتر.PDF' },
  { upload: 'nul.txt', file: 'txt/arabic-sample.txt', type: 'text/plain', offered: '_nul.txt' },
];

test('AC-005-1 a ready book downloads byte for byte under a safe file name, and nothing else downloads', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ready = [];
    for (const book of BOOKS) {
      const bytes = fixture(book.file);
      const imported = await importReady(rt, cookie, book.upload, bytes);
      ready.push({ ...book, bytes, bookId: imported.book_id });
    }

    for (const book of ready) {
      const what = `download of ${book.upload}`;
      const response = await getBytes(rt, `/api/books/${book.bookId}/download`, { cookie });
      assert.equal(response.status, 200, `${what}: ${response.status} ${response.text.slice(0, 200)}`);
      assertAttachmentHeaders(response, book.type, what);
      assert.equal(offeredName(response), book.offered, `${what}: the safe file name`);
      assert.equal(sha256(response.bytes), sha256(book.bytes), `${what}: the SHA-256 is unchanged`);
      assert.ok(response.bytes.equals(book.bytes), `${what}: the bytes are unchanged`);
    }

    // Without the session, or from the content origin, nothing is sent.
    const [txt, epub] = ready;
    assertRefused(await getBytes(rt, `/api/books/${txt.bookId}/download`), 401, 'session_expired', 'download without a session');
    const fromContent = await getBytes(rt, `/api/books/${txt.bookId}/download`, { cookie, host: contentHost(rt) });
    assert.notEqual(fromContent.status, 200, 'the content origin does not serve downloads');
    assert.equal(fromContent.headers['content-disposition'], undefined, 'the content origin offers no file');

    // Unknown, malformed and deleted books are the fixed 404 (a malformed ID is 400 before any lookup).
    assertRefused(await getBytes(rt, '/api/books/0f0e0d0c-0b0a-4908-8706-050403020100/download', { cookie }), 404, 'not_found', 'an unknown book');
    assertRefused(await getBytes(rt, '/api/books/..%2F..%2Flibrary.sqlite/download', { cookie }), 400, 'invalid_request', 'a path as an ID');
    await deletedBook(rt, cookie, epub.bookId);
    assertRefused(await getBytes(rt, `/api/books/${epub.bookId}/download`, { cookie }), 404, 'not_found', 'a book being deleted');
    await awaitCleaned(rt, cookie, epub.bookId, 'the deleted EPUB');
    assertRefused(await getBytes(rt, `/api/books/${epub.bookId}/download`, { cookie }), 404, 'not_found', 'a deleted book');

    // A stored original that is not the imported file is never sent (I26).
    const changed = Buffer.from(txt.bytes);
    changed[0] ^= 1;
    writeFileSync(path.join(rt.dataDir, 'books', txt.bookId, 'original'), changed);
    assertRefused(await getBytes(rt, `/api/books/${txt.bookId}/download`, { cookie }), 409, 'content_mismatch', 'a changed original');
  });
});

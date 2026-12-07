// AC-002-3 (UPL-04/08, LOC-05/07, FORMATS.md; docs/specs/DES-0002-epub-pdf-content-frame.md, Untrusted input,
// Interfaces error codes, invariant I9): DRM-marked, encrypted, corrupt, fixed-layout, traversal, over-limit,
// entity-declaring and oversized files each fail with their stable safe error code; no partial book becomes ready,
// no staging or work folder or book_resources row is left, and earlier books and their progress are unchanged.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { WEB_DIR, request, signIn, waitFor, withRuntime } from './helpers/runtime.mjs';
import {
  awaitSettled,
  corpus,
  fixture,
  getProgress,
  importAccepted,
  importOversized,
  importReady,
  leftoverJobFolders,
  listBooks,
  operationId,
  resourceRows,
  saveProgress,
  sha256,
} from './helpers/books.mjs';

const UPLOAD_LIMIT = 100 * 1024 * 1024; // DES-0002, Behaviour 1: EPUB and PDF up to 100 MiB

/** One ready TXT book with a saved position; returns what the library says about it. */
async function seed(rt, cookie) {
  const bytes = readFileSync(path.join(WEB_DIR, 'tests', 'fixtures', 'txt', 'the-quiet-tide.txt'));
  const accepted = await importReady(rt, cookie, 'the-quiet-tide.txt', bytes);
  const saved = await saveProgress(rt, cookie, accepted.book_id, {
    operationId: operationId('seed'),
    expectedRevision: 0,
    locator: { format: 'txt', schema_version: 1, content_version: sha256(bytes), position: { text_offset: 12 } },
  });
  assert.equal(saved.status, 200, saved.text.slice(0, 300));
  // The snapshot is taken after the save, so it includes the saved progress the later checks compare against.
  const book = (await listBooks(rt, cookie)).find((entry) => entry.id === accepted.book_id);
  return { bookId: accepted.book_id, book, progress: await getProgress(rt, cookie, accepted.book_id) };
}

async function assertSeedUnchanged(rt, cookie, seeded) {
  const books = await listBooks(rt, cookie);
  const book = books.find((entry) => entry.id === seeded.bookId);
  assert.deepEqual(book, seeded.book, 'the earlier book is unchanged');
  assert.deepEqual(await getProgress(rt, cookie, seeded.bookId), seeded.progress, 'its saved position is unchanged');
}

async function assertNothingLeft(rt, cookie, bookId, label) {
  await waitFor(
    () => {
      const { staging, work } = leftoverJobFolders(rt.dataDir);
      return staging.length === 0 && work.length === 0;
    },
    { what: `${label}: staging/ and work/ to be empty`, timeoutMs: 15_000 },
  );
  assert.deepEqual(resourceRows(rt.dataDir, bookId), [], `${label}: no book_resources row is left`);
  const listed = (await listBooks(rt, cookie)).some((entry) => entry.id === bookId);
  assert.equal(listed, false, `${label}: the failed book is not listed`);
  const detail = await request(rt, { path: `/api/books/${bookId}/cover`, cookie });
  assert.notEqual(detail.status, 200, `${label}: no cover is served for it`);
}

const REJECTIONS = [
  { label: 'a DRM-marked EPUB (encryption.xml, AES)', name: 'drm-protected.epub', bytes: () => fixture('epub/rejected/drm-protected.epub'), code: 'drm_protected' },
  { label: 'a DRM-marked EPUB (rights.xml)', name: 'rights-protected.epub', bytes: () => fixture('epub/rejected/rights-protected.epub'), code: 'drm_protected' },
  { label: 'an encrypted PDF', name: 'encrypted.pdf', bytes: () => fixture('pdf/rejected/encrypted.pdf'), code: 'encrypted_pdf' },
  { label: 'a corrupt PDF', name: 'corrupt.pdf', bytes: () => fixture('pdf/rejected/corrupt.pdf'), code: 'corrupt_pdf' },
  { label: 'a fixed-layout EPUB', name: 'fixed-layout.epub', bytes: () => fixture('epub/rejected/fixed-layout.epub'), code: 'unsupported_layout' },
  { label: 'an archive with a ../ entry', name: 'traversal.epub', bytes: () => fixture('epub/rejected/traversal.epub'), code: 'invalid_archive' },
  { label: 'an archive with a backslash entry name', name: 'backslash-name.epub', bytes: () => fixture('epub/rejected/backslash-name.epub'), code: 'invalid_archive' },
  { label: 'an XML entity declaration', name: 'entity-declaration.epub', bytes: () => fixture('epub/rejected/entity-declaration.epub'), code: 'invalid_archive' },
  { label: 'a file that is not a ZIP', name: 'not-a-zip.epub', bytes: () => fixture('epub/rejected/not-a-zip.epub'), code: 'invalid_archive' },
  { label: 'a ZIP whose mimetype is not EPUB', name: 'wrong-mimetype.epub', bytes: () => fixture('epub/rejected/wrong-mimetype.epub'), code: 'invalid_archive' },
  { label: 'an entry over the expansion limits (archive bomb)', name: 'heavy-lantern.epub', bytes: () => corpus.bombEpub(), code: 'archive_too_large' },
  { label: 'an archive over the entry limit', name: 'crowded-lantern.epub', bytes: () => corpus.manyEntriesEpub(), code: 'archive_too_large' },
];

for (const rejection of REJECTIONS) {
  test(`AC-002-3 ${rejection.label} fails with ${rejection.code}, leaves nothing behind and changes no other book`, async () => {
    await withRuntime(async (rt) => {
      const cookie = await signIn(rt);
      const seeded = await seed(rt, cookie);
      const accepted = await importAccepted(rt, cookie, rejection.name, rejection.bytes());
      const status = await awaitSettled(rt, cookie, accepted.import_id);
      assert.equal(status.state, 'failed', `${rejection.label}: expected failed, got ${status.state}`);
      assert.equal(status.error_code, rejection.code);
      await assertNothingLeft(rt, cookie, accepted.book_id, rejection.label);
      await assertSeedUnchanged(rt, cookie, seeded);
    });
  });
}

test('AC-002-3 an EPUB or PDF over 100 MiB is refused with 413 file_too_large and nothing is published or left behind', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    for (const name of ['too-big.epub', 'too-big.pdf']) {
      const header = name.endsWith('.pdf') ? Buffer.from('%PDF-1.7\n', 'latin1') : Buffer.from('PK\u0003\u0004', 'latin1');
      const bytes = Buffer.concat([header, Buffer.alloc(UPLOAD_LIMIT + 1 - header.length, 0x20)]);
      const response = await importOversized(rt, cookie, name, bytes);
      assert.equal(response.status, 413, `${name}: ${response.text.slice(0, 300)}`);
      assert.equal(response.json().error.code, 'file_too_large');
    }
    const { staging, work } = leftoverJobFolders(rt.dataDir);
    assert.deepEqual({ staging, work }, { staging: [], work: [] });
    assert.equal((await listBooks(rt, cookie)).length, 1, 'only the earlier book is listed');
    await assertSeedUnchanged(rt, cookie, seeded);
  });
});

test('AC-002-3 error messages are safe: no paths, file names or book text', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const accepted = await importAccepted(rt, cookie, 'secret-diary-name.epub', fixture('epub/rejected/traversal.epub'));
    await awaitSettled(rt, cookie, accepted.import_id);
    const list = await request(rt, { path: `/api/imports/${accepted.import_id}`, cookie });
    assert.doesNotMatch(list.text, /secret-diary-name|escaped|OEBPS|[A-Za-z]:\\|\/staging\/|\/work\//, 'the status carries no name, path or content');
  });
});

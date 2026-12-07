// AC-002-2 (UPL-04/05/06/09, D-029; docs/specs/DES-0002-epub-pdf-content-frame.md, Behaviour 1, Untrusted input,
// Data ownership, invariant I7): a text PDF and an image-only PDF each become a ready book; the library lists format
// pdf with the document title or the file-name title, and the prepared manifest records the page count and whether
// the document has text.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { request, signIn, withRuntime } from './helpers/runtime.mjs';
import { corpus, fixture, importFile, importReady, listBooks, preparedDir, sha256 } from './helpers/books.mjs';

function preparedManifest(dataDir, bookId) {
  const file = path.join(preparedDir(dataDir, bookId), 'manifest.json');
  assert.ok(existsSync(file), 'prepared/manifest.json exists (I7)');
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('AC-002-2 a text PDF becomes ready with its document title and author, page count and text layer', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('pdf/the-river-notebook.pdf');
    const accepted = await importReady(rt, cookie, 'the-river-notebook.pdf', bytes);
    const book = (await listBooks(rt, cookie)).find((entry) => entry.id === accepted.book_id);
    assert.ok(book, 'the ready PDF is listed');
    assert.equal(book.format, 'pdf');
    assert.equal(book.state, 'ready');
    assert.equal(book.title, corpus.RIVER_TITLE, 'the title comes from the document information');
    assert.equal(book.author, corpus.RIVER_AUTHOR);
    assert.equal(book.content_hash, sha256(bytes));
    assert.equal(book.has_cover, false, 'PDF keeps the placeholder cover in M-0002');

    const manifest = preparedManifest(rt.dataDir, accepted.book_id);
    assert.equal(manifest.format, 'pdf');
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.content_version, sha256(bytes));
    assert.equal(manifest.page_count, corpus.RIVER_PAGES);
    assert.equal(manifest.has_text, true);
    assert.ok(Array.isArray(manifest.outline), 'the outline is recorded');
    assert.deepEqual(
      manifest.outline.map((entry) => entry.title),
      corpus.RIVER_OUTLINE,
      'the outline titles are kept in order',
    );

    const cover = await request(rt, { path: `/api/books/${accepted.book_id}/cover`, cookie });
    assert.equal(cover.status, 404, 'no cover for a PDF');
  });
});

test('AC-002-2 an image-only PDF becomes ready, with the file-name title and no text', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('pdf/pictures-of-the-weir.pdf');
    const accepted = await importReady(rt, cookie, 'weir_pictures.pdf', bytes);
    const book = (await listBooks(rt, cookie)).find((entry) => entry.id === accepted.book_id);
    assert.ok(book);
    assert.equal(book.format, 'pdf');
    // The fixture does carry a /Title; either it or the file name is acceptable, but never an empty title.
    assert.ok(['Pictures of the Weir', 'Weir pictures'].includes(book.title), `title: ${book.title}`);
    const manifest = preparedManifest(rt.dataDir, accepted.book_id);
    assert.equal(manifest.page_count, corpus.SCANNED_PAGES);
    assert.equal(manifest.has_text, false, 'an image-only PDF has no text layer');
  });
});

test('AC-002-2 importing the same PDF bytes again reports the existing book', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('pdf/the-river-notebook.pdf');
    const accepted = await importReady(rt, cookie, 'the-river-notebook.pdf', bytes);
    const again = await importFile(rt, cookie, 'another-name.pdf', bytes);
    assert.equal(again.status, 200, again.text.slice(0, 300));
    assert.deepEqual(again.json().data, { duplicate_of: accepted.book_id });
  });
});

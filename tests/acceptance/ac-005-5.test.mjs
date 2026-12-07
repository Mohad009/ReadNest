// AC-005-5 (DATA-06 acceptance; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 4 to 6, Data ownership
// (the replace), I29): a library restored into a fresh data folder shows the same books, originals (byte hashes), notes with anchors,
// collections and positions as the library backed up. The milestone's measure: make a backup, delete half the library, restore the
// backup on a second install, and the library is as it was at the backup, with the originals byte for byte the same.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, getBook, getProgress, importReady, listBooks, operationId, saveProgress, sha256 } from './helpers/books.mjs';
import {
  bodyTextContent,
  epubPublication,
  epubRange,
  expectData,
  find,
  listAnnotations,
  listBookmarks,
  postAnnotation,
  postBookmark,
  sendJson,
  tabId,
  txtRange,
  txtText,
} from './helpers/annotations.mjs';
import { changedMembership, collectionList, createdCollection, patchedBook } from './helpers/organise.mjs';
import { confirmRestore, downloadedBackup, settledRestore } from './helpers/backup.mjs';
import { getBytes } from './helpers/exports.mjs';
import { signIn, startRuntime, waitFor } from './helpers/runtime.mjs';

const BOOKS = [
  { upload: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt', format: 'txt' },
  { upload: 'the-long-walk.txt', file: 'txt/the-long-walk.txt', format: 'txt' },
  { upload: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub', format: 'epub' },
  { upload: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf', format: 'pdf' },
];

/** Everything the reader sees of a library, by content hash (the restore gives every record a new ID). */
async function snapshot(rt, cookie) {
  const books = await listBooks(rt, cookie);
  const byId = new Map(books.map((book) => [book.id, book.content_hash]));
  const out = { books: {}, collections: [], preferences: null };
  for (const book of books) {
    const download = await getBytes(rt, `/api/books/${book.id}/download`, { cookie });
    assert.equal(download.status, 200, `download ${book.title}`);
    const progress = await getProgress(rt, cookie, book.id);
    const marks = await listBookmarks(rt, cookie, book.id);
    const notes = book.format === 'pdf' ? [] : await listAnnotations(rt, cookie, book.id);
    out.books[book.content_hash] = {
      title: book.title,
      author: book.author,
      format: book.format,
      reading_status: book.reading_status,
      favorite: book.favorite,
      direction_override: book.direction_override,
      original: sha256(download.bytes),
      position: progress.locator,
      bookmarks: marks.map((mark) => [mark.label, mark.locator, mark.created_at]),
      highlights: notes.map((note) => [note.range, note.color, note.note, note.created_at, note.updated_at]),
      collections: book.collection_ids.length,
    };
  }
  const collections = await collectionList(rt, cookie);
  for (const collection of collections) {
    const members = books.filter((book) => book.collection_ids.includes(collection.id)).map((book) => byId.get(book.id)).sort();
    out.collections.push({ name: collection.name, book_count: collection.book_count, members });
  }
  const preferences = await sendJson(rt, cookie, 'GET', '/api/preferences');
  assert.equal(preferences.status, 200);
  const { revision: _revision, ...settings } = preferences.json().data;
  out.preferences = settings;
  return out;
}

test('AC-005-5 a backup restored into a fresh data folder brings back the same books, originals, notes with anchors, collections and positions', async () => {
  const first = await startRuntime();
  let second = null;
  try {
    const cookie = await signIn(first);
    const tab = tabId();
    const books = [];
    for (const book of BOOKS) {
      const bytes = fixture(book.file);
      const imported = await importReady(first, cookie, book.upload, bytes);
      books.push({ ...book, bytes, hash: sha256(bytes), id: imported.book_id });
    }
    const [tide, walk, epub, pdf] = books;

    // Positions in each format.
    const text = await txtText(first, cookie, tide.id);
    const { hrefs, resource } = await epubPublication(first, cookie, epub.id);
    const chapter = hrefs[hrefs.length > 1 ? 1 : 0];
    const chapterText = bodyTextContent(await resource(chapter));
    const positions = [
      [tide, { format: 'txt', schema_version: 1, content_version: tide.hash, position: { text_offset: 120 } }],
      [epub, { format: 'epub', schema_version: 1, content_version: epub.hash, position: { href: chapter, progression: 0.4 }, total_progression: 0.5 }],
      [pdf, { format: 'pdf', schema_version: 1, content_version: pdf.hash, position: { page: 2, offset_y: 0.25 } }],
    ];
    for (const [book, locator] of positions) {
      const saved = await saveProgress(first, cookie, book.id, { operationId: operationId('pos'), expectedRevision: 0, locator });
      assert.equal(saved.status, 200, `${book.upload}: ${saved.text.slice(0, 200)}`);
    }
    // Bookmarks, highlights with notes (TXT and EPUB), edits, a favourite, collections and preferences.
    expectData(await postBookmark(first, cookie, tide.id, { operation_id: operationId('bm'), tab_id: tab, locator: positions[0][1], label: 'Harbour' }), 201, 'a TXT bookmark');
    expectData(await postBookmark(first, cookie, pdf.id, { operation_id: operationId('bm'), tab_id: tab, locator: positions[2][1], label: 'Page two' }), 201, 'a PDF bookmark');
    const tideSpan = find(text, 'Every morning the tide went out');
    expectData(await postAnnotation(first, cookie, tide.id, { operation_id: operationId('hl'), tab_id: tab, range: txtRange(tide.hash, text, tideSpan.start, tideSpan.end), color: 'blue', note: 'Line one\nLine two' }), 201, 'a TXT highlight');
    const start = chapterText.search(/\S/);
    expectData(await postAnnotation(first, cookie, epub.id, { operation_id: operationId('hl'), tab_id: tab, range: epubRange(epub.hash, chapter, chapterText, start, start + 12), color: 'yellow', note: '' }), 201, 'an EPUB highlight');
    await patchedBook(first, cookie, tide.id, (await getBook(first, cookie, tide.id)).revision, { title: 'The Quiet Tide (annotated)', author: 'A. Reader', favorite: true }, 'edit the TXT book');
    await patchedBook(first, cookie, pdf.id, (await getBook(first, cookie, pdf.id)).revision, { reading_status: 'finished' }, 'finish the PDF');
    const direction = await sendJson(first, cookie, 'PUT', `/api/books/${epub.id}/direction`, { operation_id: operationId('dir'), expected_revision: 0, direction: 'rtl' });
    assert.equal(direction.status, 200, direction.text.slice(0, 200));
    const shelf = await createdCollection(first, cookie, 'Night shelf');
    const empty = await createdCollection(first, cookie, 'Empty one');
    assert.ok(empty.id);
    await changedMembership(first, cookie, shelf.id, epub.id, true, 'EPUB on the shelf');
    await changedMembership(first, cookie, shelf.id, tide.id, true, 'TXT on the shelf');
    const prefs = await sendJson(first, cookie, 'PUT', '/api/preferences', {
      operation_id: operationId('pref'),
      expected_revision: 0,
      theme: 'sepia',
      font_size: 22,
      font_family: 'serif',
      line_height: 1.8,
      page_width: 'narrow',
      library_view: 'list',
      library_sort: 'author',
    });
    assert.equal(prefs.status, 200, prefs.text.slice(0, 200));

    const backedUp = await snapshot(first, cookie);
    assert.equal(Object.keys(backedUp.books).length, 4);
    const archive = await downloadedBackup(first, cookie);

    // Half the library is deleted after the backup.
    for (const book of [walk, pdf]) {
      const deleted = await sendJson(first, cookie, 'DELETE', `/api/books/${book.id}`, { operation_id: operationId('del') });
      assert.equal(deleted.status, 202, deleted.text.slice(0, 200));
    }
    assert.equal((await listBooks(first, cookie)).length, 2);

    // A second install with a fresh data folder: restore, see what it holds, confirm.
    second = await startRuntime();
    const cookie2 = await signIn(second);
    const staged = await settledRestore(second, cookie2, archive);
    assert.equal(staged.state, 'staged', JSON.stringify(staged));
    assert.deepEqual(staged.summary.backup, { books: 4, highlights: 2, bookmarks: 2, collections: 2 });
    assert.deepEqual(staged.summary.library, { books: 0, highlights: 0, bookmarks: 0, collections: 0 });
    const confirmed = await confirmRestore(second, cookie2, staged.id);
    assert.equal(confirmed.status, 200, confirmed.text.slice(0, 200));
    assert.equal(confirmed.json().data.state, 'done');

    const restored = await snapshot(second, cookie2);
    assert.deepEqual(restored, backedUp, 'the restored library is the library at the backup');
    for (const book of books) assert.equal(restored.books[book.hash].original, book.hash, `${book.upload}: the original, byte for byte`);

    // Restored into the first install too, over the half-deleted library: it is again as it was at the backup.
    const again = await settledRestore(first, cookie, archive);
    assert.equal(again.state, 'staged', JSON.stringify(again));
    assert.deepEqual(again.summary.library, { books: 2, highlights: 2, bookmarks: 1, collections: 2 });
    assert.equal((await confirmRestore(first, cookie, again.id)).status, 200);
    await waitFor(async () => (await listBooks(first, cookie)).length === 4, { what: 'the restored library' });
    assert.deepEqual(await snapshot(first, cookie), backedUp, 'restored over the changed library');
  } finally {
    await second?.stop();
    await first.stop();
  }
});

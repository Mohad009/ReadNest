// AC-003-1 (ANN-01/04, LOC-03, D-029; docs/specs/DES-0003-bookmarks-notes-search.md, Interfaces (bookmark routes),
// Data ownership (bookmarks, sort_key, I14, I15)): a bookmark can be created in a TXT, an EPUB and a PDF book at a
// valid locator with a label, listed in reading order, renamed with its revision and deleted; each change is
// acknowledged with a new revision only after a durable commit, and after the runtime restarts on the same data
// directory the list is the same; replaying a create with the same operation_id returns the same bookmark and makes
// no second one; a locator whose format, content_version, href, page or offset does not match the book gets 422
// invalid_locator, and a label over 200 characters is refused.
//
// The restart kills the runtime outright straight after the last acknowledgement (as AC-001-5 does), so only what was
// committed durably can be listed afterwards.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRuntime, signIn } from './helpers/runtime.mjs';
import { corpus, fixture, importReady, operationId, sha256 } from './helpers/books.mjs';
import {
  assertRecordShape,
  deleteBookmark,
  epubPublication,
  expectData,
  expectRefused,
  listBookmarks,
  patchBookmark,
  postBookmark,
  tabId,
  txtText,
  withRestartableRuntime,
} from './helpers/annotations.mjs';

const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };
const PDF = { name: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf' };

function txtLocator(bytes, offset) {
  return { format: 'txt', schema_version: 1, content_version: sha256(bytes), position: { text_offset: offset } };
}
function epubLocator(bytes, href, progression) {
  return { format: 'epub', schema_version: 1, content_version: sha256(bytes), position: { href, progression } };
}
function pdfLocator(bytes, page, offsetY) {
  return { format: 'pdf', schema_version: 1, content_version: sha256(bytes), position: { page, offset_y: offsetY } };
}

/** The three books, imported, with valid locators in a deliberately shuffled order and the reading order they sort to. */
async function threeBooks(rt, cookie) {
  const txtBytes = fixture(TXT.file);
  const epubBytes = fixture(EPUB.file);
  const pdfBytes = fixture(PDF.file);
  const txt = await importReady(rt, cookie, TXT.name, txtBytes);
  const epub = await importReady(rt, cookie, EPUB.name, epubBytes);
  const pdf = await importReady(rt, cookie, PDF.name, pdfBytes);
  const text = await txtText(rt, cookie, txt.book_id);
  const { hrefs } = await epubPublication(rt, cookie, epub.book_id);
  assert.ok(hrefs.length >= 3, 'three chapters in the reading order');
  return [
    {
      what: 'TXT',
      bookId: txt.book_id,
      bytes: txtBytes,
      // [locator, label] in the order they are created; `order` lists their indexes in reading order.
      marks: [
        [txtLocator(txtBytes, Math.floor(text.length * 0.8)), 'He laughed, and for a while'],
        [txtLocator(txtBytes, 20), 'Every morning the tide went out'],
        [txtLocator(txtBytes, Math.floor(text.length * 0.4)), 'She had been told that the harbour'],
      ],
      order: [1, 2, 0],
    },
    {
      what: 'EPUB',
      bookId: epub.book_id,
      bytes: epubBytes,
      marks: [
        [epubLocator(epubBytes, hrefs[2], 0.3), 'Chapter 3. The hilltop'],
        [epubLocator(epubBytes, hrefs[0], 0.5), 'Chapter 1. The harbour steps'],
        [epubLocator(epubBytes, hrefs[1], 0.9), 'Chapter 2. The lettered stones'],
        [epubLocator(epubBytes, hrefs[0], 0.1), 'Chapter 1. The harbour steps'],
      ],
      order: [3, 1, 2, 0],
    },
    {
      what: 'PDF',
      bookId: pdf.book_id,
      bytes: pdfBytes,
      marks: [
        [pdfLocator(pdfBytes, 3, 0.1), 'Page 3'],
        [pdfLocator(pdfBytes, 1, 0.8), 'Page 1'],
        [pdfLocator(pdfBytes, 2, 0), 'Page 2'],
        [pdfLocator(pdfBytes, 1, 0.2), 'Page 1'],
      ],
      order: [3, 1, 2, 0],
    },
  ];
}

test('AC-003-1 bookmarks in a TXT, an EPUB and a PDF book are created, listed in reading order, renamed and deleted, and the list survives a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const books = await threeBooks(current(), cookie());
    const tab = tabId();
    const before = new Map();
    for (const book of books) {
      assert.deepEqual(await listBookmarks(current(), cookie(), book.bookId), [], `${book.what}: no bookmarks at first`);

      const created = [];
      for (const [locator, label] of book.marks) {
        const data = expectData(await postBookmark(current(), cookie(), book.bookId, { operation_id: operationId('bm'), tab_id: tab, locator, label }), 201, `${book.what}: create ${label}`);
        assertRecordShape(data, ['locator', 'label'], `${book.what} bookmark`);
        assert.deepEqual(data.locator, locator, `${book.what}: the bookmark keeps its locator`);
        assert.equal(data.label, label);
        assert.equal(data.updated_in, tab, `${book.what}: updated_in is the tab that made it`);
        created.push(data);
      }
      assert.equal(new Set(created.map((b) => b.id)).size, created.length, `${book.what}: every create makes its own bookmark`);

      const listed = await listBookmarks(current(), cookie(), book.bookId);
      assert.deepEqual(listed.map((b) => b.id), book.order.map((i) => created[i].id), `${book.what}: listed in reading order, not in the order made`);
      assert.deepEqual(listed.map((b) => b.locator), book.order.map((i) => book.marks[i][0]), `${book.what}: the listed locators are the saved ones`);

      // Rename the second in reading order with its revision.
      const target = created[book.order[1]];
      const renamed = expectData(
        await patchBookmark(current(), cookie(), target.id, { operation_id: operationId('bm'), expected_revision: target.revision, tab_id: tab, label: `Renamed in ${book.what}` }),
        200,
        `${book.what}: rename`,
      );
      assert.equal(renamed.id, target.id);
      assert.equal(renamed.label, `Renamed in ${book.what}`);
      assert.ok(renamed.revision > target.revision, `${book.what}: a rename gets a new revision (${target.revision} then ${renamed.revision})`);
      assert.deepEqual(renamed.locator, target.locator, `${book.what}: a rename keeps the locator`);

      // Delete the last in reading order with its revision.
      const doomed = created[book.order[book.order.length - 1]];
      const removed = expectData(
        await deleteBookmark(current(), cookie(), doomed.id, { operation_id: operationId('bm'), expected_revision: doomed.revision, tab_id: tab }),
        200,
        `${book.what}: delete`,
      );
      assert.equal(removed.id, doomed.id);
      assert.ok(removed.revision > doomed.revision, `${book.what}: a delete gets a new revision`);
      assert.ok(!Number.isNaN(Date.parse(removed.deleted_at)), `${book.what}: the delete reports deleted_at`);

      const after = await listBookmarks(current(), cookie(), book.bookId);
      assert.deepEqual(after.map((b) => b.id), book.order.slice(0, -1).map((i) => created[i].id), `${book.what}: the deleted bookmark is no longer listed`);
      assert.equal(after.find((b) => b.id === target.id).label, `Renamed in ${book.what}`, `${book.what}: the list shows the new label`);
      assert.equal(after.find((b) => b.id === target.id).revision, renamed.revision);
      before.set(book.bookId, after);
    }

    await restart();
    for (const book of books) {
      assert.deepEqual(await listBookmarks(current(), cookie(), book.bookId), before.get(book.bookId), `${book.what}: the same bookmarks, labels and revisions after a restart`);
    }
  });
});

test('AC-003-1 the bookmark list pages in reading order with its cursor', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture(PDF.file);
    const pdf = await importReady(rt, cookie, PDF.name, bytes);
    const tab = tabId();
    const made = [];
    for (const [page, offsetY] of [[3, 0.5], [1, 0.5], [2, 0.5], [1, 0.1], [3, 0.2]]) {
      made.push(expectData(await postBookmark(rt, cookie, pdf.book_id, { operation_id: operationId('bm'), tab_id: tab, locator: pdfLocator(bytes, page, offsetY), label: `Page ${page}` }), 201, `create page ${page}`));
    }
    const paged = await listBookmarks(rt, cookie, pdf.book_id, { limit: 2 });
    assert.deepEqual(
      paged.map((b) => [b.locator.position.page, b.locator.position.offset_y]),
      [[1, 0.1], [1, 0.5], [2, 0.5], [3, 0.2], [3, 0.5]],
      'every bookmark once, by page and then position down the page, across pages of two',
    );
    assert.equal(paged.length, made.length);
  });
});

test('AC-003-1 replaying a bookmark create with the same operation_id returns the same bookmark and makes no second one', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const books = await threeBooks(current(), cookie());
    const tab = tabId();
    const sent = [];
    for (const book of books) {
      const [locator, label] = book.marks[0];
      const body = { operation_id: operationId('bm'), tab_id: tab, locator, label };
      const first = expectData(await postBookmark(current(), cookie(), book.bookId, body), 201, `${book.what}: create`);
      const replay = expectData(await postBookmark(current(), cookie(), book.bookId, body), 200, `${book.what}: the replayed create`);
      assert.deepEqual(replay, first, `${book.what}: the replay returns the same bookmark`);
      assert.equal((await listBookmarks(current(), cookie(), book.bookId)).length, 1, `${book.what}: one bookmark, not two`);
      sent.push([book, body, first]);
    }

    // A retry can arrive after a restart too (DES-0001: the operation record is durable).
    await restart();
    for (const [book, body, first] of sent) {
      const replay = expectData(await postBookmark(current(), cookie(), book.bookId, body), 200, `${book.what}: the replayed create after a restart`);
      assert.deepEqual(replay, first, `${book.what}: the same bookmark after a restart`);
      assert.equal((await listBookmarks(current(), cookie(), book.bookId)).length, 1, `${book.what}: still one bookmark`);
    }
  });
});

test('AC-003-1 a bookmark locator that does not match its book gets 422 invalid_locator and nothing is saved', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const [txt, epub, pdf] = await threeBooks(rt, cookie);
    const textLength = (await txtText(rt, cookie, txt.bookId)).length;
    const { hrefs } = await epubPublication(rt, cookie, epub.bookId);
    const txtOk = txtLocator(txt.bytes, 10);
    const epubOk = epubLocator(epub.bytes, hrefs[0], 0.2);
    const pdfOk = pdfLocator(pdf.bytes, 1, 0.5);

    const bad = [
      [txt, { ...epubOk, content_version: sha256(txt.bytes) }, 'an EPUB locator on a TXT book'],
      [txt, { ...txtOk, content_version: sha256(epub.bytes) }, 'another book’s content_version on a TXT book'],
      [txt, txtLocator(txt.bytes, textLength + 1), 'a TXT offset past the end of the text'],
      [txt, txtLocator(txt.bytes, -1), 'a negative TXT offset'],
      [txt, txtLocator(txt.bytes, 2.5), 'a fractional TXT offset'],
      [epub, { ...pdfOk, content_version: sha256(epub.bytes) }, 'a PDF locator on an EPUB'],
      [epub, { ...epubOk, content_version: sha256(pdf.bytes) }, 'another book’s content_version on an EPUB'],
      [epub, epubLocator(epub.bytes, 'OEBPS/not-in-the-book.xhtml', 0.2), 'an href outside the reading order'],
      [epub, epubLocator(epub.bytes, '../package.opf', 0.2), 'an href that escapes the publication'],
      [epub, epubLocator(epub.bytes, hrefs[0], 1.5), 'a progression above 1'],
      [pdf, { ...txtOk, content_version: sha256(pdf.bytes) }, 'a TXT locator on a PDF'],
      [pdf, { ...pdfOk, content_version: sha256(txt.bytes) }, 'another book’s content_version on a PDF'],
      [pdf, pdfLocator(pdf.bytes, 0, 0), 'page 0'],
      [pdf, pdfLocator(pdf.bytes, corpus.RIVER_PAGES + 1, 0), 'a page past the end'],
      [pdf, pdfLocator(pdf.bytes, 1, 1.5), 'an offset past the bottom of the page'],
    ];
    const tab = tabId();
    for (const [book, locator, what] of bad) {
      const response = await postBookmark(rt, cookie, book.bookId, { operation_id: operationId('bad'), tab_id: tab, locator, label: 'A bookmark' });
      assert.equal(response.status, 422, `${what}: ${response.status} ${response.text.slice(0, 200)}`);
      assert.equal(response.json().error.code, 'invalid_locator', what);
    }
    for (const book of [txt, epub, pdf]) assert.deepEqual(await listBookmarks(rt, cookie, book.bookId), [], `${book.what}: nothing was saved`);
  });
});

test('AC-003-1 a bookmark label over 200 characters is refused on create and on rename, and one of 200 is kept', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture(TXT.file);
    const txt = await importReady(rt, cookie, TXT.name, bytes);
    const tab = tabId();

    const long = await postBookmark(rt, cookie, txt.book_id, { operation_id: operationId('bm'), tab_id: tab, locator: txtLocator(bytes, 5), label: 'L'.repeat(201) });
    expectRefused(long, 'a 201-character label');
    assert.deepEqual(await listBookmarks(rt, cookie, txt.book_id), [], 'nothing was saved');

    const label = 'L'.repeat(200);
    const kept = expectData(await postBookmark(rt, cookie, txt.book_id, { operation_id: operationId('bm'), tab_id: tab, locator: txtLocator(bytes, 5), label }), 201, 'a 200-character label');
    assert.equal(kept.label, label);

    const rename = await patchBookmark(rt, cookie, kept.id, { operation_id: operationId('bm'), expected_revision: kept.revision, tab_id: tab, label: 'R'.repeat(201) });
    expectRefused(rename, 'a rename to 201 characters');
    const listed = await listBookmarks(rt, cookie, txt.book_id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].label, label, 'the label is unchanged');
    assert.equal(listed[0].revision, kept.revision, 'the revision is unchanged');
  });
});

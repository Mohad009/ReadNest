// AC-003-2 (ANN-02/04, LOC-03; docs/specs/DES-0003-bookmarks-notes-search.md, Interfaces (annotation routes), Data
// ownership (annotations, ranges, sort_key, I14, I15, I18), Business rules (plain text)): a highlight with a yellow,
// green or blue colour and a plain-text note can be created on a TXT range and on an EPUB range with its quote,
// listed in reading order, have its colour and note changed with its revision, and be deleted; after a restart the
// list is the same; a TXT range whose quote does not equal the book text at its offsets, an EPUB href outside the
// reading order, a range over 4,000 characters, a note over 10,000 characters and a colour outside the palette are
// refused; a highlight on a PDF book gets 422 unsupported_annotation; note text with markup is returned exactly as sent.
//
// TXT offsets index GET /api/books/:id/text (txt-norm-v1). EPUB offsets index the textContent of the prepared
// resource's body, read here from the content host under a read grant, as the frame reads it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { corpus, fixture, importReady, operationId, sha256 } from './helpers/books.mjs';
import {
  assertRecordShape,
  bodyTextContent,
  deleteAnnotation,
  epubPublication,
  epubRange,
  expectData,
  expectRefused,
  find,
  listAnnotations,
  patchAnnotation,
  postAnnotation,
  tabId,
  txtRange,
  txtText,
  withRestartableRuntime,
} from './helpers/annotations.mjs';

const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };

/** An imported TXT book, its bytes and its normalised text. */
async function txtBook(rt, cookie, name, bytes) {
  const book = await importReady(rt, cookie, name, bytes);
  return { bookId: book.book_id, bytes, text: await txtText(rt, cookie, book.book_id) };
}

/** An imported EPUB, its bytes, its reading order, and the body text of the chapter whose href matches. */
async function epubBook(rt, cookie, name, bytes) {
  const book = await importReady(rt, cookie, name, bytes);
  const publication = await epubPublication(rt, cookie, book.book_id);
  const chapter = async (pattern) => {
    const href = publication.hrefs.find((h) => pattern.test(h));
    assert.ok(href, `the reading order has ${pattern}`);
    return { href, text: bodyTextContent(await publication.resource(href)) };
  };
  return { bookId: book.book_id, bytes, hrefs: publication.hrefs, chapter };
}

function create(rt, cookie, bookId, tab, range, color, note = '') {
  return postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: tab, range, color, note });
}

test('AC-003-2 highlights on TXT and EPUB ranges are created, listed in reading order, recoloured, annotated and deleted, and the list survives a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const txt = await txtBook(current(), cookie(), TXT.name, fixture(TXT.file));
    const epub = await epubBook(current(), cookie(), EPUB.name, fixture(EPUB.file));
    const one = await epub.chapter(/chapter-1/);
    const three = await epub.chapter(/chapter-3/);
    const txtVersion = sha256(txt.bytes);
    const epubVersion = sha256(epub.bytes);
    const at = (text, exact) => {
      const { start, end } = find(text, exact);
      return [start, end];
    };

    const books = [
      {
        what: 'TXT',
        bookId: txt.bookId,
        // [range, colour, note] in the order they are created; `order` lists their indexes in reading order.
        marks: [
          [txtRange(txtVersion, txt.text, ...at(txt.text, 'the lamp on the breakwater went pale')), 'green', 'The lamp at dawn.'],
          [txtRange(txtVersion, txt.text, ...at(txt.text, '"The sea is earlier," she said.')), 'blue', ''],
          [txtRange(txtVersion, txt.text, ...at(txt.text, 'Every morning the tide went out')), 'yellow', 'The first line.'],
        ],
        order: [2, 0, 1],
      },
      {
        what: 'EPUB',
        bookId: epub.bookId,
        marks: [
          [epubRange(epubVersion, three.href, three.text, ...at(three.text, corpus.LANTERN_INTERNAL_LINK.targetText)), 'blue', 'The view from the top.'],
          [epubRange(epubVersion, one.href, one.text, ...at(one.text, 'Mira stopped at the first lettered stone.')), 'green', ''],
          [epubRange(epubVersion, one.href, one.text, ...at(one.text, 'Mira looked up at the long climb ahead.')), 'yellow', 'Four hundred steps.'],
        ],
        order: [2, 1, 0],
      },
    ];

    const tab = tabId();
    const before = new Map();
    for (const book of books) {
      assert.deepEqual(await listAnnotations(current(), cookie(), book.bookId), [], `${book.what}: no highlights at first`);
      const created = [];
      for (const [range, color, note] of book.marks) {
        const data = expectData(await create(current(), cookie(), book.bookId, tab, range, color, note), 201, `${book.what}: create a ${color} highlight`);
        assertRecordShape(data, ['kind', 'range', 'color', 'note'], `${book.what} highlight`);
        assert.equal(data.kind, 'highlight');
        assert.deepEqual(data.range, range, `${book.what}: the highlight keeps its range and quote`);
        assert.equal(data.color, color);
        assert.equal(data.note, note);
        assert.equal(data.updated_in, tab);
        created.push(data);
      }
      const listed = await listAnnotations(current(), cookie(), book.bookId);
      assert.deepEqual(listed.map((h) => h.id), book.order.map((i) => created[i].id), `${book.what}: listed in reading order, not in the order made`);

      // Change the colour of the first in reading order, then the note of the second, each with its revision.
      const first = created[book.order[0]];
      const recoloured = expectData(
        await patchAnnotation(current(), cookie(), first.id, { operation_id: operationId('hl'), expected_revision: first.revision, tab_id: tab, color: 'blue' }),
        200,
        `${book.what}: change the colour`,
      );
      assert.equal(recoloured.color, 'blue');
      assert.equal(recoloured.note, first.note, `${book.what}: a colour change keeps the note`);
      assert.ok(recoloured.revision > first.revision, `${book.what}: a colour change gets a new revision`);

      const second = created[book.order[1]];
      const annotated = expectData(
        await patchAnnotation(current(), cookie(), second.id, { operation_id: operationId('hl'), expected_revision: second.revision, tab_id: tab, note: `A note added in ${book.what}.` }),
        200,
        `${book.what}: change the note`,
      );
      assert.equal(annotated.note, `A note added in ${book.what}.`);
      assert.equal(annotated.color, second.color, `${book.what}: a note change keeps the colour`);
      assert.deepEqual(annotated.range, second.range, `${book.what}: a note change keeps the range`);
      assert.ok(annotated.revision > second.revision);

      // Delete the last in reading order.
      const doomed = created[book.order[2]];
      const removed = expectData(
        await deleteAnnotation(current(), cookie(), doomed.id, { operation_id: operationId('hl'), expected_revision: doomed.revision, tab_id: tab }),
        200,
        `${book.what}: delete`,
      );
      assert.equal(removed.id, doomed.id);
      assert.ok(removed.revision > doomed.revision);
      assert.ok(!Number.isNaN(Date.parse(removed.deleted_at)), `${book.what}: the delete reports deleted_at`);

      const after = await listAnnotations(current(), cookie(), book.bookId);
      assert.deepEqual(after.map((h) => h.id), [first.id, second.id], `${book.what}: the deleted highlight is no longer listed`);
      assert.equal(after[0].color, 'blue');
      assert.equal(after[1].note, `A note added in ${book.what}.`);
      before.set(book.bookId, after);
    }

    await restart();
    for (const book of books) {
      assert.deepEqual(await listAnnotations(current(), cookie(), book.bookId), before.get(book.bookId), `${book.what}: the same highlights, colours, notes and revisions after a restart`);
    }
  });
});

test('AC-003-2 note text with markup, and Arabic quotes and notes, are returned exactly as sent', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const txt = await txtBook(current(), cookie(), 'arabic-sample.txt', fixture('txt/arabic-sample.txt'));
    const epub = await epubBook(current(), cookie(), 'arabic-lantern.epub', fixture('epub/arabic-lantern.epub'));
    const chapter = await epub.chapter(/chapter-1/);
    const word = corpus.ARABIC_SEARCH[0].written;
    const tab = tabId();

    const markup = `<b>bold</b> & <i>it</i> <script>alert("x")</script> <img src=x onerror="alert(1)"> &amp; &lt;p&gt; 'quoted'\nسطرٌ ثانٍ\tمع علامة`;
    const txtHit = find(txt.text, word);
    const txtHighlight = expectData(await create(current(), cookie(), txt.bookId, tab, txtRange(sha256(txt.bytes), txt.text, txtHit.start, txtHit.end), 'yellow', markup), 201, 'an Arabic TXT highlight with a markup note');
    assert.equal(txtHighlight.note, markup, 'the note is returned exactly as sent');
    assert.equal(txtHighlight.range.quote.exact, word, 'the quote with its diacritics is returned exactly');

    const epubHit = find(chapter.text, corpus.ARABIC_DIACRITICS_PASSAGE);
    const epubHighlight = expectData(
      await create(current(), cookie(), epub.bookId, tab, epubRange(sha256(epub.bytes), chapter.href, chapter.text, epubHit.start, epubHit.end), 'green', 'ملاحظة <em>قصيرة</em>'),
      201,
      'an Arabic EPUB highlight',
    );
    assert.equal(epubHighlight.note, 'ملاحظة <em>قصيرة</em>');
    assert.equal(epubHighlight.range.quote.exact, corpus.ARABIC_DIACRITICS_PASSAGE);

    const edited = `${markup}\n<a href="javascript:alert(2)">link</a>`;
    const patched = expectData(
      await patchAnnotation(current(), cookie(), txtHighlight.id, { operation_id: operationId('hl'), expected_revision: txtHighlight.revision, tab_id: tab, note: edited }),
      200,
      'edit the note',
    );
    assert.equal(patched.note, edited);

    // A note of exactly 10,000 characters is kept whole.
    const longest = 'n'.repeat(10_000);
    const full = expectData(await create(current(), cookie(), epub.bookId, tab, epubRange(sha256(epub.bytes), chapter.href, chapter.text, epubHit.start, epubHit.end), 'blue', longest), 201, 'a 10,000-character note');
    assert.equal(full.note.length, 10_000);

    await restart();
    const txtListed = await listAnnotations(current(), cookie(), txt.bookId);
    assert.equal(txtListed.length, 1);
    assert.equal(txtListed[0].note, edited, 'the edited markup note after a restart');
    assert.equal(txtListed[0].range.quote.exact, word);
    const epubListed = await listAnnotations(current(), cookie(), epub.bookId);
    assert.deepEqual(epubListed.map((h) => h.note).sort(), [longest, 'ملاحظة <em>قصيرة</em>'].sort());
  });
});

test('AC-003-2 an invalid highlight is refused and nothing is saved', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const txt = await txtBook(rt, cookie, TXT.name, fixture(TXT.file));
    const epub = await epubBook(rt, cookie, EPUB.name, fixture(EPUB.file));
    // A TXT book long enough for a range of 4,001 characters whose quote is the book's own text.
    const longBytes = Buffer.from(`${Array.from({ length: 90 }, (_, i) => `Line ${i + 1}. The long tide came in and went out again over the flat grey sand.`).join('\n')}\n`, 'utf8');
    const long = await txtBook(rt, cookie, 'the-long-tide.txt', longBytes);
    assert.ok(long.text.length > 4_001, 'the long TXT book is long enough');
    const one = await epub.chapter(/chapter-1/);
    assert.ok(one.text.length > 4_001, 'chapter 1 is long enough');

    const txtVersion = sha256(txt.bytes);
    const epubVersion = sha256(epub.bytes);
    const hit = find(txt.text, 'Every morning the tide went out');
    const txtOk = txtRange(txtVersion, txt.text, hit.start, hit.end);
    const epubHit = find(one.text, 'Mira stopped at the first lettered stone.');
    const epubOk = epubRange(epubVersion, one.href, one.text, epubHit.start, epubHit.end);
    const end = txt.text.length;

    const bad = [
      [txt, txtOk, 'red', '', 'a colour outside the palette'],
      [txt, txtOk, 'Yellow', '', 'a colour spelled outside the palette'],
      [txt, txtOk, '#ffff00', '', 'a colour as a CSS value'],
      [txt, txtOk, 'yellow', 'n'.repeat(10_001), 'a note over 10,000 characters'],
      [txt, { ...txtOk, quote: { ...txtOk.quote, exact: 'Every evening the tide went out' } }, 'yellow', '', 'a TXT quote that is not the book text at its offsets'],
      [txt, { ...txtOk, range: { start: hit.start + 1, end: hit.end + 1 } }, 'yellow', '', 'TXT offsets that do not hold the quote'],
      [txt, txtRange(txtVersion, txt.text, end - 3, end + 1), 'yellow', '', 'a TXT range past the end of the text'],
      [txt, { ...txtOk, range: { start: hit.start, end: hit.start } }, 'yellow', '', 'an empty TXT range'],
      [txt, { ...txtOk, content_version: epubVersion }, 'yellow', '', 'another book’s content_version on a TXT book'],
      [txt, { ...epubOk, content_version: txtVersion }, 'yellow', '', 'an EPUB range on a TXT book'],
      [long, txtRange(sha256(long.bytes), long.text, 0, 4_001), 'yellow', '', 'a TXT range of 4,001 characters'],
      [epub, { ...epubOk, href: 'OEBPS/not-in-the-book.xhtml' }, 'yellow', '', 'an EPUB href outside the reading order'],
      [epub, { ...epubOk, href: '../package.opf' }, 'yellow', '', 'an EPUB href that escapes the publication'],
      [epub, epubRange(epubVersion, one.href, one.text, 0, 4_001), 'yellow', '', 'an EPUB range of 4,001 characters'],
      [epub, { ...epubOk, content_version: txtVersion }, 'yellow', '', 'another book’s content_version on an EPUB'],
      [epub, { ...txtOk, content_version: epubVersion }, 'yellow', '', 'a TXT range on an EPUB'],
      [epub, epubOk, 'purple', '', 'a colour outside the palette on an EPUB'],
    ];
    const tab = tabId();
    for (const [book, range, color, note, what] of bad) {
      expectRefused(await create(rt, cookie, book.bookId, tab, range, color, note), what);
    }
    for (const [book, what] of [[txt, 'TXT'], [long, 'long TXT'], [epub, 'EPUB']]) {
      assert.deepEqual(await listAnnotations(rt, cookie, book.bookId), [], `${what}: nothing was saved`);
    }

    // An edit that would break a rule is refused too, and leaves the highlight as it was.
    const kept = expectData(await create(rt, cookie, txt.bookId, tab, txtOk, 'yellow', 'Kept.'), 201, 'a valid highlight');
    expectRefused(await patchAnnotation(rt, cookie, kept.id, { operation_id: operationId('hl'), expected_revision: kept.revision, tab_id: tab, color: 'red' }), 'a change to a colour outside the palette');
    expectRefused(await patchAnnotation(rt, cookie, kept.id, { operation_id: operationId('hl'), expected_revision: kept.revision, tab_id: tab, note: 'n'.repeat(10_001) }), 'a change to a note over 10,000 characters');
    const listed = await listAnnotations(rt, cookie, txt.bookId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].color, 'yellow');
    assert.equal(listed[0].note, 'Kept.');
    assert.equal(listed[0].revision, kept.revision);

    // The limits themselves are allowed: a range of exactly 4,000 characters.
    const widest = expectData(await create(rt, cookie, long.bookId, tab, txtRange(sha256(long.bytes), long.text, 0, 4_000), 'green'), 201, 'a TXT range of 4,000 characters');
    assert.equal(widest.range.quote.exact.length, 4_000);
  });
});

test('AC-003-2 a highlight on a PDF book gets 422 unsupported_annotation and the book has none', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('pdf/the-river-notebook.pdf');
    const pdf = await importReady(rt, cookie, 'the-river-notebook.pdf', bytes);
    const version = sha256(bytes);
    const quote = { exact: 'The river kept its own notebook in the reeds.', prefix: '', suffix: '' };
    const tab = tabId();
    // DES-0003 defines no PDF range; whatever range a client sends, a PDF book takes no highlight (I18).
    const attempts = [
      [{ format: 'txt', schema_version: 1, content_version: version, range: { start: 0, end: quote.exact.length }, quote }, 'a TXT-shaped range'],
      [{ format: 'epub', schema_version: 1, content_version: version, href: 'page-1', progression: 0, range: { start: 0, end: quote.exact.length }, quote }, 'an EPUB-shaped range'],
    ];
    for (const [range, what] of attempts) {
      const response = await create(rt, cookie, pdf.book_id, tab, range, 'yellow', 'A note.');
      assert.equal(response.status, 422, `${what}: ${response.status} ${response.text.slice(0, 200)}`);
      assert.equal(response.json().error.code, 'unsupported_annotation', what);
    }
    assert.deepEqual(await listAnnotations(rt, cookie, pdf.book_id), [], 'the PDF book has no highlights');
  });
});

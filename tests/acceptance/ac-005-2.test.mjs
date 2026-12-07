// AC-005-2 (DATA-01, ANN-05; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 2, Business rules,
// Interfaces (GET /api/books/:id/notes-export)): a book's notes and highlights export as Markdown and as JSON, each with title,
// author, locator, quoted passage, note and timestamps; the export is an explicit download, private to the session, and a book
// with none exports an empty valid file. Markdown escapes every character that could start Markdown or HTML syntax there (T-0052:
// only those, so ordinary punctuation reads as written), so in a CommonMark or GFM renderer a note shows as written and nothing in
// it is a link, an image or HTML (not a promise for GitHub's site, which adds links, mentions, emoji and math after rendering: T-0061).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { contentHost, fixture, importReady, operationId, sha256 } from './helpers/books.mjs';
import {
  bodyTextContent,
  deleteAnnotation,
  epubPublication,
  epubRange,
  expectData,
  find,
  patchAnnotation,
  postAnnotation,
  tabId,
  txtRange,
  txtText,
} from './helpers/annotations.mjs';
import { deletedBook } from './helpers/deletion.mjs';
import { assertAttachmentHeaders, assertRefused, getBytes, offeredName } from './helpers/exports.mjs';

const JSON_TYPE = 'application/json; charset=utf-8';
const MARKDOWN_TYPE = 'text/markdown; charset=utf-8';
const HOSTILE_NOTE = 'See [this](http://example.com/x) and ![img](http://example.com/y.png) <img src=x onerror=alert(1)> <script>alert(2)</script> &amp; `code` _www.example.com\n    indented line';

async function exportOf(rt, cookie, bookId, format) {
  return getBytes(rt, `/api/books/${bookId}/notes-export?format=${format}`, { cookie });
}

/**
 * Markdown with every backslash escape and character reference removed: what is left must hold no syntax character (T-0052's set:
 * anywhere, `#` after a space or at the start, `-` `+` `=` or "1." at the start, and the bare links `://`, `www.` and `@`).
 */
function unescapedSyntax(line) {
  const left = line.replace(/\\[!-/:-@[-`{-~]/g, '\u0000').replace(/&#(32|9);/g, '\u0000');
  return left.match(/[\\`*_[\]<>&|~!@]|(?:^|[ \t])#|^[-+=]|^\d{1,9}[.)](?=[ \t]|$)|:\/\/|www\./gi) ?? [];
}

test('AC-005-2 a book\'s highlights and notes export as JSON and Markdown, escaped, private to the session, and an empty book exports a valid empty file', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const tab = tabId();

    // A TXT book with three highlights (one then edited, one deleted) and an EPUB book with two, in two chapters.
    const txtBytes = fixture('txt/the-quiet-tide.txt');
    const txt = await importReady(rt, cookie, 'the-quiet-tide.txt', txtBytes);
    const text = await txtText(rt, cookie, txt.book_id);
    const txtVersion = sha256(txtBytes);
    const make = async (bookId, range, color, note) =>
      expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: tab, range, color, note }), 201, 'create a highlight');
    const tide = find(text, 'Every morning the tide went out');
    const sea = find(text, '"The sea is earlier," she said.');
    const lamp = find(text, 'the lamp on the breakwater went pale');
    const second = await make(txt.book_id, txtRange(txtVersion, text, sea.start, sea.end), 'blue', HOSTILE_NOTE);
    const first = await make(txt.book_id, txtRange(txtVersion, text, tide.start, tide.end), 'yellow', '');
    const gone = await make(txt.book_id, txtRange(txtVersion, text, lamp.start, lamp.end), 'green', 'to be deleted');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const edited = expectData(
      await patchAnnotation(rt, cookie, first.id, { operation_id: operationId('hl'), expected_revision: first.revision, tab_id: tab, note: 'The first line.' }),
      200,
      'add a note',
    );
    expectData(await deleteAnnotation(rt, cookie, gone.id, { operation_id: operationId('hl'), expected_revision: gone.revision, tab_id: tab }), 200, 'delete a highlight');

    const epubBytes = fixture('epub/the-lantern-walk.epub');
    const epub = await importReady(rt, cookie, 'the-lantern-walk.epub', epubBytes);
    const publication = await epubPublication(rt, cookie, epub.book_id);
    const chapter = async (pattern) => {
      const href = publication.hrefs.find((h) => pattern.test(h));
      return { href, text: bodyTextContent(await publication.resource(href)) };
    };
    const one = await chapter(/chapter-1/);
    const three = await chapter(/chapter-3/);
    const oneAt = { start: 0, end: Math.min(30, one.text.length) };
    const threeAt = { start: 0, end: Math.min(30, three.text.length) };
    await make(epub.book_id, epubRange(sha256(epubBytes), three.href, three.text, threeAt.start, threeAt.end), 'green', 'Last chapter.');
    await make(epub.book_id, epubRange(sha256(epubBytes), one.href, one.text, oneAt.start, oneAt.end), 'yellow', '');

    // JSON: the book, then every live highlight in reading order with its place, locator, quote, colour, note and timestamps.
    const json = await exportOf(rt, cookie, txt.book_id, 'json');
    assert.equal(json.status, 200, json.text.slice(0, 200));
    assertAttachmentHeaders(json, JSON_TYPE, 'the TXT JSON export');
    assert.equal(offeredName(json), 'The quiet tide - notes.json');
    const body = json.json();
    assert.equal(body.format, 'readnest-notes');
    assert.equal(body.version, 1);
    assert.ok(Number.isFinite(Date.parse(body.exported_at)), 'exported_at is a time');
    assert.deepEqual(body.book, { title: 'The quiet tide', author: null, format: 'txt', content_version: txtVersion });
    assert.equal(body.highlights.length, 2, 'the deleted highlight is not exported');
    const expected = [
      [edited, tide],
      [second, sea],
    ];
    body.highlights.forEach((item, index) => {
      const [made, at] = expected[index];
      assert.deepEqual(Object.keys(item).sort(), ['color', 'created_at', 'location', 'locator', 'note', 'quote', 'updated_at']);
      assert.deepEqual(item.locator, made.range, `highlight ${index}: its locator`);
      assert.deepEqual(item.quote, made.range.quote, `highlight ${index}: its quoted passage`);
      assert.equal(item.quote.exact, text.slice(at.start, at.end));
      assert.equal(item.color, made.color);
      assert.equal(item.note, made.note, `highlight ${index}: its note, exactly as written`);
      assert.equal(item.created_at, made.created_at);
      assert.equal(item.updated_at, made.updated_at);
      assert.match(item.location, /^\d{1,3}%$/, `highlight ${index}: a TXT place is how far in`);
    });
    assert.notEqual(body.highlights[0].updated_at, body.highlights[0].created_at, 'an edit shows in updated_at');

    const epubJson = (await exportOf(rt, cookie, epub.book_id, 'json')).json();
    assert.deepEqual(
      epubJson.highlights.map((item) => [item.location, item.locator.href]),
      [
        ['Chapter 1. The harbour steps', one.href],
        ['Chapter 3. The hilltop', three.href],
      ],
      'an EPUB place is its chapter title, in reading order',
    );

    // Markdown: the same, with every syntax character escaped and nothing else.
    const markdown = await exportOf(rt, cookie, txt.book_id, 'markdown');
    assert.equal(markdown.status, 200, markdown.text.slice(0, 200));
    assertAttachmentHeaders(markdown, MARKDOWN_TYPE, 'the TXT Markdown export');
    assert.equal(offeredName(markdown), 'The quiet tide - notes.md');
    const lines = markdown.text.split('\n');
    assert.equal(lines[0], '# The quiet tide');
    assert.match(markdown.text, /\nExported from Readnest on \d{1,2} [A-Z][a-z]+ \d{4}\n/);
    const headings = lines.filter((line) => line.startsWith('## '));
    assert.equal(headings.length, 2, 'one section per live highlight');
    assert.ok(markdown.text.indexOf('> Every morning the tide went out') < markdown.text.indexOf('> "The sea is earlier," she said.'), 'in reading order');
    assert.ok(markdown.text.includes('\nThe first line.\n'), 'the note');
    assert.match(markdown.text, /\nYellow · Highlighted \d{1,2} [A-Z][a-z]+ \d{4} · edited \d{1,2} [A-Z][a-z]+ \d{4}\n/, 'the colour and both dates');
    assert.ok(!markdown.text.includes('breakwater'), 'the deleted highlight is not exported');
    for (const line of lines) {
      const syntax = line.replace(/^(#{1,2} |> ?)/, '').replace(/\\$/, '');
      assert.deepEqual(unescapedSyntax(syntax), [], `no unescaped syntax in ${JSON.stringify(line)}`);
      assert.doesNotMatch(line, /^( {4}|\t)/, `no indented code in ${JSON.stringify(line)}`);
    }
    assert.ok(markdown.text.includes('\\<script\\>alert(2)\\</script\\>'), 'markup in a note is text');
    assert.ok(markdown.text.includes(' \\_www\\.example.com\\'), '"_www." in a note is escaped (T-0054)');
    assert.doesNotMatch(markdown.text, /www\./i, 'no "www." a bare link can start from: the note has no link (T-0054)');
    assert.ok(markdown.text.includes('\n&#32;&#32;&#32;&#32;indented line\n'), 'an indented note line keeps its spaces without becoming code');

    // A book with no highlights (a PDF has none) exports a valid file that says so.
    const pdf = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
    const emptyJson = await exportOf(rt, cookie, pdf.book_id, 'json');
    assert.equal(emptyJson.status, 200);
    assert.deepEqual(emptyJson.json().highlights, []);
    assert.equal(emptyJson.json().book.format, 'pdf');
    const emptyMarkdown = await exportOf(rt, cookie, pdf.book_id, 'markdown');
    assert.equal(emptyMarkdown.status, 200);
    assert.match(emptyMarkdown.text, /\nNo highlights or notes\.\n/);

    // Private to the session; not on the content origin; only the two formats; only a ready book.
    assertRefused(await getBytes(rt, `/api/books/${txt.book_id}/notes-export?format=json`), 401, 'session_expired', 'an export without a session');
    const fromContent = await getBytes(rt, `/api/books/${txt.book_id}/notes-export?format=json`, { cookie, host: contentHost(rt) });
    assert.notEqual(fromContent.status, 200, 'the content origin does not serve exports');
    assert.equal(fromContent.headers['content-disposition'], undefined);
    for (const format of ['', 'html', 'MARKDOWN', 'md']) {
      assertRefused(await exportOf(rt, cookie, txt.book_id, format), 422, 'invalid_request', `format=${format}`);
    }
    assertRefused(await getBytes(rt, `/api/books/${txt.book_id}/notes-export`, { cookie }), 422, 'invalid_request', 'no format');
    assertRefused(await exportOf(rt, cookie, '0f0e0d0c-0b0a-4908-8706-050403020100', 'json'), 404, 'not_found', 'an unknown book');
    await deletedBook(rt, cookie, epub.book_id);
    assertRefused(await exportOf(rt, cookie, epub.book_id, 'markdown'), 404, 'not_found', 'a deleted book');
  });
});

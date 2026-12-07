// Downloads of originals and note exports (DES-0005: Behaviour 1 and 2; Business rules; Interfaces, the safe file name, GET
// /api/books/:id/download and GET /api/books/:id/notes-export; invariant I26). The books are real imports, so the content hash,
// the reading order and the normalised text are the worker's.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Annotation, ApiError, TextRange } from '../src/lib/contracts.ts';
import {
  SAFE_NAME_MAX,
  asciiFallback,
  attachmentDisposition,
  escapeMarkdown,
  notesMarkdown,
  safeFileName,
  type ExportBook,
  type ExportHighlight,
  type NotesExportV1,
} from '../src/lib/local/export-format.ts';
import { bookOriginal, preparedManifest, preparedText } from '../src/lib/local/storage.ts';
import * as downloadRoute from '../app/api/books/[id]/download/route.ts';
import * as notesRoute from '../app/api/books/[id]/notes-export/route.ts';
import { bookRow, fixture, importBytes, makeHarness, sha256, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-exports-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `e${(sequence += 1)}`, { install: true });

const corpusFile = (kind: 'epub' | 'pdf', name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', kind, name));

type ReadyBook = { id: string; bytes: Buffer; hash: string; hrefs: string[]; text: string };

async function readyBook(h: Harness, kind: 'txt' | 'epub' | 'pdf', name: string): Promise<ReadyBook> {
  const bytes = kind === 'txt' ? fixture(name) : corpusFile(kind, name);
  const accepted = await importBytes(h, name, bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  const manifest = JSON.parse(readFileSync(preparedManifest(h.root, accepted.book_id), 'utf8')) as { reading_order?: string[] };
  const text = kind === 'txt' ? readFileSync(preparedText(h.root, accepted.book_id), 'utf8') : '';
  return { id: accepted.book_id, bytes, hash: sha256(bytes), hrefs: manifest.reading_order ?? [], text };
}

const quoteAt = (text: string, start: number, end: number) => ({ exact: text.slice(start, end), prefix: text.slice(Math.max(0, start - 64), start), suffix: text.slice(end, end + 64) });

function txtRange(book: ReadyBook, exact: string): TextRange {
  const start = book.text.indexOf(exact);
  assert.ok(start >= 0, `the book holds ${exact}`);
  return { format: 'txt', schema_version: 1, content_version: book.hash, range: { start, end: start + exact.length }, quote: quoteAt(book.text, start, start + exact.length) };
}

const epubAt = (book: ReadyBook, index: number, exact: string): TextRange => ({
  format: 'epub',
  schema_version: 1,
  content_version: book.hash,
  href: book.hrefs[index],
  progression: 0.5,
  range: { start: 10, end: 10 + exact.length },
  quote: { exact, prefix: 'before ', suffix: ' after' },
});

let operation = 0;
const opId = (): string => `export-op-${String((operation += 1)).padStart(6, '0')}`;

function highlight(h: Harness, bookId: string, range: TextRange, color: string, note = ''): Annotation {
  const outcome = h.annotations.create(bookId, { operation_id: opId(), tab_id: 'tab-aaaaaaaa', range, color, note });
  assert.equal(outcome.kind, 'created', JSON.stringify(outcome).slice(0, 300));
  return (outcome as { data: Annotation }).data;
}

const download = (id: string) => downloadRoute.GET(get(`${ORIGIN}/api/books/${id}/download`), idParams(id));
const notes = (id: string, format: string | null) =>
  notesRoute.GET(get(`${ORIGIN}/api/books/${id}/notes-export${format === null ? '' : `?format=${encodeURIComponent(format)}`}`), idParams(id));

function assertAttachment(response: Response, type: string, name: string): void {
  assert.equal(response.headers.get('content-type'), type);
  assert.equal(response.headers.get('content-disposition'), attachmentDisposition(name));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
}

async function errorCode(response: Response): Promise<string> {
  return (await json<ApiError>(response)).error.code;
}

// --- The safe file name -------------------------------------------------------------------------------------------------------

test('a safe file name keeps an ordinary name and replaces what Windows cannot hold', () => {
  assert.equal(safeFileName('Pride and Prejudice.epub', '.epub'), 'Pride and Prejudice.epub');
  assert.equal(safeFileName('a<b>c:d"e/f\\g|h?i*j.txt', '.txt'), 'a_b_c_d_e_f_g_h_i_j.txt');
  assert.equal(safeFileName('tab\there\u0000\u001f\u007f\u0085.pdf', '.pdf'), 'tab_here____.pdf');
  assert.equal(safeFileName('Notes. . .', '.md'), 'Notes.md', 'trailing dots and spaces go');
  assert.equal(safeFileName('Book .  .epub', '.epub'), 'Book.epub', 'trailing dots and spaces before the extension go');
  assert.equal(safeFileName('Book.EPUB', '.epub'), 'Book.EPUB', 'an extension in other capitals is kept, not doubled');
  assert.equal(safeFileName('Book', '.txt'), 'Book.txt', 'a missing extension is added');
  assert.equal(safeFileName('Book.txt', '.epub'), 'Book.txt.epub', 'the format decides the extension');
  assert.equal(safeFileName('Café.txt', '.txt'), 'Café.txt', 'NFC');
  assert.equal(safeFileName('half \ud800 pair.txt', '.txt'), 'half � pair.txt', 'a lone surrogate cannot be encoded, so it is replaced');
});

test('a safe file name is never empty and never a Windows device name', () => {
  for (const empty of ['', '.txt', '...', ' . ', '  .txt']) assert.equal(safeFileName(empty, '.txt'), 'book.txt', JSON.stringify(empty));
  assert.equal(safeFileName('CON.txt', '.txt'), '_CON.txt');
  assert.equal(safeFileName('nul', '.epub'), '_nul.epub');
  assert.equal(safeFileName('com1.notes', '.md'), '_com1.notes.md');
  assert.equal(safeFileName('Lpt9 .x', '.pdf'), '_Lpt9 .x.pdf');
  assert.equal(safeFileName('AUX - notes', '.json'), 'AUX - notes.json', 'only the whole first part is a device name');
  assert.equal(safeFileName('Console.txt', '.txt'), 'Console.txt');
});

test('a safe file name is at most 150 characters with its extension kept', () => {
  const long = safeFileName(`${'ل'.repeat(400)}.epub`, '.epub');
  assert.equal(Array.from(long).length, SAFE_NAME_MAX);
  assert.ok(long.endsWith('.epub'));
  const emoji = safeFileName(`${'📕'.repeat(200)} - notes`, '.md');
  assert.equal(Array.from(emoji).length, SAFE_NAME_MAX, 'counted in characters, never splitting one');
  assert.ok(emoji.endsWith('📕.md'));
  assert.equal(safeFileName(`${'a'.repeat(144)} .....xyz`, '.txt'), `${'a'.repeat(144)}.txt`, 'what the cut leaves at the end is trimmed again');
});

test('Content-Disposition carries an ASCII fallback and the UTF-8 name', () => {
  assert.equal(asciiFallback('Café ü.epub'), 'Caf_ _.epub');
  assert.equal(attachmentDisposition('Book.txt'), `attachment; filename="Book.txt"; filename*=UTF-8''Book.txt`);
  assert.equal(attachmentDisposition("Café (l'été).epub"), `attachment; filename="Caf_ (l'_t_).epub"; filename*=UTF-8''Caf%C3%A9%20%28l%27%C3%A9t%C3%A9%29.epub`);
  assert.equal(attachmentDisposition('كتاب.pdf'), `attachment; filename="____.pdf"; filename*=UTF-8''${encodeURIComponent('كتاب')}.pdf`);
});

// --- Markdown -------------------------------------------------------------------------------------------------------------------

test('Markdown escaping escapes only what could be Markdown, and no indentation that starts code', () => {
  const hostile = '[link](http://example.com/a.png) ![img](http://x/y.png) <img src=x onerror=alert(1)> &amp; `code` *em* _em_ # h | t ~~s~~ 1. 2) - + > \\ me@x.io www.x.org _www.example.com';
  const escaped = escapeMarkdown(hostile);
  const unescaped = escaped.replace(/\\[!-/:-@[-`{-~]/g, '').replace(/&#(32|9);/g, '');
  assert.doesNotMatch(unescaped, /[\\`*_[\]<>&|~!@]|:\/\/|www\./, `every syntax character is escaped: ${escaped}`);
  assert.equal(escaped.replace(/\\([!-/:-@[-`{-~])/g, '$1'), hostile, 'removing the escapes gives the text back');
  assert.equal(escapeMarkdown('    four spaces\n\tand a tab'), '&#32;&#32;&#32;&#32;four spaces\n&#9;and a tab');
  assert.equal(escapeMarkdown('plain words'), 'plain words');
});

test('Markdown escaping leaves ordinary punctuation as written (T-0052)', () => {
  const plain = [
    'Walk note one: the harbour light.',
    'He said "hi," then left; (quietly) {aside} $5 ^up 50% ?q \'it\'s\' a/b',
    'Chapter 2. The stones',
    '2.5 kg, 1.5 m and 3) later',
    'C# and x-ray, a+b=c',
    'time 10:30 and a: b',
    'E=$mc^2$ costs $5, $$x$$; see :octocat: and :+1: (T-0060: not CommonMark or GFM syntax)',
  ];
  for (const text of plain) assert.equal(escapeMarkdown(text), text, text);
});

test('Markdown escaping escapes each syntax case where it is syntax', () => {
  const cases: [string, string][] = [
    ['# heading', '\\# heading'],
    ['## heading ##', '\\## heading \\##'],
    ['a #tag', 'a \\#tag'],
    ['- item', '\\- item'],
    ['+ item', '\\+ item'],
    ['---', '\\---'],
    ['===', '\\==='],
    ['1. one', '1\\. one'],
    ['10) ten', '10\\) ten'],
    ['1.', '1\\.'],
    ['> quote', '\\> quote'],
    ['*em* _em_ ~~s~~ `c` a|b', '\\*em\\* \\_em\\_ \\~\\~s\\~\\~ \\`c\\` a\\|b'],
    ['[a](b) ![c](d)', '\\[a\\](b) \\!\\[c\\](d)'],
    ['<b> &amp; back\\slash', '\\<b\\> \\&amp; back\\\\slash'],
    ['see http://x.com or https://y.org/z', 'see http\\://x.com or https\\://y.org/z'],
    ['www.x.com and WWW.Y.ORG', 'www\\.x.com and WWW\\.Y.ORG'],
    ['_www.example.com and a_www.b.org', '\\_www\\.example.com and a\\_www\\.b.org'],
    ['me@x.io', 'me\\@x.io'],
    [':thumbs_up: and $5', ':thumbs\\_up: and $5'],
    ['   # indented hash', '&#32;&#32;&#32;\\# indented hash'],
  ];
  for (const [text, expected] of cases) assert.equal(escapeMarkdown(text), expected, text);
});

const BOOK: ExportBook = { title: 'The *Quiet* Tide', author: 'A. Writer', format: 'txt', content_version: 'a'.repeat(64) };
const RANGE: TextRange = { format: 'txt', schema_version: 1, content_version: 'a'.repeat(64), range: { start: 0, end: 4 }, quote: { exact: 'Some', prefix: '', suffix: ' text' } };
const mark = (over: Partial<ExportHighlight>): ExportHighlight => ({
  location: '12%',
  locator: RANGE,
  quote: RANGE.quote,
  color: 'yellow',
  note: '',
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  ...over,
});

test('the Markdown export has the title, author, date, and per highlight its place, quote, note, colour and dates', () => {
  const text = notesMarkdown(
    BOOK,
    [
      mark({ quote: { exact: 'First line\nsecond line', prefix: '', suffix: '' }, note: 'A note\nover two lines\n\nand a paragraph', color: 'green' }),
      mark({ location: 'Chapter 2. <The> stones', updated_at: '2026-12-03T09:30:00.000Z', color: 'blue' }),
    ],
    '2026-12-05T14:32:00.000Z',
    'UTC',
  );
  assert.equal(
    text,
    [
      '# The \\*Quiet\\* Tide',
      '',
      'by A. Writer',
      '',
      'Exported from Readnest on 5 December 2026',
      '',
      '## 12%',
      '',
      '> First line\\',
      '> second line',
      '',
      'A note\\',
      'over two lines',
      '',
      'and a paragraph',
      '',
      'Green · Highlighted 1 December 2026',
      '',
      '## Chapter 2. \\<The\\> stones',
      '',
      '> Some',
      '',
      'Blue · Highlighted 1 December 2026 · edited 3 December 2026',
      '',
    ].join('\n'),
  );
});

test('a note with "_www." exports no link: every "www." is written "www\\." (T-0054)', () => {
  // GFM's autolink extension makes a bare link of "www." after "_" as after a space, and `_` is a word character, so a word-boundary match missed it.
  const text = notesMarkdown(BOOK, [mark({ note: 'see _www.example.com and *www.example.org* or (www.x.io)' })], '2026-12-05T14:32:00.000Z', 'UTC');
  assert.ok(text.includes('\nsee \\_www\\.example.com and \\*www\\.example.org\\* or (www\\.x.io)\n'), text);
  assert.doesNotMatch(text, /www\./i, 'no "www." a bare link can start from');
  const note = text.split('\n').find((line) => line.startsWith('see ')) ?? '';
  assert.doesNotMatch(note.replace(/\\[!-/:-@[-`{-~]/g, ''), /[[\]<>@*_]|:\/\/|www\./i, 'no link syntax left unescaped in the note');
});

test('the Markdown export of a book with no highlights says so, and leaves out an author it does not have', () => {
  const text = notesMarkdown({ ...BOOK, author: null }, [], '2026-12-05T14:32:00.000Z', 'UTC');
  assert.equal(text, ['# The \\*Quiet\\* Tide', '', 'Exported from Readnest on 5 December 2026', '', 'No highlights or notes.', ''].join('\n'));
});

// --- GET /api/books/:id/download ----------------------------------------------------------------------------------------------

test('a download is the original byte for byte, for TXT, EPUB and PDF, as an attachment under its safe name', async () => {
  const h = harness();
  try {
    const cases = [
      { book: await readyBook(h, 'txt', 'the-quiet-tide.txt'), type: 'text/plain', name: 'the-quiet-tide.txt' },
      { book: await readyBook(h, 'epub', 'the-lantern-walk.epub'), type: 'application/epub+zip', name: 'the-lantern-walk.epub' },
      { book: await readyBook(h, 'pdf', 'the-river-notebook.pdf'), type: 'application/pdf', name: 'the-river-notebook.pdf' },
    ];
    for (const { book, type, name } of cases) {
      const response = await download(book.id);
      assert.equal(response.status, 200, name);
      assertAttachment(response, type, name);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(sha256(bytes), book.hash, `${name}: the same SHA-256`);
      assert.ok(bytes.equals(book.bytes), `${name}: the same bytes`);
    }
    const last = bookRow(h.db, cases[0].book.id);
    assert.equal(last?.last_opened_at, null, 'a download is not an opening');
  } finally {
    await h.close();
  }
});

test('a download is offered under the source file name made safe', async () => {
  const h = harness();
  try {
    const accepted = await importBytes(h, 'CON.txt', fixture('the-quiet-tide.txt'));
    await h.runner.idle();
    const response = await download(accepted.book_id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-disposition'), attachmentDisposition('_CON.txt'));
    await response.arrayBuffer();
  } finally {
    await h.close();
  }
});

test('a download of a book that is not there, not ready or being deleted is the fixed 404; a bad ID is 400', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'txt', 'the-quiet-tide.txt');
    const unknown = '0f0e0d0c-0b0a-4908-8706-050403020100';
    assert.equal((await download(unknown)).status, 404);
    assert.equal(await errorCode(await download(unknown)), 'not_found');
    assert.equal((await download('not-a-uuid')).status, 400);
    for (const state of ['deleting', 'processing', 'failed']) {
      h.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, book.id);
      const response = await download(book.id);
      assert.equal(response.status, 404, state);
      assert.equal(await errorCode(response), 'not_found', state);
    }
    h.db.prepare("UPDATE books SET state = 'ready' WHERE id = ?").run(book.id);
    const other = '22222222-2222-4222-8222-222222222222';
    h.db.prepare("INSERT INTO profiles (id, created_at) VALUES (?, '2026-01-01T00:00:00.000Z')").run(other);
    h.db.prepare('UPDATE books SET profile_id = ? WHERE id = ?').run(other, book.id);
    assert.equal((await download(book.id)).status, 404, "another profile's book");
  } finally {
    await h.close();
  }
});

test('a stored original that is not the imported file sends nothing but 409 content_mismatch (I26)', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'txt', 'the-quiet-tide.txt');
    const file = bookOriginal(h.root, book.id);
    const changed = Buffer.from(book.bytes);
    changed[0] ^= 1;
    writeFileSync(file, changed);
    let response = await download(book.id);
    assert.equal(response.status, 409);
    assert.equal(await errorCode(response), 'content_mismatch');
    assert.equal(response.headers.get('content-disposition'), null, 'no file is offered');
    unlinkSync(file);
    response = await download(book.id);
    assert.equal(response.status, 409);
    assert.equal(await errorCode(response), 'content_mismatch');
  } finally {
    await h.close();
  }
});

test('an original changed while it is sent ends the download with an error, never with other bytes', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'txt', 'the-quiet-tide.txt');
    const outcome = await h.exports.original(book.id);
    assert.equal(outcome.kind, 'file');
    const changed = Buffer.from(book.bytes);
    changed[changed.length - 1] ^= 1;
    writeFileSync(bookOriginal(h.root, book.id), changed);
    await assert.rejects(new Response((outcome as { body: ReadableStream<Uint8Array> }).body).arrayBuffer());
  } finally {
    await h.close();
  }
});

test('the download and export routes offer GET only', () => {
  for (const route of [downloadRoute, notesRoute]) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = route[method]();
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get('allow'), 'GET');
    }
  }
});

// --- GET /api/books/:id/notes-export ------------------------------------------------------------------------------------------

test('a TXT book exports its live highlights in reading order as JSON and as Markdown', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'txt', 'the-quiet-tide.txt');
    const later = highlight(h, book.id, txtRange(book, '"The sea is earlier," she said.'), 'blue', 'Her words <b>exactly</b> [as said](http://example.com).');
    const first = highlight(h, book.id, txtRange(book, 'Every morning the tide went out'), 'yellow', 'The first line.');
    const gone = highlight(h, book.id, txtRange(book, 'the lamp on the breakwater went pale'), 'green');
    assert.equal(h.annotations.remove(gone.id, { operation_id: opId(), expected_revision: gone.revision, tab_id: 'tab-aaaaaaaa' }).kind, 'saved');

    const response = await notes(book.id, 'json');
    assert.equal(response.status, 200);
    assertAttachment(response, 'application/json; charset=utf-8', 'The quiet tide - notes.json');
    const body = JSON.parse(await response.text()) as NotesExportV1;
    assert.deepEqual(Object.keys(body), ['format', 'version', 'exported_at', 'book', 'highlights']);
    assert.equal(body.format, 'readnest-notes');
    assert.equal(body.version, 1);
    assert.ok(!Number.isNaN(Date.parse(body.exported_at)));
    assert.deepEqual(body.book, { title: 'The quiet tide', author: null, format: 'txt', content_version: book.hash });
    assert.deepEqual(
      body.highlights.map((item) => item.quote.exact),
      ['Every morning the tide went out', '"The sea is earlier," she said.'],
      'live highlights only, in reading order',
    );
    for (const [item, made] of [
      [body.highlights[0], first],
      [body.highlights[1], later],
    ] as const) {
      assert.deepEqual(Object.keys(item), ['location', 'locator', 'quote', 'color', 'note', 'created_at', 'updated_at']);
      assert.deepEqual(item.locator, made.range);
      assert.deepEqual(item.quote, made.range.quote);
      assert.equal(item.color, made.color);
      assert.equal(item.note, made.note);
      assert.equal(item.created_at, made.created_at);
      assert.equal(item.updated_at, made.updated_at);
      const start = (made.range as { range: { start: number } }).range.start;
      assert.equal(item.location, `${Math.min(99, Math.floor((start / book.text.length) * 100))}%`);
    }

    const markdown = await notes(book.id, 'markdown');
    assert.equal(markdown.status, 200);
    assertAttachment(markdown, 'text/markdown; charset=utf-8', 'The quiet tide - notes.md');
    const text = await markdown.text();
    assert.ok(text.startsWith('# The quiet tide\n\nExported from Readnest on '), text.slice(0, 120));
    assert.ok(text.indexOf('> Every morning the tide went out') < text.indexOf('> "The sea is earlier," she said.'));
    assert.ok(text.includes('Her words \\<b\\>exactly\\</b\\> \\[as said\\](http\\://example.com).'), 'the note is escaped, never markup');
    assert.ok(!text.includes('breakwater'), 'a deleted highlight is not exported');
  } finally {
    await h.close();
  }
});

test('an EPUB highlight is placed by its chapter title, and an edited title names the export', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'epub', 'the-lantern-walk.epub');
    const chapter = (pattern: RegExp) => book.hrefs.findIndex((href) => pattern.test(href));
    highlight(h, book.id, epubAt(book, chapter(/chapter-3/), 'the hilltop'), 'green', 'Last.');
    highlight(h, book.id, epubAt(book, chapter(/chapter-1/), 'the harbour'), 'yellow');
    h.db.prepare("UPDATE books SET edited_title = 'My: Lantern?', edited_author = 'Someone' WHERE id = ?").run(book.id);

    const response = await notes(book.id, 'json');
    assertAttachment(response, 'application/json; charset=utf-8', 'My_ Lantern_ - notes.json');
    const body = JSON.parse(await response.text()) as NotesExportV1;
    assert.deepEqual(body.book, { title: 'My: Lantern?', author: 'Someone', format: 'epub', content_version: book.hash });
    assert.deepEqual(
      body.highlights.map((item) => [item.location, item.quote.exact]),
      [
        ['Chapter 1. The harbour steps', 'the harbour'],
        ['Chapter 3. The hilltop', 'the hilltop'],
      ],
    );
    const text = await (await notes(book.id, 'markdown')).text();
    assert.ok(text.startsWith('# My: Lantern?\n\nby Someone\n\n'), text.slice(0, 80));
    assert.ok(text.includes('## Chapter 1. The harbour steps\n\n> the harbour\n\nYellow · Highlighted '));
  } finally {
    await h.close();
  }
});

test('a book with no highlights, PDF included, exports a valid file that says so', async () => {
  const h = harness();
  try {
    for (const [kind, name] of [
      ['txt', 'the-quiet-tide.txt'],
      ['pdf', 'the-river-notebook.pdf'],
    ] as const) {
      const book = await readyBook(h, kind, name);
      const body = JSON.parse(await (await notes(book.id, 'json')).text()) as NotesExportV1;
      assert.deepEqual(body.highlights, [], kind);
      assert.equal(body.book.format, kind);
      const text = await (await notes(book.id, 'markdown')).text();
      assert.ok(text.includes('\nNo highlights or notes.\n'), kind);
    }
  } finally {
    await h.close();
  }
});

test('a note export needs a known format and a ready book', async () => {
  const h = harness();
  try {
    const book = await readyBook(h, 'txt', 'the-quiet-tide.txt');
    for (const format of [null, '', 'md', 'JSON', 'html', 'markdown,json']) {
      const response = await notes(book.id, format);
      assert.equal(response.status, 422, String(format));
      assert.equal(await errorCode(response), 'invalid_request');
    }
    assert.equal((await notes('not-a-uuid', 'json')).status, 400);
    assert.equal((await notes('0f0e0d0c-0b0a-4908-8706-050403020100', 'json')).status, 404);
    h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(book.id);
    const response = await notes(book.id, 'markdown');
    assert.equal(response.status, 404);
    assert.equal(await errorCode(response), 'not_found');
  } finally {
    await h.close();
  }
});

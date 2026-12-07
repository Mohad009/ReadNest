// EPUB and PDF reading positions (DES-0002: Data ownership, Locators; Interfaces, PUT /api/books/:id/progress and the progress
// the library reports; invariant I12) and the prepared facts they are checked against. The books are real imports, so the
// reading order, the page count and the content hash are the worker's.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiSuccess, BookDetail, BookProgress, BookSummary, EpubLocatorV1, PdfLocatorV1, ReadingLocator } from '../src/lib/contracts.ts';
import { createLibrary } from '../src/lib/local/library.ts';
import { createPreparedFacts, PREPARED_FACTS_KEPT } from '../src/lib/local/prepared.ts';
import { createProgressService } from '../src/lib/local/progress.ts';
import { preparedManifest } from '../src/lib/local/storage.ts';
import * as progressRoute from '../app/api/books/[id]/progress/route.ts';
import * as booksRoute from '../app/api/books/route.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
// @ts-expect-error -- a plain JavaScript module with no type declarations
import { RIVER_PAGES } from '../tests/fixtures/corpus.mjs';
import { bookRow, count, importBytes, makeHarness, PROFILE, sha256, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-positions-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `q${(sequence += 1)}`, { install: true });

const corpusFile = (kind: 'epub' | 'pdf', name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', kind, name));

type ReadyBook = { id: string; hash: string; hrefs: string[] };

async function readyBook(h: Harness, kind: 'epub' | 'pdf', name: string): Promise<ReadyBook> {
  const bytes = corpusFile(kind, name);
  const accepted = await importBytes(h, name, bytes);
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  const manifest = JSON.parse(readFileSync(preparedManifest(h.root, accepted.book_id), 'utf8')) as { reading_order?: string[] };
  return { id: accepted.book_id, hash: sha256(bytes), hrefs: manifest.reading_order ?? [] };
}

const body = (operationId: string, expectedRevision: number, readingLocator: unknown) => ({ operation_id: operationId, expected_revision: expectedRevision, reading_locator: readingLocator });

const epubLocator = (book: ReadyBook, over: Record<string, unknown> = {}): EpubLocatorV1 =>
  ({ format: 'epub', schema_version: 1, content_version: book.hash, position: { href: book.hrefs[1], progression: 0.42 }, ...over }) as EpubLocatorV1;

const pdfLocator = (book: ReadyBook, over: Record<string, unknown> = {}): PdfLocatorV1 =>
  ({ format: 'pdf', schema_version: 1, content_version: book.hash, position: { page: 2, offset_y: 0.25 }, ...over }) as PdfLocatorV1;

test('epub: a position in the reading order is saved, returned unchanged and reported by the library', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  assert.ok(book.hrefs.length >= 3);
  assert.equal(h.library.getBook(book.id)?.progress, null);

  const locator = epubLocator(book, { total_progression: 0.47, quote: 'Every fortieth step there was a stone with a letter cut into it.' });
  const saved = h.progress.save(book.id, body('epub-save-0001', 0, locator));
  assert.equal(saved.kind, 'saved');
  assert.equal(saved.kind === 'saved' && saved.data.revision, 1);
  assert.deepEqual(h.progress.get(book.id)?.locator, locator);
  assert.deepEqual(h.library.getBook(book.id)?.progress, { total_progression: 0.47 });
  assert.deepEqual(h.library.listReady(30).books.find((entry) => entry.id === book.id)?.progress, { total_progression: 0.47 });

  // A position with no overall progression is still a position; the library has no figure to show for it.
  const second = h.progress.save(book.id, body('epub-save-0002', 1, epubLocator(book)));
  assert.equal(second.kind, 'saved');
  assert.deepEqual(h.library.getBook(book.id)?.progress, { total_progression: null });
  await h.close();
});

test('epub: the ends of the range are valid, and the stored locator keeps a fixed key order whatever order it arrived in', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const last = book.hrefs[book.hrefs.length - 1];
  assert.equal(h.progress.save(book.id, body('epub-range-001', 0, epubLocator(book, { position: { href: book.hrefs[0], progression: 0 } }))).kind, 'saved');
  assert.equal(h.progress.save(book.id, body('epub-range-002', 1, epubLocator(book, { position: { progression: 1, href: last }, total_progression: 1, quote: 'q'.repeat(200) }))).kind, 'saved');
  const stored = h.db.prepare('SELECT locator FROM reading_state WHERE book_id = ?').get(book.id) as { locator: string };
  assert.equal(stored.locator, JSON.stringify({ format: 'epub', schema_version: 1, content_version: book.hash, position: { href: last, progression: 1 }, total_progression: 1, quote: 'q'.repeat(200) }));
  await h.close();
});

test('pdf: a position within the page count is saved, returned unchanged and reported with the page count', async () => {
  const h = harness();
  const book = await readyBook(h, 'pdf', 'the-river-notebook.pdf');
  const locator = pdfLocator(book);
  const saved = h.progress.save(book.id, body('pdf-save-00001', 0, locator));
  assert.equal(saved.kind, 'saved');
  assert.deepEqual(h.progress.get(book.id)?.locator, locator);
  assert.deepEqual(h.library.getBook(book.id)?.progress, { page: 2, page_count: RIVER_PAGES });
  assert.deepEqual(h.library.listReady(30).books.find((entry) => entry.id === book.id)?.progress, { page: 2, page_count: RIVER_PAGES });
  // The first and the last page, the top and the bottom of a page.
  assert.equal(h.progress.save(book.id, body('pdf-save-00002', 1, pdfLocator(book, { position: { page: 1, offset_y: 0 } }))).kind, 'saved');
  assert.equal(h.progress.save(book.id, body('pdf-save-00003', 2, pdfLocator(book, { position: { page: RIVER_PAGES, offset_y: 1 } }))).kind, 'saved');
  assert.deepEqual(h.library.getBook(book.id)?.progress, { page: RIVER_PAGES, page_count: RIVER_PAGES });
  await h.close();
});

test('a locator that does not belong to its EPUB or PDF is invalid_locator (422), and nothing is saved (I12)', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const pdf = await readyBook(h, 'pdf', 'the-river-notebook.pdf');
  const txtLocator = (book: ReadyBook) => ({ format: 'txt', schema_version: 1, content_version: book.hash, position: { text_offset: 3 } });
  const bad: [ReadyBook, unknown, string][] = [
    [epub, pdfLocator(epub), 'a PDF locator on an EPUB'],
    [epub, txtLocator(epub), 'a TXT locator on an EPUB'],
    [epub, epubLocator(epub, { content_version: pdf.hash }), 'another edition'],
    [epub, epubLocator(epub, { content_version: undefined }), 'no content version'],
    [epub, epubLocator(epub, { position: { href: 'not-in-the-book.xhtml', progression: 0.1 } }), 'an href outside the reading order'],
    [epub, epubLocator(epub, { position: { href: '../package.opf', progression: 0.1 } }), 'an href that escapes'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0].replace(/\//g, '%2F'), progression: 0.1 } }), 'an href spelled another way'],
    [epub, epubLocator(epub, { position: { href: `${epub.hrefs[0]}#top`, progression: 0.1 } }), 'an href with a fragment'],
    [epub, epubLocator(epub, { position: { href: 7, progression: 0.1 } }), 'an href that is not text'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0], progression: 1.5 } }), 'a progression above 1'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0], progression: -0.1 } }), 'a progression below 0'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0], progression: '0.5' } }), 'a progression that is text'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0] } }), 'no progression'],
    [epub, epubLocator(epub, { position: { href: epub.hrefs[0], progression: 0.1, extra: 1 } }), 'a position field the locator does not have'],
    [epub, epubLocator(epub, { total_progression: 1.01 }), 'an overall progression above 1'],
    [epub, epubLocator(epub, { total_progression: -0.5 }), 'an overall progression below 0'],
    [epub, epubLocator(epub, { schema_version: 2 }), 'an unknown schema version'],
    [epub, epubLocator(epub, { quote: 'x'.repeat(201) }), 'a quote over 200 characters'],
    [epub, epubLocator(epub, { quote: 5 }), 'a quote that is not text'],
    [epub, epubLocator(epub, { extra: true }), 'an unknown field'],
    [epub, { ...epubLocator(epub), position: null }, 'a null position'],
    [pdf, pdfLocator(pdf, { position: { page: 0, offset_y: 0 } }), 'page 0'],
    [pdf, pdfLocator(pdf, { position: { page: RIVER_PAGES + 1, offset_y: 0 } }), 'a page past the end'],
    [pdf, pdfLocator(pdf, { position: { page: 1.5, offset_y: 0 } }), 'a fractional page'],
    [pdf, pdfLocator(pdf, { position: { page: '1', offset_y: 0 } }), 'a page that is text'],
    [pdf, pdfLocator(pdf, { position: { page: 1, offset_y: 1.2 } }), 'an offset past the page'],
    [pdf, pdfLocator(pdf, { position: { page: 1, offset_y: -0.2 } }), 'an offset above the page'],
    [pdf, pdfLocator(pdf, { position: { page: 1 } }), 'no offset'],
    [pdf, pdfLocator(pdf, { position: { page: 1, offset_y: 0, extra: 1 } }), 'a position field the locator does not have'],
    [pdf, pdfLocator(pdf, { quote: 'a quote' }), 'a quote on a PDF locator'],
    [pdf, pdfLocator(pdf, { content_version: epub.hash }), 'another edition'],
    [pdf, epubLocator(pdf), 'an EPUB locator on a PDF'],
    [pdf, txtLocator(pdf), 'a TXT locator on a PDF'],
  ];
  for (const [index, [book, locator, why]] of bad.entries()) {
    assert.deepEqual(h.progress.save(book.id, body(`bad-position-${index}`, 0, locator)), { kind: 'refused', status: 422, code: 'invalid_locator' }, why);
  }
  assert.deepEqual(h.progress.get(epub.id), { revision: 0, locator: null });
  assert.deepEqual(h.progress.get(pdf.id), { revision: 0, locator: null });
  assert.equal(count(h.db, 'operations'), 0, 'a refused save leaves no operation behind');
  assert.equal(count(h.db, 'reading_state'), 0);
  await h.close();
});

test('a stale revision, a replay and a reused operation_id behave as they do for TXT', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const first = h.progress.save(epub.id, body('epub-replay-001', 0, epubLocator(epub)));
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  assert.deepEqual(h.progress.save(epub.id, body('epub-replay-001', 0, epubLocator(epub))), { kind: 'replayed', data: first.data });
  assert.deepEqual(h.progress.save(epub.id, body('epub-replay-001', 0, epubLocator(epub, { position: { href: epub.hrefs[2], progression: 0.1 } }))), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  const current = h.progress.get(epub.id);
  assert.deepEqual(h.progress.save(epub.id, body('epub-stale-0001', 0, epubLocator(epub, { position: { href: epub.hrefs[2], progression: 0.1 } }))), { kind: 'conflict', current });
  assert.equal(h.progress.save(epub.id, body('epub-next-00001', 1, epubLocator(epub, { position: { href: epub.hrefs[2], progression: 0.1 } }))).kind, 'saved');
  await h.close();
});

test('the library reports each book the progress of its own format', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const pdf = await readyBook(h, 'pdf', 'the-river-notebook.pdf');
  h.progress.save(epub.id, body('mixed-epub-001', 0, epubLocator(epub, { total_progression: 0.2 })));
  h.progress.save(pdf.id, body('mixed-pdf-0001', 0, pdfLocator(pdf)));
  const listed = h.library.listReady(30).books;
  assert.deepEqual(listed.find((entry) => entry.id === epub.id)?.progress, { total_progression: 0.2 });
  assert.deepEqual(listed.find((entry) => entry.id === pdf.id)?.progress, { page: 2, page_count: RIVER_PAGES });
  await h.close();
});

test('a book whose prepared manifest is gone or is another edition refuses a save with content_mismatch (409), not invalid_locator', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const pdf = await readyBook(h, 'pdf', 'the-river-notebook.pdf');
  // A service that has not read the manifests yet, so it looks at the files as they are now.
  const service = createProgressService({ db: h.db, profileId: PROFILE, prepared: createPreparedFacts(h.root) });

  writeFileSync(preparedManifest(h.root, epub.id), JSON.stringify({ format: 'epub', schema_version: 1, content_version: 'f'.repeat(64), reading_order: epub.hrefs }));
  rmSync(preparedManifest(h.root, pdf.id));
  assert.deepEqual(service.save(epub.id, body('mismatch-epub-1', 0, epubLocator(epub))), { kind: 'refused', status: 409, code: 'content_mismatch' });
  assert.deepEqual(service.save(pdf.id, body('mismatch-pdf-01', 0, pdfLocator(pdf))), { kind: 'refused', status: 409, code: 'content_mismatch' });
  assert.equal(count(h.db, 'reading_state'), 0);
  // The library has no page count to report for a PDF whose manifest is gone, so it reports no progress for it.
  h.db.prepare('INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES (?, ?, 1, ?)').run(pdf.id, JSON.stringify(pdfLocator(pdf)), '2026-01-01T00:00:00.000Z');
  const library = createLibrary(h.db, PROFILE, createPreparedFacts(h.root));
  assert.equal(library.getBook(pdf.id)?.progress, null);
  await h.close();
});

test('routes: the library lists and details report EPUB and PDF progress, and PUT saves an EPUB position', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub', 'the-lantern-walk.epub');
  const pdf = await readyBook(h, 'pdf', 'the-river-notebook.pdf');
  const put = (id: string, payload: unknown) =>
    progressRoute.PUT(new Request(`${ORIGIN}/api/books/${id}/progress`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }), idParams(id));
  assert.equal((await put(epub.id, body('route-epub-0001', 0, epubLocator(epub, { total_progression: 0.5 })))).status, 200);
  assert.equal((await put(pdf.id, body('route-pdf-00001', 0, pdfLocator(pdf)))).status, 200);
  const refused = await put(pdf.id, body('route-pdf-00002', 1, pdfLocator(pdf, { position: { page: RIVER_PAGES + 1, offset_y: 0 } })));
  assert.equal(refused.status, 422);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'invalid_locator');

  const list = await json<ApiSuccess<BookSummary<BookProgress>[]>>(await booksRoute.GET(get()));
  assert.deepEqual(list.data.find((entry) => entry.id === epub.id)?.progress, { total_progression: 0.5 });
  assert.deepEqual(list.data.find((entry) => entry.id === pdf.id)?.progress, { page: 2, page_count: RIVER_PAGES });
  const detail = await json<ApiSuccess<BookDetail<BookProgress>>>(await bookRoute.GET(get(`${ORIGIN}/api/books/${pdf.id}`), idParams(pdf.id)));
  assert.deepEqual(detail.data.progress, { page: 2, page_count: RIVER_PAGES });
  const stored = await json<ApiSuccess<{ revision: number; locator: ReadingLocator }>>(await progressRoute.GET(get(`${ORIGIN}/api/books/${epub.id}/progress`), idParams(epub.id)));
  assert.equal(stored.data.revision, 1);
  assert.equal(stored.data.locator.format, 'epub');
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The prepared facts
// ---------------------------------------------------------------------------------------------------------------

const BOOK = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const HASH = 'a'.repeat(64);

function writeManifest(root: string, bookId: string, manifest: unknown): void {
  mkdirSync(path.join(root, 'books', bookId, 'prepared'), { recursive: true });
  writeFileSync(path.join(root, 'books', bookId, 'prepared', 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
}

test('prepared facts: the reading order of an EPUB and the page count of a PDF come from the manifest that is the book\'s own', () => {
  const root = mkdtempSync(path.join(scratch, 'facts-'));
  const other = '4f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
  writeManifest(root, BOOK, { format: 'epub', content_version: HASH, reading_order: ['OEBPS/a.xhtml', 'OEBPS/b%20c.xhtml'] });
  writeManifest(root, other, { format: 'pdf', content_version: HASH, page_count: 7 });
  const facts = createPreparedFacts(root);
  assert.deepEqual([...(facts.readingOrder(BOOK, HASH) ?? [])], ['OEBPS/a.xhtml', 'OEBPS/b%20c.xhtml']);
  assert.equal(facts.pageCount(BOOK, HASH), null, 'an EPUB has no page count');
  assert.equal(facts.pageCount(other, HASH), 7);
  assert.equal(facts.readingOrder(other, HASH), null, 'a PDF has no reading order');
  assert.equal(facts.readingOrder(BOOK, 'b'.repeat(64)), null, 'another edition');
});

test('prepared facts: a missing, unparsable or malformed manifest says nothing, and a failed read is not remembered', () => {
  const root = mkdtempSync(path.join(scratch, 'facts-'));
  const facts = createPreparedFacts(root);
  assert.equal(facts.readingOrder(BOOK, HASH), null, 'no file');
  assert.equal(facts.pageCount('not-an-id', HASH), null, 'not an internal ID');
  const cases: [string, unknown][] = [
    ['text that is not JSON', '{"format":'],
    ['an array', []],
    ['an EPUB with no reading order', { format: 'epub', content_version: HASH }],
    ['an EPUB with an empty reading order', { format: 'epub', content_version: HASH, reading_order: [] }],
    ['an EPUB with a reading order of numbers', { format: 'epub', content_version: HASH, reading_order: [1] }],
    ['a PDF with no pages', { format: 'pdf', content_version: HASH, page_count: 0 }],
    ['a PDF with a fractional page count', { format: 'pdf', content_version: HASH, page_count: 2.5 }],
    ['a TXT manifest', { format: 'txt', content_version: HASH }],
  ];
  for (const [why, manifest] of cases) {
    writeManifest(root, BOOK, manifest);
    assert.equal(facts.readingOrder(BOOK, HASH), null, why);
    assert.equal(facts.pageCount(BOOK, HASH), null, why);
  }
  // The earlier failures left nothing behind: the manifest as it is now is read.
  writeManifest(root, BOOK, { format: 'pdf', content_version: HASH, page_count: 4 });
  assert.equal(facts.pageCount(BOOK, HASH), 4);
});

test('prepared facts: what was read is kept for the book and hash it was read for, a few books at a time', () => {
  const root = mkdtempSync(path.join(scratch, 'facts-'));
  const ids = Array.from({ length: PREPARED_FACTS_KEPT + 1 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
  for (const id of ids) writeManifest(root, id, { format: 'pdf', content_version: HASH, page_count: 3 });
  const facts = createPreparedFacts(root);
  for (const id of ids) assert.equal(facts.pageCount(id, HASH), 3);
  // The newest are kept: with their files gone they still answer. The oldest was dropped, so it must be read again.
  for (const id of ids) rmSync(path.join(root, 'books', id), { recursive: true, force: true });
  assert.equal(facts.pageCount(ids[ids.length - 1], HASH), 3);
  assert.equal(facts.pageCount(ids[1], HASH), 3);
  assert.equal(facts.pageCount(ids[0], HASH), null);
  // A kept answer is for its own hash only.
  assert.equal(facts.pageCount(ids[1], 'b'.repeat(64)), null);
});

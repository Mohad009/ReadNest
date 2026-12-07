// The highlight service and routes (DES-0003: Data ownership `annotations`, ranges and `sort_key`, invariants I14 to I18; Interfaces,
// the annotation routes; Failure, retry, conflict), the capabilities the open and book answers list, and the cascade when a book goes.
// The books are real imports, so the content hash, the reading order and the normalised text are the worker's.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Annotation, ApiError, ApiSuccess, BookDetail, BookProgress, RecordDeleted, RecordTombstone, RevisionConflict, TextRange } from '../src/lib/contracts.ts';
import { ANNOTATIONS_PER_BOOK_MAX } from '../src/lib/contracts.ts';
import { createAnnotationService, normalisedRange } from '../src/lib/local/annotations.ts';
import { POSITION_SCALE } from '../src/lib/local/bookmarks.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { OPERATIONS_RETAINED } from '../src/lib/local/operations.ts';
import { decodePositionCursor, encodePositionCursor, purgeTombstones, TOMBSTONE_RETENTION_MS, type PositionCursor } from '../src/lib/local/records.ts';
import { preparedManifest, preparedText } from '../src/lib/local/storage.ts';
import * as annotationsRoute from '../app/api/books/[id]/annotations/route.ts';
import * as annotationRoute from '../app/api/annotations/[id]/route.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, sha256, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-annotations-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}): Harness => makeHarness(scratch, `a${(sequence += 1)}`, { install: true, ...options });

const corpusFile = (kind: 'epub' | 'pdf', name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', kind, name));
const TAB = 'tab-aaaaaaaa';
const OTHER_TAB = 'tab-bbbbbbbb';

type ReadyBook = { id: string; hash: string; hrefs: string[]; length: number; text: string };

async function readyBook(h: Harness, kind: 'txt' | 'epub' | 'pdf', name = { txt: 'the-quiet-tide.txt', epub: 'the-lantern-walk.epub', pdf: 'the-river-notebook.pdf' }[kind], bytes?: Buffer): Promise<ReadyBook> {
  const content = bytes ?? (kind === 'txt' ? fixture(name) : corpusFile(kind, name));
  const accepted = await importBytes(h, name, content);
  await h.runner.idle();
  const row = bookRow(h.db, accepted.book_id);
  assert.equal(row?.state, 'ready');
  const manifest = JSON.parse(readFileSync(preparedManifest(h.root, accepted.book_id), 'utf8')) as { reading_order?: string[] };
  const text = kind === 'txt' ? readFileSync(preparedText(h.root, accepted.book_id), 'utf8') : '';
  return { id: accepted.book_id, hash: sha256(content), hrefs: manifest.reading_order ?? [], length: row?.text_length ?? 0, text };
}

/** The quote of text[start, end) with up to 64 characters of context on each side. */
const quoteAt = (text: string, start: number, end: number) => ({ exact: text.slice(start, end), prefix: text.slice(Math.max(0, start - 64), start), suffix: text.slice(end, end + 64) });

/** The range of the first `exact` in a TXT book's text. */
function txtRange(book: ReadyBook, exact: string, over: Record<string, unknown> = {}): TextRange {
  const start = book.text.indexOf(exact);
  assert.ok(start >= 0, `the book holds ${exact}`);
  return { format: 'txt', schema_version: 1, content_version: book.hash, range: { start, end: start + exact.length }, quote: quoteAt(book.text, start, start + exact.length), ...over } as TextRange;
}
/** A TXT range by offsets. */
const txtAt = (book: ReadyBook, start: number, end: number): TextRange =>
  ({ format: 'txt', schema_version: 1, content_version: book.hash, range: { start, end }, quote: quoteAt(book.text, start, end) }) as TextRange;
/** An EPUB range in the resource at `index` of the reading order; the server cannot read the resource, so the quote is what the test says. */
const epubAt = (book: ReadyBook, index: number, start: number, end: number, over: Record<string, unknown> = {}): TextRange =>
  ({
    format: 'epub',
    schema_version: 1,
    content_version: book.hash,
    href: book.hrefs[index],
    progression: 0.25,
    range: { start, end },
    quote: { exact: 'q'.repeat(end - start), prefix: 'before ', suffix: ' after' },
    ...over,
  }) as TextRange;

let operation = 0;
const opId = (): string => `annotation-op-${String((operation += 1)).padStart(6, '0')}`;
const createBody = (range: unknown, color = 'yellow', note: string | undefined = '', over: Record<string, unknown> = {}) => ({ operation_id: opId(), tab_id: TAB, range, color, ...(note === undefined ? {} : { note }), ...over });
const patchBody = (revision: number, change: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ operation_id: opId(), expected_revision: revision, tab_id: TAB, ...change, ...over });
const deleteBody = (revision: number, over: Record<string, unknown> = {}) => ({ operation_id: opId(), expected_revision: revision, tab_id: TAB, ...over });

/** Makes a highlight through the service; the test fails when it is not created. */
function make(h: Harness, book: ReadyBook, range: unknown, color = 'yellow', note = '', over: Record<string, unknown> = {}): Annotation {
  const outcome = h.annotations.create(book.id, createBody(range, color, note, over));
  assert.equal(outcome.kind, 'created', JSON.stringify(outcome).slice(0, 300));
  return (outcome as { kind: 'created'; data: Annotation }).data;
}

const listed = (h: Harness, book: ReadyBook): Annotation[] => {
  const outcome = h.annotations.list(book.id, 100);
  assert.equal(outcome.kind, 'listed');
  return outcome.kind === 'listed' ? outcome.data : [];
};

const request = (method: string, url: string, body?: unknown): Request =>
  new Request(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const annotationsUrl = (id: string, query = ''): string => `${ORIGIN}/api/books/${id}/annotations${query}`;
const annotationUrl = (id: string): string => `${ORIGIN}/api/annotations/${id}`;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MISSING = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const refused = (status: number, code: string) => ({ kind: 'refused', status, code });

test('highlights: one is made in a TXT and in an EPUB book, returned with revision 1 and the tab, and kept exactly as sent', async () => {
  const h = harness();
  const txt = await readyBook(h, 'txt');
  const epub = await readyBook(h, 'epub');

  const range = txtRange(txt, 'Every morning the tide went out');
  const first = make(h, txt, range, 'green', 'The first line.');
  assert.deepEqual(Object.keys(first).sort(), ['color', 'created_at', 'id', 'kind', 'note', 'range', 'revision', 'updated_at', 'updated_in']);
  assert.equal(first.kind, 'highlight');
  assert.deepEqual(first.range, range);
  assert.equal(first.color, 'green');
  assert.equal(first.note, 'The first line.');
  assert.equal(first.revision, 1);
  assert.equal(first.updated_in, TAB);
  assert.match(first.created_at, ISO_TIME);
  assert.equal(first.updated_at, first.created_at);
  assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const passage = epubAt(epub, 2, 120, 150);
  const second = make(h, epub, passage, 'blue', 'In the EPUB.');
  assert.deepEqual(second.range, passage);
  assert.deepEqual(listed(h, epub), [second]);
  assert.deepEqual(listed(h, txt), [first]);

  // The note may be left out: it is empty, and a highlight without a note is a highlight all the same.
  const bare = h.annotations.create(txt.id, createBody(txtRange(txt, '"The sea is earlier," she said.'), 'blue', undefined));
  assert.equal(bare.kind, 'created');
  assert.equal(bare.kind === 'created' && bare.data.note, '');
  await h.close();
});

test('highlights: the sort key orders a TXT start offset, then an EPUB resource and its start offset', async () => {
  const h = harness();
  const txt = await readyBook(h, 'txt');
  const epub = await readyBook(h, 'epub');
  assert.ok(epub.hrefs.length >= 3);

  const late = make(h, txt, txtAt(txt, 200, 230), 'yellow', 'late');
  const early = make(h, txt, txtAt(txt, 10, 40), 'yellow', 'early');
  const middle = make(h, txt, txtAt(txt, 60, 90), 'yellow', 'middle');
  assert.deepEqual(listed(h, txt).map((a) => a.id), [early.id, middle.id, late.id], 'TXT: by start offset, not the order made');
  assert.deepEqual(
    (h.db.prepare('SELECT sort_key FROM annotations WHERE book_id = ? ORDER BY sort_key').all(txt.id) as { sort_key: number }[]).map((row) => row.sort_key),
    [10, 60, 200],
  );

  const third = make(h, epub, epubAt(epub, 2, 5, 20), 'yellow', 'third');
  const firstLate = make(h, epub, epubAt(epub, 0, 900, 930), 'yellow', 'first-late');
  const firstEarly = make(h, epub, epubAt(epub, 0, 3, 30), 'yellow', 'first-early');
  const second = make(h, epub, epubAt(epub, 1, 40, 60), 'yellow', 'second');
  assert.deepEqual(listed(h, epub).map((a) => a.id), [firstEarly.id, firstLate.id, second.id, third.id], 'EPUB: the reading order first, then the start offset');
  const keys = (h.db.prepare('SELECT sort_key FROM annotations WHERE book_id = ? ORDER BY sort_key').all(epub.id) as { sort_key: number }[]).map((row) => row.sort_key);
  assert.deepEqual(keys, [3, 900, POSITION_SCALE + 40, 2 * POSITION_SCALE + 5]);
  await h.close();
});

test('highlights: a change is committed before it is acknowledged, so a new connection to the file lists it (I15)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const first = make(h, book, txtAt(book, 40, 60), 'yellow', 'First');
  const second = make(h, book, txtAt(book, 80, 100), 'blue', 'Second');
  const changed = h.annotations.update(first.id, patchBody(1, { color: 'green', note: 'Changed' }));
  assert.equal(changed.kind, 'saved');
  assert.equal(h.annotations.remove(second.id, deleteBody(1)).kind, 'saved');

  const other = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const reopened = createAnnotationService({ db: other, dataRoot: h.root, profileId: PROFILE, prepared: h.prepared });
    const outcome = reopened.list(book.id, 100);
    assert.equal(outcome.kind, 'listed');
    assert.deepEqual(outcome.kind === 'listed' && outcome.data, [(changed as { data: Annotation }).data]);
  } finally {
    other.close();
  }
  await h.close();
});

test('highlights: a colour change, a note change and both each take the next revision and keep what was not sent', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txtAt(book, 5, 30), 'yellow', 'Original');

  const recoloured = h.annotations.update(mark.id, patchBody(1, { color: 'blue' }, { tab_id: OTHER_TAB }));
  assert.equal(recoloured.kind, 'saved');
  const a = (recoloured as { data: Annotation }).data;
  assert.deepEqual({ color: a.color, note: a.note, revision: a.revision, updated_in: a.updated_in }, { color: 'blue', note: 'Original', revision: 2, updated_in: OTHER_TAB });
  assert.deepEqual(a.range, mark.range);
  assert.equal(a.created_at, mark.created_at);

  const noted = h.annotations.update(mark.id, patchBody(2, { note: '' }));
  assert.equal(noted.kind, 'saved');
  const b = (noted as { data: Annotation }).data;
  assert.deepEqual({ color: b.color, note: b.note, revision: b.revision, updated_in: b.updated_in }, { color: 'blue', note: '', revision: 3, updated_in: TAB });

  const both = h.annotations.update(mark.id, patchBody(3, { color: 'green', note: 'Both' }));
  assert.equal(both.kind, 'saved');
  assert.deepEqual(listed(h, book), [(both as { data: Annotation }).data]);
  assert.equal((listed(h, book)[0] as Annotation).revision, 4);

  // A change to the same values is still a change: it takes the next revision.
  assert.equal(h.annotations.update(mark.id, patchBody(4, { color: 'green' })).kind, 'saved');
  assert.equal((listed(h, book)[0] as Annotation).revision, 5);
  await h.close();
});

test('highlights: a delete takes the next revision, leaves a tombstone, and the list shows only live highlights', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const keep = make(h, book, txtAt(book, 5, 30));
  const doomed = make(h, book, txtAt(book, 50, 80));
  const removed = h.annotations.remove(doomed.id, deleteBody(1, { tab_id: OTHER_TAB }));
  assert.equal(removed.kind, 'saved');
  const tombstone = (removed as { data: RecordTombstone }).data;
  assert.deepEqual(Object.keys(tombstone).sort(), ['deleted_at', 'id', 'revision']);
  assert.equal(tombstone.id, doomed.id);
  assert.equal(tombstone.revision, 2);
  assert.match(tombstone.deleted_at, ISO_TIME);
  assert.deepEqual(listed(h, book), [keep]);
  assert.deepEqual({ ...h.db.prepare('SELECT revision, deleted_at, updated_in FROM annotations WHERE id = ?').get(doomed.id) }, { revision: 2, deleted_at: tombstone.deleted_at, updated_in: OTHER_TAB });
  await h.close();
});

test('highlights: replaying a create returns the same highlight, with 200 where the first was 201, and makes no second one', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub');
  const body = createBody(epubAt(book, 1, 10, 40), 'green', 'Once');
  const first = await annotationsRoute.POST(request('POST', annotationsUrl(book.id), body), idParams(book.id));
  assert.equal(first.status, 201);
  const created = (await json<ApiSuccess<Annotation>>(first)).data;
  const replay = await annotationsRoute.POST(request('POST', annotationsUrl(book.id), body), idParams(book.id));
  assert.equal(replay.status, 200);
  assert.deepEqual((await json<ApiSuccess<Annotation>>(replay)).data, created);
  assert.equal(count(h.db, 'annotations'), 1);

  // The replay is the original answer even after the highlight has changed, and after it was deleted (I17).
  assert.equal(h.annotations.update(created.id, patchBody(1, { note: 'Twice' })).kind, 'saved');
  assert.deepEqual(h.annotations.create(book.id, body), { kind: 'replayed', data: created });
  assert.equal(h.annotations.remove(created.id, deleteBody(2)).kind, 'saved');
  assert.deepEqual(h.annotations.create(book.id, body), { kind: 'replayed', data: created });
  assert.equal(count(h.db, 'annotations'), 1, 'a replay never makes a second record or revives the deleted one');
  assert.deepEqual(listed(h, book), []);
  await h.close();
});

test('highlights: an operation_id used for another request is operation_id_reused, for a create, a change and a delete', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const other = await readyBook(h, 'pdf');
  const mark = make(h, book, txtAt(book, 3, 20), 'yellow', 'One');
  const used = { operation_id: 'shared-operation-id' };

  assert.equal(h.annotations.create(book.id, createBody(txtAt(book, 30, 50), 'yellow', 'Two', used)).kind, 'created');
  const reused = refused(409, 'operation_id_reused');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 31, 50), 'yellow', 'Two', used)), reused, 'another range');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 30, 50), 'green', 'Two', used)), reused, 'another colour');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 30, 50), 'yellow', 'Three', used)), reused, 'another note');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 30, 50), 'yellow', 'Two', { ...used, tab_id: OTHER_TAB })), reused, 'another tab');
  assert.deepEqual(h.annotations.create(book.id, createBody({ format: 'txt' }, 'yellow', 'Two', used)), reused, 'a range that is not one');
  assert.deepEqual(h.annotations.create(other.id, createBody(txtAt(book, 30, 50), 'yellow', 'Two', used)), reused, 'another book, even a PDF');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { note: 'Changed' }, used)), reused, 'a change under a create’s ID');
  assert.deepEqual(h.annotations.remove(mark.id, deleteBody(1, used)), reused, 'a delete under a create’s ID');

  const changeId = { operation_id: 'change-operation-id' };
  assert.equal(h.annotations.update(mark.id, patchBody(1, { note: 'Changed' }, changeId)).kind, 'saved');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(2, { note: 'Changed' }, changeId)), reused, 'the same ID on another revision');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { note: 'Other' }, changeId)), reused, 'the same ID with another note');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { color: 'blue' }, changeId)), reused, 'the same ID with a colour instead');
  assert.equal(count(h.db, 'annotations'), 2);
  await h.close();
});

test('highlights: when the operation record was trimmed away, a replayed create is refused, never a second record or a revival', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txtAt(book, 10, 40), 'yellow', 'Trimmed');
  assert.equal(h.annotations.create(book.id, body).kind, 'created');
  const insert = h.db.prepare("INSERT INTO operations (operation_id, scope, request_hash, response, created_at) VALUES (?, 'x', ?, '{}', 't')");
  h.db.exec('BEGIN');
  for (let index = 0; index < OPERATIONS_RETAINED; index += 1) insert.run(`filler-operation-${index}`, 'a'.repeat(64));
  h.db.exec('COMMIT');
  h.db.prepare('DELETE FROM operations WHERE rowid <= (SELECT rowid FROM operations ORDER BY rowid DESC LIMIT 1 OFFSET ?)').run(OPERATIONS_RETAINED);
  assert.equal(h.db.prepare('SELECT 1 FROM operations WHERE operation_id = ?').get(body.operation_id), undefined);

  assert.deepEqual(h.annotations.create(book.id, body), refused(409, 'operation_id_reused'));
  assert.equal(count(h.db, 'annotations'), 1);
  await h.close();
});

test('highlights: a range that is not a passage of this book is 422 invalid_locator and nothing is saved (I14)', async () => {
  const h = harness();
  const txt = await readyBook(h, 'txt');
  const epub = await readyBook(h, 'epub');
  const long = await readyBook(
    h,
    'txt',
    'the-long-tide.txt',
    Buffer.from(`${Array.from({ length: 90 }, (_, i) => `Line ${i + 1}. The long tide came in and went out again over the flat grey sand.`).join('\n')}\n`, 'utf8'),
  );
  assert.ok(long.length > 4_001);
  const ok = txtRange(txt, 'Every morning the tide went out') as Extract<TextRange, { format: 'txt' }>;
  const epubOk = epubAt(epub, 0, 10, 40) as Extract<TextRange, { format: 'epub' }>;
  const end = txt.length;

  const bad: [ReadyBook, unknown, string][] = [
    [txt, { ...ok, quote: { ...ok.quote, exact: 'Every evening the tide went out' } }, 'a TXT quote that is not the text at its offsets'],
    [txt, { ...ok, range: { start: ok.range.start + 1, end: ok.range.end + 1 } }, 'TXT offsets that do not hold the quote'],
    [txt, txtAt(txt, end - 3, end + 1), 'a TXT range past the end of the text'],
    [txt, { ...ok, range: { start: end + 10, end: end + 41 } }, 'a TXT range wholly past the end'],
    [txt, { ...ok, range: { start: ok.range.start, end: ok.range.start } }, 'an empty TXT range'],
    [txt, { ...ok, range: { start: ok.range.end, end: ok.range.start } }, 'a backwards TXT range'],
    [txt, { ...ok, range: { start: -1, end: 5 } }, 'a negative offset'],
    [txt, { ...ok, range: { start: 0.5, end: 5 } }, 'a fractional offset'],
    [txt, { ...ok, content_version: 'f'.repeat(64) }, 'another content_version'],
    [txt, { ...ok, content_version: undefined }, 'no content_version'],
    [txt, { ...ok, schema_version: 2 }, 'another schema_version'],
    [txt, { ...ok, extra: 1 }, 'an unknown field on the range'],
    [txt, { ...ok, quote: { ...ok.quote, extra: 1 } }, 'an unknown field on the quote'],
    [txt, { ...ok, quote: { exact: ok.quote.exact } }, 'a quote without its context'],
    [txt, { ...ok, quote: { ...ok.quote, prefix: 'p'.repeat(65) } }, 'a prefix over 64 characters'],
    [txt, { ...ok, quote: { ...ok.quote, suffix: 's'.repeat(65) } }, 'a suffix over 64 characters'],
    [txt, { ...ok, quote: { ...ok.quote, exact: '' } }, 'an empty quote'],
    [txt, { ...ok, quote: { ...ok.quote, exact: 5 } }, 'a quote that is not text'],
    [txt, { ...ok, range: 'start' }, 'a range that is not an object'],
    [txt, 'a range', 'a range that is a string'],
    [txt, [ok], 'a range that is an array'],
    [txt, null, 'a null range'],
    [txt, { ...epubOk, content_version: txt.hash }, 'an EPUB range on a TXT book'],
    [txt, { ...ok, format: 'pdf' }, 'a PDF-format range'],
    [long, txtAt(long, 0, 4_001), 'a TXT range of 4,001 characters'],
    [epub, { ...epubOk, href: 'OEBPS/not-in-the-book.xhtml' }, 'an EPUB href outside the reading order'],
    [epub, { ...epubOk, href: '../package.opf' }, 'an EPUB href that escapes the publication'],
    [epub, { ...epubOk, href: '' }, 'an empty href'],
    [epub, { ...epubOk, href: 7 }, 'an href that is not text'],
    [epub, { ...epubOk, href: undefined }, 'no href'],
    [epub, { ...epubOk, progression: 1.5 }, 'a progression above 1'],
    [epub, { ...epubOk, progression: -0.1 }, 'a progression below 0'],
    [epub, { ...epubOk, progression: '0.5' }, 'a progression that is text'],
    [epub, { ...epubOk, progression: undefined }, 'no progression'],
    [epub, epubAt(epub, 0, 0, 4_001), 'an EPUB range of 4,001 characters'],
    [epub, epubAt(epub, 0, 30, 30), 'an empty EPUB range'],
    [epub, { ...epubOk, range: { start: POSITION_SCALE - 10, end: POSITION_SCALE } }, 'an EPUB range past what a sort key holds'],
    [epub, { ...epubOk, quote: { ...epubOk.quote, exact: 'x'.repeat(4_001) } }, 'a quote over 4,000 characters'],
    [epub, { ...epubOk, content_version: txt.hash }, 'another book’s content_version on an EPUB'],
    [epub, { ...ok, content_version: epub.hash }, 'a TXT range on an EPUB'],
    [epub, { ...epubOk, range: { ...epubOk.range, extra: 1 } }, 'an unknown field on the offsets'],
  ];
  for (const [book, range, what] of bad) {
    assert.deepEqual(h.annotations.create(book.id, createBody(range)), refused(422, 'invalid_locator'), what);
  }
  for (const book of [txt, long, epub]) assert.deepEqual(listed(h, book), []);
  assert.equal(count(h.db, 'annotations'), 0);
  assert.equal(count(h.db, 'operations'), 0, 'a refusal is not remembered');

  // The limits themselves are allowed: exactly 4,000 characters, and a quote of 4,000.
  const widest = h.annotations.create(long.id, createBody(txtAt(long, 0, 4_000), 'green'));
  assert.equal(widest.kind, 'created');
  assert.equal(widest.kind === 'created' && widest.data.range.quote.exact.length, 4_000);
  assert.equal(h.annotations.create(epub.id, createBody(epubAt(epub, 0, 0, 4_000))).kind, 'created');
  await h.close();
});

test('highlights: the quote is plain text in NFC, the note too, and neither takes C0 controls but tab and line feed', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub');
  const base = epubAt(book, 0, 0, 5) as Extract<TextRange, { format: 'epub' }>;
  const withQuote = (quote: Record<string, unknown>) => ({ ...base, quote: { ...base.quote, ...quote } });

  // A decomposed e with an acute accent is stored composed; the quote and the note alike.
  const decomposed = 'cafe\u0301';
  const composed = 'caf\u00e9';
  const made = make(h, book, withQuote({ exact: decomposed, prefix: decomposed, suffix: decomposed }), 'yellow', decomposed);
  assert.equal(made.note, composed);
  assert.deepEqual(made.range.quote, { exact: composed, prefix: composed, suffix: composed });

  // A note that breaks a rule is a malformed request (400); a quote that does is a range that is not a passage (422).
  const badRequest = refused(400, 'invalid_request');
  const notPassage = refused(422, 'invalid_locator');
  for (const [what, quote, note, answer] of [
    ['NUL in the note', {}, 'a\u0000b', badRequest],
    ['a vertical tab in the note', {}, 'a\u000bb', badRequest],
    ['an escape in the note', {}, 'a\u001bb', badRequest],
    ['a carriage return in the note', {}, 'a\rb', badRequest],
    ['a lone surrogate in the note', {}, 'a\ud800b', badRequest],
    ['a note that is not text', {}, 5, badRequest],
    ['a note that is null', {}, null, badRequest],
    ['a control in the quote', { exact: 'a\u0001b' }, '', notPassage],
    ['a control in the prefix', { prefix: 'a\u0007b' }, '', notPassage],
    ['a control in the suffix', { suffix: 'a\u001fb' }, '', notPassage],
    ['a lone surrogate in the prefix', { prefix: 'a\udc00' }, '', notPassage],
  ] as [string, Record<string, unknown>, unknown, unknown][]) {
    assert.deepEqual(h.annotations.create(book.id, createBody(withQuote(quote), 'yellow', note as string)), answer, what);
  }

  // Tab and line feed are allowed; markup is text and comes back exactly as sent; Arabic with its diacritics too.
  const markup = `<b>bold</b> & <i>it</i> <script>alert("x")</script> <img src=x onerror="alert(1)"> &amp; &lt;p&gt; 'quoted'\nسطرٌ ثانٍ\tمع علامة`;
  const arabic = 'كِتَابٌ';
  const second = make(h, book, withQuote({ exact: arabic }), 'green', markup);
  assert.equal(second.note, markup);
  assert.equal(second.range.quote.exact, arabic);
  assert.equal(listed(h, book).find((a) => a.id === second.id)?.note, markup);

  // A note of exactly 10,000 characters is kept whole; one more is refused.
  assert.equal(make(h, book, base, 'blue', 'n'.repeat(10_000)).note.length, 10_000);
  assert.deepEqual(h.annotations.create(book.id, createBody(base, 'blue', 'n'.repeat(10_001))), refused(400, 'invalid_request'));
  assert.equal(count(h.db, 'annotations'), 3);
  await h.close();
});

test('highlights: a colour outside the palette, or a malformed request, is invalid_request (400) and saves nothing', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const range = txtAt(book, 5, 30);
  const invalid = refused(400, 'invalid_request');
  const good = createBody(range);
  const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));

  for (const [what, body] of [
    ['red', createBody(range, 'red')],
    ['Yellow', createBody(range, 'Yellow')],
    ['a CSS colour', createBody(range, '#ffff00')],
    ['no colour', without('color')],
    ['a colour that is a number', createBody(range, 5 as unknown as string)],
    ['no operation_id', without('operation_id')],
    ['a short operation_id', createBody(range, 'yellow', '', { operation_id: 'short' })],
    ['an operation_id with a slash', createBody(range, 'yellow', '', { operation_id: 'has/a/slash-in-it' })],
    ['no tab_id', without('tab_id')],
    ['a short tab_id', createBody(range, 'yellow', '', { tab_id: 'tab' })],
    ['a tab_id with a space', createBody(range, 'yellow', '', { tab_id: 'tab with space' })],
    ['a tab_id of 65 characters', createBody(range, 'yellow', '', { tab_id: 'a'.repeat(65) })],
    ['no range', without('range')],
    ['an unknown field', createBody(range, 'yellow', '', { kind: 'highlight' })],
    ['a body that is a string', 'x'],
    ['a body that is null', null],
    ['a body that is an array', [good]],
  ] as [string, unknown][]) {
    assert.deepEqual(h.annotations.create(book.id, body), invalid, what);
  }
  assert.equal(count(h.db, 'annotations'), 0);

  // The same for a change and a delete.
  const mark = make(h, book, range, 'yellow', 'Kept.');
  for (const [what, body] of [
    ['a change with neither colour nor note', patchBody(1, {})],
    ['a colour outside the palette', patchBody(1, { color: 'red' })],
    ['a note over 10,000 characters', patchBody(1, { note: 'n'.repeat(10_001) })],
    ['a note that is not text', patchBody(1, { note: 5 })],
    ['a note with a control', patchBody(1, { note: 'a\u0000b' })],
    ['a null colour', patchBody(1, { color: null })],
    ['a range, which no change may touch', patchBody(1, { note: 'x', range })],
    ['a label', patchBody(1, { note: 'x', label: 'x' })],
    ['no revision', { operation_id: opId(), tab_id: TAB, note: 'x' }],
    ['a fractional revision', patchBody(1.5, { note: 'x' })],
    ['a negative revision', patchBody(-1, { note: 'x' })],
    ['a revision that is text', patchBody('1' as unknown as number, { note: 'x' })],
    ['no tab_id', { operation_id: opId(), expected_revision: 1, note: 'x' }],
    ['no operation_id', { expected_revision: 1, tab_id: TAB, note: 'x' }],
    ['a body that is a string', 'x'],
  ] as [string, unknown][]) {
    assert.deepEqual(h.annotations.update(mark.id, body), invalid, what);
  }
  for (const [what, body] of [
    ['a delete with a note', deleteBody(1, { note: 'x' })],
    ['a delete without a tab', { operation_id: opId(), expected_revision: 1 }],
    ['a delete without a revision', { operation_id: opId(), tab_id: TAB }],
    ['a delete with a text revision', deleteBody('1' as unknown as number)],
    ['a delete with a body that is null', null],
  ] as [string, unknown][]) {
    assert.deepEqual(h.annotations.remove(mark.id, body), invalid, what);
  }
  assert.deepEqual(listed(h, book), [mark], 'none of the refusals changed anything');
  await h.close();
});

test('highlights: a PDF book takes no highlight, whatever range is sent, and its list is empty (I18)', async () => {
  const h = harness();
  const pdf = await readyBook(h, 'pdf');
  const quote = { exact: 'The river kept its own notebook in the reeds.', prefix: '', suffix: '' };
  const unsupported = refused(422, 'unsupported_annotation');
  for (const range of [
    { format: 'txt', schema_version: 1, content_version: pdf.hash, range: { start: 0, end: quote.exact.length }, quote },
    { format: 'epub', schema_version: 1, content_version: pdf.hash, href: 'page-1', progression: 0, range: { start: 0, end: quote.exact.length }, quote },
    { format: 'pdf', schema_version: 1, content_version: pdf.hash, page: 1 },
    { nonsense: true },
    'a string',
    null,
  ]) {
    assert.deepEqual(h.annotations.create(pdf.id, createBody(range, 'yellow', 'A note.')), unsupported, JSON.stringify(range).slice(0, 60));
  }
  assert.equal(count(h.db, 'annotations'), 0);
  assert.deepEqual(listed(h, pdf), []);
  const response = await annotationsRoute.POST(request('POST', annotationsUrl(pdf.id), createBody({ format: 'txt' })), idParams(pdf.id));
  assert.equal(response.status, 422);
  const body = await json<ApiError>(response);
  assert.equal(body.error.code, 'unsupported_annotation');
  assert.ok(body.error.message.length > 0 && body.error.message.length < 200);
  await h.close();
});

test('highlights: when the prepared files are not the book that was imported, the range is not checked against them: 409 content_mismatch', async () => {
  const h = harness();
  const epub = await readyBook(h, 'epub');
  unlinkSync(preparedManifest(h.root, epub.id));
  assert.deepEqual(h.annotations.create(epub.id, createBody(epubAt(epub, 0, 10, 40))), refused(409, 'content_mismatch'));

  const txt = await readyBook(h, 'txt');
  const range = txtAt(txt, 5, 30);
  assert.equal(h.annotations.create(txt.id, createBody(range)).kind, 'created');
  // A text of another length is not the one imported; neither is a missing file.
  writeFileSync(preparedText(h.root, txt.id), `${txt.text}x`);
  assert.deepEqual(h.annotations.create(txt.id, createBody(range)), refused(409, 'content_mismatch'));
  unlinkSync(preparedText(h.root, txt.id));
  assert.deepEqual(h.annotations.create(txt.id, createBody(range)), refused(409, 'content_mismatch'));
  assert.equal(count(h.db, 'annotations'), 1);
  // The highlight that was saved stays listed and can still be changed, whatever has happened to the files.
  assert.equal(listed(h, txt).length, 1);
  await h.close();
});

test('highlights: a book that does not exist or is not ready has no highlights to list or make, and a highlight of one cannot be changed', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txtAt(book, 1, 20));
  const notFound = refused(404, 'not_found');
  assert.deepEqual(h.annotations.list(MISSING, 10), notFound);
  assert.deepEqual(h.annotations.create(MISSING, createBody(txtAt(book, 1, 20))), notFound);
  assert.deepEqual(h.annotations.update(MISSING, patchBody(1, { note: 'x' })), notFound);
  assert.deepEqual(h.annotations.remove(MISSING, deleteBody(1)), notFound);
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(book.id);
  assert.deepEqual(h.annotations.list(book.id, 10), notFound);
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 2, 20))), notFound);
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { note: 'x' })), notFound);
  assert.deepEqual(h.annotations.remove(mark.id, deleteBody(1)), notFound);
  assert.equal(count(h.db, 'annotations'), 1);
  await h.close();
});

test('highlights: a book holds at most 5,000 live ones; a deleted one does not count, and the one past the cap is 422 limit_reached', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const first = make(h, book, txtAt(book, 1, 20));
  const insert = h.db.prepare(
    `INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in) VALUES (?, ?, 'highlight', '{}', 'yellow', '', ?, 1, 't', 't', 'tab-aaaaaaaa')`,
  );
  h.db.exec('BEGIN');
  for (let index = 1; index < ANNOTATIONS_PER_BOOK_MAX; index += 1) insert.run(`filler-${index}`, book.id, 1);
  h.db.exec('COMMIT');
  assert.equal(count(h.db, 'annotations'), ANNOTATIONS_PER_BOOK_MAX);

  const full = refused(422, 'limit_reached');
  const body = createBody(txtAt(book, 2, 20));
  assert.deepEqual(h.annotations.create(book.id, body), full);
  assert.equal(count(h.db, 'annotations'), ANNOTATIONS_PER_BOOK_MAX);
  assert.equal(h.annotations.remove(first.id, deleteBody(1)).kind, 'saved');
  assert.equal(h.annotations.create(book.id, body).kind, 'created', 'a deleted highlight frees its place');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 3, 20))), full);
  const response = await annotationsRoute.POST(request('POST', annotationsUrl(book.id), createBody(txtAt(book, 3, 20))), idParams(book.id));
  assert.equal(response.status, 422);
  assert.equal((await json<ApiError>(response)).error.code, 'limit_reached');

  // Bookmarks and another book's highlights have caps of their own.
  const other = await readyBook(h, 'epub');
  assert.equal(h.annotations.create(other.id, createBody(epubAt(other, 0, 1, 20))).kind, 'created');
  await h.close();
});

test('highlights: a change or a delete on a stale revision is 409 revision_conflict with the current highlight, and changes nothing (I16)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txtAt(book, 7, 40), 'yellow', 'Original');
  const changed = h.annotations.update(mark.id, patchBody(1, { note: 'Changed in tab A' }));
  assert.equal(changed.kind, 'saved');
  const current = (changed as { data: Annotation }).data;

  const conflict = { kind: 'conflict', code: 'revision_conflict', current };
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { note: 'Changed in tab B' }, { tab_id: OTHER_TAB })), conflict, 'a note edit');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(1, { color: 'blue' }, { tab_id: OTHER_TAB })), conflict, 'a colour change');
  assert.deepEqual(h.annotations.remove(mark.id, deleteBody(1, { tab_id: OTHER_TAB })), conflict, 'a delete');
  assert.deepEqual(h.annotations.update(mark.id, patchBody(3, { note: 'A revision from the future' })), conflict);
  assert.deepEqual(h.annotations.update(mark.id, patchBody(0, { note: 'Revision zero' })), conflict);
  assert.deepEqual(listed(h, book), [current]);
  assert.equal(count(h.db, 'operations'), 2, 'a conflict is not remembered: the create and the one good change');

  // The route answers 409 with the error envelope and the current highlight in data.current.
  const response = await annotationRoute.PATCH(request('PATCH', annotationUrl(mark.id), patchBody(1, { color: 'blue' }, { tab_id: OTHER_TAB })), idParams(mark.id));
  assert.equal(response.status, 409);
  const body = await json<RevisionConflict<Annotation>>(response);
  assert.equal(body.error.code, 'revision_conflict');
  assert.deepEqual(body.data.current, current);
  assert.ok(body.request_id);
  const deleted = await annotationRoute.DELETE(request('DELETE', annotationUrl(mark.id), deleteBody(1)), idParams(mark.id));
  assert.equal(deleted.status, 409);
  assert.deepEqual((await json<RevisionConflict<Annotation>>(deleted)).data.current, current);

  // The adopting tab sends again on the current revision, with a new operation ID.
  assert.equal(h.annotations.update(mark.id, patchBody(2, { note: 'Changed in tab B' }, { tab_id: OTHER_TAB })).kind, 'saved');
  await h.close();
});

test('highlights: a change or a delete of a deleted highlight is 409 record_deleted with its tombstone, and never revives it (I17)', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub');
  const mark = make(h, book, epubAt(book, 1, 7, 40), 'green', 'Doomed');
  const removed = h.annotations.remove(mark.id, deleteBody(1));
  assert.equal(removed.kind, 'saved');
  const tombstone = (removed as { data: RecordTombstone }).data;

  const gone = { kind: 'conflict', code: 'record_deleted', current: tombstone };
  for (const revision of [1, 2, 3]) {
    assert.deepEqual(h.annotations.update(mark.id, patchBody(revision, { note: 'Back again' })), gone, `a note edit on revision ${revision}`);
    assert.deepEqual(h.annotations.update(mark.id, patchBody(revision, { color: 'blue' })), gone, `a colour change on revision ${revision}`);
    assert.deepEqual(h.annotations.remove(mark.id, deleteBody(revision)), gone, `a delete on revision ${revision}`);
  }
  assert.deepEqual(listed(h, book), []);
  assert.deepEqual({ ...h.db.prepare('SELECT revision, deleted_at, note, color FROM annotations WHERE id = ?').get(mark.id) }, { revision: 2, deleted_at: tombstone.deleted_at, note: 'Doomed', color: 'green' });

  const response = await annotationRoute.PATCH(request('PATCH', annotationUrl(mark.id), patchBody(1, { note: 'Back again' })), idParams(mark.id));
  assert.equal(response.status, 409);
  const body = await json<RecordDeleted>(response);
  assert.equal(body.error.code, 'record_deleted');
  assert.deepEqual(body.data.current, tombstone);
  assert.ok(body.error.message.length > 0);
  const again = await annotationRoute.DELETE(request('DELETE', annotationUrl(mark.id), deleteBody(1)), idParams(mark.id));
  assert.equal(again.status, 409);
  assert.equal((await json<RecordDeleted>(again)).error.code, 'record_deleted');
  await h.close();
});

test('highlights: a replayed change or delete returns its original answer, even when the highlight has moved on', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txtAt(book, 7, 40), 'yellow', 'Original');
  const edit = patchBody(1, { note: 'Edited once' });
  const first = h.annotations.update(mark.id, edit);
  assert.equal(first.kind, 'saved');
  const original = (first as { data: Annotation }).data;
  assert.deepEqual(h.annotations.update(mark.id, edit), { kind: 'replayed', data: original });
  assert.equal(h.annotations.update(mark.id, patchBody(2, { color: 'blue' })).kind, 'saved');
  assert.deepEqual(h.annotations.update(mark.id, edit), { kind: 'replayed', data: original }, 'the original answer, not the current highlight');
  assert.equal(listed(h, book)[0]?.revision, 3, 'a replay changed nothing');

  const remove = deleteBody(3);
  const removed = h.annotations.remove(mark.id, remove);
  assert.equal(removed.kind, 'saved');
  assert.deepEqual(h.annotations.remove(mark.id, remove), { kind: 'replayed', data: (removed as { data: RecordTombstone }).data });
  assert.deepEqual(h.annotations.update(mark.id, edit), { kind: 'replayed', data: original }, 'a replayed change of a deleted highlight is still its answer');
  assert.deepEqual({ ...h.db.prepare('SELECT revision FROM annotations WHERE id = ?').get(mark.id) }, { revision: 4 });
  await h.close();
});

test('highlights: two creates with different operation IDs make two highlights, even on the same passage', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const a = make(h, book, txtAt(book, 9, 30), 'yellow', 'Same');
  const b = make(h, book, txtAt(book, 9, 30), 'yellow', 'Same');
  assert.notEqual(a.id, b.id);
  assert.equal(listed(h, book).length, 2);
  await h.close();
});

test('highlights: a list pages in reading order with its cursor, every highlight once, ties kept in a stable order', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const made: Annotation[] = [];
  for (const start of [50, 10, 30, 30, 30, 70, 20]) made.push(make(h, book, txtAt(book, start, start + 5), 'yellow', `at ${start}`));
  const all = listed(h, book);
  assert.equal(all.length, 7);
  assert.deepEqual(
    all.map((a) => a.range.range.start),
    [10, 20, 30, 30, 30, 50, 70],
  );

  const paged: string[] = [];
  let cursor: PositionCursor | null = null;
  for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
    const outcome = h.annotations.list(book.id, 3, cursor);
    assert.equal(outcome.kind, 'listed');
    if (outcome.kind !== 'listed') return;
    assert.ok(outcome.data.length <= 3);
    paged.push(...outcome.data.map((a) => a.id));
    if (outcome.nextCursor === null) break;
    cursor = decodePositionCursor(outcome.nextCursor);
    assert.notEqual(cursor, null);
  }
  assert.deepEqual(paged, all.map((a) => a.id), 'every highlight once, in the same order as one page');
  assert.equal(new Set(paged).size, made.length);
  await h.close();
});

test('highlight routes: the list route answers the envelope, defaults to 100, and refuses a bad limit, cursor or book', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  make(h, book, txtAt(book, 4, 30), 'yellow', 'One');
  const ok = await annotationsRoute.GET(get(annotationsUrl(book.id)), idParams(book.id));
  assert.equal(ok.status, 200);
  const body = await json<ApiSuccess<Annotation[], { next_cursor: string | null }>>(ok);
  assert.equal(body.data.length, 1);
  assert.equal(body.meta.next_cursor, null);
  assert.ok(body.meta.request_id);
  assert.equal((await annotationsRoute.GET(get(annotationsUrl(book.id, '?limit=1000')), idParams(book.id))).status, 200, 'a limit over 100 is 100');

  for (const query of ['?limit=0', '?limit=-1', '?limit=abc', '?cursor=not-a-cursor', `?cursor=${encodePositionCursor({ sortKey: 1, createdAt: 'yesterday', id: MISSING })}`]) {
    const response = await annotationsRoute.GET(get(annotationsUrl(book.id, query)), idParams(book.id));
    assert.equal(response.status, 400, query);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_request');
  }
  assert.equal((await annotationsRoute.GET(get(annotationsUrl(MISSING)), idParams(MISSING))).status, 404);
  assert.equal((await annotationsRoute.GET(get(annotationsUrl('x')), idParams('x'))).status, 400);
  await h.close();
});

test('highlight routes: the status of each answer, the 201 and the safe messages', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const range = txtAt(book, 12, 40);
  const created = await annotationsRoute.POST(request('POST', annotationsUrl(book.id), createBody(range, 'blue', 'Route')), idParams(book.id));
  assert.equal(created.status, 201);
  assert.match(created.headers.get('content-type') ?? '', /^application\/json/);
  const mark = (await json<ApiSuccess<Annotation>>(created)).data;
  assert.equal(mark.note, 'Route');

  const changed = await annotationRoute.PATCH(request('PATCH', annotationUrl(mark.id), patchBody(1, { color: 'green' })), idParams(mark.id));
  assert.equal(changed.status, 200);
  assert.equal((await json<ApiSuccess<Annotation>>(changed)).data.revision, 2);
  const removed = await annotationRoute.DELETE(request('DELETE', annotationUrl(mark.id), deleteBody(2)), idParams(mark.id));
  assert.equal(removed.status, 200);
  const tombstone = (await json<ApiSuccess<RecordTombstone>>(removed)).data;
  assert.deepEqual({ id: tombstone.id, revision: tombstone.revision }, { id: mark.id, revision: 3 });

  const big = JSON.stringify({ pad: 'x'.repeat(200_000) });
  const refusals: [Promise<Response>, number, string][] = [
    [annotationsRoute.POST(request('POST', annotationsUrl(book.id), createBody(range, 'red')), idParams(book.id)), 400, 'invalid_request'],
    [annotationsRoute.POST(request('POST', annotationsUrl(book.id), createBody(range, 'yellow', 'n'.repeat(10_001))), idParams(book.id)), 400, 'invalid_request'],
    [annotationsRoute.POST(request('POST', annotationsUrl(book.id), createBody({ ...(range as object), content_version: 'f'.repeat(64) })), idParams(book.id)), 422, 'invalid_locator'],
    [annotationsRoute.POST(request('POST', annotationsUrl(MISSING), createBody(range)), idParams(MISSING)), 404, 'not_found'],
    [annotationRoute.PATCH(request('PATCH', annotationUrl(MISSING), patchBody(1, { note: 'x' })), idParams(MISSING)), 404, 'not_found'],
    [annotationRoute.DELETE(request('DELETE', annotationUrl(MISSING), deleteBody(1)), idParams(MISSING)), 404, 'not_found'],
    [annotationsRoute.POST(new Request(annotationsUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' }), idParams(book.id)), 400, 'invalid_request'],
    [annotationsRoute.POST(new Request(annotationsUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' }), idParams(book.id)), 400, 'invalid_request'],
    [annotationsRoute.POST(new Request(annotationsUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big }), idParams(book.id)), 413, 'invalid_request'],
    [annotationRoute.PATCH(new Request(annotationUrl(mark.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: big }), idParams(mark.id)), 413, 'invalid_request'],
    [annotationRoute.PATCH(request('PATCH', annotationUrl('not-an-id'), patchBody(1, { note: 'x' })), idParams('not-an-id')), 400, 'invalid_request'],
    [annotationRoute.DELETE(request('DELETE', annotationUrl('../../etc'), deleteBody(1)), idParams('../../etc')), 400, 'invalid_request'],
  ];
  for (const [pending, status, code] of refusals) {
    const response = await pending;
    assert.equal(response.status, status, code);
    const body = await json<ApiError>(response);
    assert.equal(body.error.code, code);
    assert.ok(body.error.message.length > 0 && body.error.message.length < 200);
  }
  assert.equal(count(h.db, 'annotations'), 1, 'none of the refusals saved anything');

  // The largest request a highlight can make fits the body cap: 4,000 characters of quote, 128 of context and 10,000 of note, each
  // spelled as a six-byte JSON escape.
  const epub = await readyBook(h, 'epub');
  const heavy = epubAt(epub, 0, 0, 4_000, { quote: { exact: '字'.repeat(4_000), prefix: '字'.repeat(64), suffix: '字'.repeat(64) } });
  const escaped = JSON.stringify(createBody(heavy, 'yellow', '字'.repeat(10_000))).replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  assert.ok(Buffer.byteLength(escaped) > 80_000 && Buffer.byteLength(escaped) < 128 * 1024, 'the heaviest request is ' + Buffer.byteLength(escaped) + ' bytes');
  const full = await annotationsRoute.POST(new Request(annotationsUrl(epub.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: escaped }), idParams(epub.id));
  assert.equal(full.status, 201);
  assert.equal((await json<ApiSuccess<Annotation>>(full)).data.note.length, 10_000);
  await h.close();
});

test('highlight routes: only the offered methods answer, and the others say so in JSON', async () => {
  const h = harness();
  for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
    const response = annotationsRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, POST');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  }
  for (const method of ['GET', 'POST', 'PUT'] as const) {
    const response = annotationRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'PATCH, DELETE');
  }
  await h.close();
});

test('highlight routes without the runtime: a JSON 503, never a crash', async () => {
  const response = await annotationsRoute.GET(get(annotationsUrl(MISSING)), idParams(MISSING));
  assert.equal(response.status, 503);
  assert.equal((await json<ApiError>(response)).error.code, 'processing_failed');
});

test('highlights: a book goes with its highlights and bookmarks, live and deleted, and nothing else goes (D-029)', async () => {
  const h = harness();
  const gone = await readyBook(h, 'txt');
  const kept = await readyBook(h, 'epub');
  const live = make(h, gone, txtAt(gone, 5, 30), 'yellow', 'Live');
  const dead = make(h, gone, txtAt(gone, 50, 80), 'blue', 'Dead');
  assert.equal(h.annotations.remove(dead.id, deleteBody(1)).kind, 'saved');
  const makeBookmark = (bookId: string, locator: unknown) =>
    h.bookmarks.create(bookId, { operation_id: opId(), tab_id: TAB, locator, label: 'A bookmark' });
  assert.equal(makeBookmark(gone.id, { format: 'txt', schema_version: 1, content_version: gone.hash, position: { text_offset: 9 } }).kind, 'created');
  const bookmarkOfGone = makeBookmark(gone.id, { format: 'txt', schema_version: 1, content_version: gone.hash, position: { text_offset: 19 } });
  assert.equal(bookmarkOfGone.kind, 'created');
  assert.equal(h.bookmarks.remove((bookmarkOfGone as { data: { id: string } }).data.id, deleteBody(1)).kind, 'saved');
  const survivor = make(h, kept, epubAt(kept, 0, 3, 30), 'green', 'Survivor');
  assert.equal(makeBookmark(kept.id, { format: 'epub', schema_version: 1, content_version: kept.hash, position: { href: kept.hrefs[0], progression: 0.5 } }).kind, 'created');
  assert.equal(count(h.db, 'annotations'), 3);
  assert.equal(count(h.db, 'bookmarks'), 3);

  h.db.prepare('DELETE FROM books WHERE id = ?').run(gone.id);
  assert.equal(count(h.db, 'annotations'), 1, 'the live highlight and the tombstone went with the book');
  assert.equal(count(h.db, 'bookmarks'), 1, 'the bookmarks of both kinds went with the book');
  assert.deepEqual(listed(h, kept), [survivor]);
  assert.deepEqual(h.annotations.list(gone.id, 10), refused(404, 'not_found'));
  assert.deepEqual(h.annotations.update(live.id, patchBody(1, { note: 'x' })), refused(404, 'not_found'));
  assert.deepEqual(h.annotations.remove(dead.id, deleteBody(2)), refused(404, 'not_found'));
  await h.close();
});

test('highlights: a tombstone older than 30 days is removed at start-up, and an edit of it is then 404, never a revival', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const doomed = make(h, book, txtAt(book, 5, 30));
  const kept = make(h, book, txtAt(book, 50, 80));
  const recent = make(h, book, txtAt(book, 90, 120));
  assert.equal(h.annotations.remove(doomed.id, deleteBody(1)).kind, 'saved');
  assert.equal(h.annotations.remove(recent.id, deleteBody(1)).kind, 'saved');
  const day = 24 * 60 * 60 * 1000;
  h.db.prepare('UPDATE annotations SET deleted_at = ? WHERE id = ?').run(new Date(Date.now() - TOMBSTONE_RETENTION_MS - day).toISOString(), doomed.id);

  assert.equal(purgeTombstones(h.db, Date.now()), 1);
  assert.deepEqual(h.annotations.update(doomed.id, patchBody(1, { note: 'x' })), refused(404, 'not_found'));
  assert.equal(h.annotations.update(recent.id, patchBody(1, { note: 'x' })).kind, 'conflict', 'a newer tombstone still answers record_deleted');
  assert.deepEqual(listed(h, book), [kept]);
  await h.close();
});

test('normalisedRange: a range as stored, in a fixed key order, or null', () => {
  const quote = { exact: 'abcde', prefix: 'p', suffix: 's' };
  const txt = { format: 'txt', schema_version: 1, content_version: 'v', range: { end: 5, start: 0 }, quote: { suffix: 's', exact: 'abcde', prefix: 'p' } };
  assert.equal(JSON.stringify(normalisedRange(txt)), JSON.stringify({ format: 'txt', schema_version: 1, content_version: 'v', range: { start: 0, end: 5 }, quote }));
  const epub = { quote, range: { start: 3, end: 8 }, progression: 0.5, href: 'a.xhtml', content_version: 'v', schema_version: 1, format: 'epub' };
  assert.equal(
    JSON.stringify(normalisedRange(epub)),
    JSON.stringify({ format: 'epub', schema_version: 1, content_version: 'v', href: 'a.xhtml', progression: 0.5, range: { start: 3, end: 8 }, quote }),
  );
  // A TXT quote is as long as its range; an EPUB quote need not be, since its text is the frame's.
  assert.equal(normalisedRange({ ...txt, range: { start: 0, end: 6 } }), null);
  assert.notEqual(normalisedRange({ ...epub, range: { start: 3, end: 20 } }), null);
  assert.equal(normalisedRange({ ...txt, format: 'pdf' }), null);
  assert.equal(normalisedRange(undefined), null);
});

test('capabilities: a ready TXT book lists what its reader supports in GET /api/books/:id; an EPUB or PDF book gets its own from open', async () => {
  const h = harness();
  const txt = await readyBook(h, 'txt');
  const epub = await readyBook(h, 'epub');
  const pdf = await readyBook(h, 'pdf');
  const detail = async (id: string) => (await json<ApiSuccess<BookDetail<BookProgress>>>(await bookRoute.GET(get(`${ORIGIN}/api/books/${id}`), idParams(id)))).data;
  assert.deepEqual((await detail(txt.id)).capabilities, ['text_settings', 'search', 'highlights']);
  assert.equal((await detail(epub.id)).capabilities, null);
  assert.equal((await detail(pdf.id)).capabilities, null);
  assert.deepEqual(h.library.getBook(txt.id)?.capabilities, ['text_settings', 'search', 'highlights']);

  // A book that is not ready has no reader yet.
  h.db.prepare("UPDATE books SET state = 'failed', error_code = 'processing_failed' WHERE id = ?").run(txt.id);
  assert.equal((await detail(txt.id)).capabilities, null);
  await h.close();
});

test('highlights: a create replayed when the book is full is still answered with its original highlight, not limit_reached', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txtAt(book, 1, 20), 'yellow', 'The last one that fits');
  const outcome = h.annotations.create(book.id, body);
  assert.equal(outcome.kind, 'created');
  const original = (outcome as { data: Annotation }).data;
  const insert = h.db.prepare(
    `INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in) VALUES (?, ?, 'highlight', '{}', 'yellow', '', ?, 1, 't', 't', 'tab-aaaaaaaa')`,
  );
  h.db.exec('BEGIN');
  for (let index = 1; index < ANNOTATIONS_PER_BOOK_MAX; index += 1) insert.run(`filler-${index}`, book.id, 1);
  h.db.exec('COMMIT');
  assert.equal(count(h.db, 'annotations'), ANNOTATIONS_PER_BOOK_MAX);

  assert.deepEqual(h.annotations.create(book.id, body), { kind: 'replayed', data: original }, 'a retry of the create that fitted');
  assert.deepEqual(h.annotations.create(book.id, createBody(txtAt(book, 2, 20))), refused(422, 'limit_reached'), 'a new create does not');
  assert.equal(count(h.db, 'annotations'), ANNOTATIONS_PER_BOOK_MAX);
  await h.close();
});

test('highlights: once its tombstone is purged, the create replayed from its operation record makes no second highlight and revives nothing (I17)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txtAt(book, 5, 30), 'green', 'Gone for good');
  const outcome = h.annotations.create(book.id, body);
  assert.equal(outcome.kind, 'created');
  const original = (outcome as { data: Annotation }).data;
  assert.equal(h.annotations.remove(original.id, deleteBody(1)).kind, 'saved');
  h.db.prepare('UPDATE annotations SET deleted_at = ? WHERE id = ?').run(new Date(Date.now() - TOMBSTONE_RETENTION_MS - 24 * 60 * 60 * 1000).toISOString(), original.id);

  assert.equal(purgeTombstones(h.db, Date.now()), 1);
  assert.equal(count(h.db, 'annotations'), 0);
  assert.deepEqual(h.annotations.create(book.id, body), { kind: 'replayed', data: original }, 'the original answer, from the operation record');
  assert.equal(count(h.db, 'annotations'), 0, 'no second record and no revival');
  assert.deepEqual(listed(h, book), []);
  assert.deepEqual(h.annotations.remove(original.id, deleteBody(2)), refused(404, 'not_found'));
  await h.close();
});

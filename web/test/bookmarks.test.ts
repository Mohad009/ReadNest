// The bookmark service and routes (DES-0003: Data ownership `bookmarks` and `sort_key`, invariants I14 to I17; Interfaces, the
// bookmark routes; Failure, retry, conflict) and the clean-up of old tombstones. The books are real imports, so the content hash,
// the reading order and the page count are the worker's.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, Bookmark, EpubLocatorV1, PdfLocatorV1, ReadingLocator, RecordDeleted, RecordTombstone, RevisionConflict, TxtLocatorV1 } from '../src/lib/contracts.ts';
import { BOOKMARKS_PER_BOOK_MAX } from '../src/lib/contracts.ts';
import { createBookmarkService, POSITION_SCALE } from '../src/lib/local/bookmarks.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { parseId } from '../src/lib/local/ids.ts';
import { MIGRATIONS, migrate, userVersion } from '../src/lib/local/migrations.ts';
import { OPERATIONS_RETAINED } from '../src/lib/local/operations.ts';
import { decodePositionCursor, encodePositionCursor, plainText, purgeTombstones, recordIdFor, TOMBSTONE_RETENTION_MS } from '../src/lib/local/records.ts';
import { preparedManifest } from '../src/lib/local/storage.ts';
import * as bookmarksRoute from '../app/api/books/[id]/bookmarks/route.ts';
import * as bookmarkRoute from '../app/api/bookmarks/[id]/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, sha256, type Harness } from './helpers/library.ts';
import { get, idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-bookmarks-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}): Harness => makeHarness(scratch, `b${(sequence += 1)}`, { install: true, ...options });

const corpusFile = (kind: 'epub' | 'pdf', name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', kind, name));
const TAB = 'tab-aaaaaaaa';
const OTHER_TAB = 'tab-bbbbbbbb';

type ReadyBook = { id: string; hash: string; hrefs: string[]; length: number };

async function readyBook(h: Harness, kind: 'txt' | 'epub' | 'pdf'): Promise<ReadyBook> {
  const name = { txt: 'the-quiet-tide.txt', epub: 'the-lantern-walk.epub', pdf: 'the-river-notebook.pdf' }[kind];
  const bytes = kind === 'txt' ? fixture(name) : corpusFile(kind, name);
  const accepted = await importBytes(h, name, bytes);
  await h.runner.idle();
  const row = bookRow(h.db, accepted.book_id);
  assert.equal(row?.state, 'ready');
  const manifest = JSON.parse(readFileSync(preparedManifest(h.root, accepted.book_id), 'utf8')) as { reading_order?: string[] };
  return { id: accepted.book_id, hash: sha256(bytes), hrefs: manifest.reading_order ?? [], length: row?.text_length ?? 0 };
}

const txt = (book: ReadyBook, offset: number, over: Record<string, unknown> = {}): TxtLocatorV1 =>
  ({ format: 'txt', schema_version: 1, content_version: book.hash, position: { text_offset: offset }, ...over }) as TxtLocatorV1;
const epub = (book: ReadyBook, index: number, progression: number, over: Record<string, unknown> = {}): EpubLocatorV1 =>
  ({ format: 'epub', schema_version: 1, content_version: book.hash, position: { href: book.hrefs[index], progression }, ...over }) as EpubLocatorV1;
const pdf = (book: ReadyBook, page: number, offsetY: number, over: Record<string, unknown> = {}): PdfLocatorV1 =>
  ({ format: 'pdf', schema_version: 1, content_version: book.hash, position: { page, offset_y: offsetY }, ...over }) as PdfLocatorV1;

let operation = 0;
const opId = (): string => `bookmark-op-${String((operation += 1)).padStart(6, '0')}`;
const createBody = (locator: unknown, label = 'A bookmark', over: Record<string, unknown> = {}) => ({ operation_id: opId(), tab_id: TAB, locator, label, ...over });
const patchBody = (revision: number, label: string, over: Record<string, unknown> = {}) => ({ operation_id: opId(), expected_revision: revision, tab_id: TAB, label, ...over });
const deleteBody = (revision: number, over: Record<string, unknown> = {}) => ({ operation_id: opId(), expected_revision: revision, tab_id: TAB, ...over });

/** Makes a bookmark through the service; the test fails when it is not created. */
function make(h: Harness, book: ReadyBook, locator: ReadingLocator, label = 'A bookmark', over: Record<string, unknown> = {}): Bookmark {
  const outcome = h.bookmarks.create(book.id, createBody(locator, label, over));
  assert.equal(outcome.kind, 'created', JSON.stringify(outcome));
  return (outcome as { kind: 'created'; data: Bookmark }).data;
}

const listed = (h: Harness, book: ReadyBook): Bookmark[] => {
  const outcome = h.bookmarks.list(book.id, 100);
  assert.equal(outcome.kind, 'listed');
  return outcome.kind === 'listed' ? outcome.data : [];
};

const request = (method: string, url: string, body?: unknown): Request =>
  new Request(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const bookmarksUrl = (id: string, query = ''): string => `${ORIGIN}/api/books/${id}/bookmarks${query}`;
const bookmarkUrl = (id: string): string => `${ORIGIN}/api/bookmarks/${id}`;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MISSING = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';

test('migration 6: bookmarks and annotations exist with their indexes, and both go with the book', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const indexes = (h.db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND tbl_name IN ('bookmarks', 'annotations') ORDER BY name").all() as { name: string; tbl_name: string }[]);
  assert.deepEqual(indexes.map((i) => i.tbl_name), ['annotations', 'bookmarks']);
  const columns = (table: string) => (h.db.prepare(`PRAGMA index_info(${table}_book_position)`).all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(columns('bookmarks'), ['book_id', 'deleted_at', 'sort_key']);
  assert.deepEqual(columns('annotations'), ['book_id', 'deleted_at', 'sort_key']);

  make(h, book, txt(book, 5));
  const dead = make(h, book, txt(book, 9));
  assert.equal(h.bookmarks.remove(dead.id, deleteBody(1)).kind, 'saved');
  // A highlight row, as DES-0003 sets the columns (the service for it is a later task of M-0003).
  h.db.prepare(`INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at)
                VALUES ('a1', ?, 'highlight', '{}', 'yellow', '', 0, 1, 't', 't', 'tab-aaaaaaaa', NULL), ('a2', ?, 'highlight', '{}', 'blue', 'n', 1, 2, 't', 't', 'tab-aaaaaaaa', 't')`).run(book.id, book.id);
  assert.equal(count(h.db, 'bookmarks'), 2);
  assert.equal(count(h.db, 'annotations'), 2);
  assert.throws(() => h.db.prepare("UPDATE annotations SET color = 'red' WHERE id = 'a1'").run(), /CHECK/);
  assert.throws(() => h.db.prepare("UPDATE annotations SET kind = 'underline' WHERE id = 'a1'").run(), /CHECK/);

  // The book's removal takes live records and tombstones of both kinds with it (D-029; the deletion UI is M-0004).
  h.db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  assert.equal(count(h.db, 'bookmarks'), 0);
  assert.equal(count(h.db, 'annotations'), 0);
  await h.close();
});

test('migration 6: a library at version 5 keeps its books and positions and gains empty bookmark and annotation tables', () => {
  const db = openDatabase(':memory:');
  migrate(db, MIGRATIONS.slice(0, 5));
  db.prepare("INSERT INTO profiles (id, created_at) VALUES ('p', '2026-01-01T00:00:00.000Z')").run();
  db.prepare(
    "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, text_length, added_at) VALUES ('b', 'p', 'txt', ?, 3, 'a.txt', 'A', 'ready', 3, '2026-01-01T00:00:00.000Z')",
  ).run('a'.repeat(64));
  db.prepare("INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES ('b', '{}', 2, '2026-01-01T00:00:00.000Z')").run();
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 6)), { from: 5, to: 6 });
  assert.equal(userVersion(db), 6);
  assert.equal(count(db, 'books'), 1);
  assert.equal(count(db, 'reading_state'), 1);
  assert.equal(count(db, 'bookmarks'), 0);
  assert.equal(count(db, 'annotations'), 0);
  db.close();
});

test('bookmarks: one is made in each format, returned with revision 1, and listed in reading order, not the order made', async () => {
  const h = harness();
  const text = await readyBook(h, 'txt');
  const book = await readyBook(h, 'epub');
  const doc = await readyBook(h, 'pdf');
  assert.ok(book.hrefs.length >= 3);

  const plan: [ReadyBook, ReadingLocator[], number[]][] = [
    [text, [txt(text, Math.floor(text.length * 0.8)), txt(text, 20), txt(text, Math.floor(text.length * 0.4)), txt(text, 21)], [1, 3, 2, 0]],
    [book, [epub(book, 2, 0.3), epub(book, 0, 0.5), epub(book, 1, 0.9), epub(book, 0, 0.1), epub(book, 2, 0)], [3, 1, 2, 4, 0]],
    [doc, [pdf(doc, 3, 0.1), pdf(doc, 1, 0.8), pdf(doc, 2, 0), pdf(doc, 1, 0.2), pdf(doc, 1, 1)], [3, 1, 4, 2, 0]],
  ];
  for (const [target, locators, order] of plan) {
    const made = locators.map((locator, index) => make(h, target, locator, `Mark ${index}`));
    for (const [index, bookmark] of made.entries()) {
      assert.deepEqual(bookmark.locator, locators[index]);
      assert.equal(bookmark.label, `Mark ${index}`);
      assert.equal(bookmark.revision, 1);
      assert.equal(bookmark.updated_in, TAB);
      assert.match(bookmark.created_at, ISO_TIME);
      assert.equal(bookmark.updated_at, bookmark.created_at);
      assert.ok(parseId(bookmark.id) === bookmark.id, 'the ID is a canonical UUID the routes can parse');
    }
    assert.equal(new Set(made.map((b) => b.id)).size, made.length, 'every create makes its own bookmark');
    assert.deepEqual(listed(h, target).map((b) => b.id), order.map((i) => made[i].id));
  }
  await h.close();
});

test('bookmarks: the sort key orders a TXT offset, then an EPUB resource and its progression, then a PDF page and its place on it', async () => {
  const h = harness();
  const text = await readyBook(h, 'txt');
  const book = await readyBook(h, 'epub');
  const doc = await readyBook(h, 'pdf');
  const keyOf = (id: string): number => (h.db.prepare('SELECT sort_key FROM bookmarks WHERE id = ?').get(id) as { sort_key: number }).sort_key;
  assert.equal(keyOf(make(h, text, txt(text, 123)).id), 123);
  const a = keyOf(make(h, book, epub(book, 0, 1)).id);
  const b = keyOf(make(h, book, epub(book, 1, 0)).id);
  const c = keyOf(make(h, book, epub(book, 1, 0.5)).id);
  assert.ok(a < b && b < c, `${a} < ${b} < ${c}: the end of one resource is before the start of the next`);
  assert.equal(b, POSITION_SCALE);
  const d = keyOf(make(h, doc, pdf(doc, 1, 1)).id);
  const e = keyOf(make(h, doc, pdf(doc, 2, 0)).id);
  assert.ok(d < e, `${d} < ${e}`);
  assert.ok(Number.isSafeInteger(keyOf(make(h, doc, pdf(doc, 2, 1)).id)));
  await h.close();
});

test('bookmarks: a bookmark may carry the quote or progression a reading locator has, and keeps it', async () => {
  const h = harness();
  const text = await readyBook(h, 'txt');
  const book = await readyBook(h, 'epub');
  const withQuote = make(h, text, txt(text, 30, { quote: 'Every morning the tide' }));
  assert.deepEqual(withQuote.locator, txt(text, 30, { quote: 'Every morning the tide' }));
  const epubMark = make(h, book, epub(book, 1, 0.5, { total_progression: 0.4, quote: 'a stone' }));
  assert.deepEqual(epubMark.locator, epub(book, 1, 0.5, { total_progression: 0.4, quote: 'a stone' }));
  await h.close();
});

test('bookmarks: a change is committed before it is acknowledged, so a new connection to the file lists it (I15)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const first = make(h, book, txt(book, 40), 'First');
  const second = make(h, book, txt(book, 80), 'Second');
  const renamed = h.bookmarks.update(first.id, patchBody(1, 'Renamed'));
  assert.equal(renamed.kind, 'saved');
  assert.equal(h.bookmarks.remove(second.id, deleteBody(1)).kind, 'saved');

  const other = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const reopened = createBookmarkService({ db: other, profileId: PROFILE, prepared: h.prepared });
    const outcome = reopened.list(book.id, 100);
    assert.equal(outcome.kind, 'listed');
    assert.deepEqual(outcome.kind === 'listed' && outcome.data, [{ ...first, label: 'Renamed', revision: 2, updated_at: (renamed as { data: Bookmark }).data.updated_at }]);
  } finally {
    other.close();
  }
  await h.close();
});

test('bookmarks: a rename and a delete each take the next revision, and the list shows only live bookmarks with their new labels', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const keep = make(h, book, txt(book, 10), 'Keep');
  const doomed = make(h, book, txt(book, 50), 'Doomed');

  const renamed = h.bookmarks.update(keep.id, patchBody(1, 'Kept and renamed', { tab_id: OTHER_TAB }));
  assert.equal(renamed.kind, 'saved');
  if (renamed.kind !== 'saved') return;
  assert.equal(renamed.data.revision, 2);
  assert.equal(renamed.data.label, 'Kept and renamed');
  assert.equal(renamed.data.updated_in, OTHER_TAB, 'updated_in is the tab of the last change');
  assert.deepEqual(renamed.data.locator, keep.locator);
  assert.equal(renamed.data.created_at, keep.created_at);

  const removed = h.bookmarks.remove(doomed.id, deleteBody(1));
  assert.equal(removed.kind, 'saved');
  if (removed.kind !== 'saved') return;
  assert.deepEqual(Object.keys(removed.data).sort(), ['deleted_at', 'id', 'revision']);
  assert.equal(removed.data.id, doomed.id);
  assert.equal(removed.data.revision, 2);
  assert.match(removed.data.deleted_at, ISO_TIME);

  assert.deepEqual(listed(h, book), [renamed.data]);
  // The deleted bookmark stays as a tombstone with its last revision (DES-0003).
  assert.deepEqual({ ...h.db.prepare('SELECT revision, deleted_at FROM bookmarks WHERE id = ?').get(doomed.id) }, { revision: 2, deleted_at: removed.data.deleted_at });
  await h.close();
});

test('bookmarks: replaying a create returns the same bookmark, with 200 where the first was 201, and makes no second one', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub');
  const body = createBody(epub(book, 1, 0.25), 'Chapter 2');
  const first = await bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), body), idParams(book.id));
  assert.equal(first.status, 201);
  const created = (await json<ApiSuccess<Bookmark>>(first)).data;
  const replay = await bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), body), idParams(book.id));
  assert.equal(replay.status, 200);
  assert.deepEqual((await json<ApiSuccess<Bookmark>>(replay)).data, created);
  assert.equal(count(h.db, 'bookmarks'), 1);

  // The replay is the original answer even after the bookmark has changed, and after the bookmark was deleted (I17).
  assert.equal(h.bookmarks.update(created.id, patchBody(1, 'Renamed')).kind, 'saved');
  assert.deepEqual(h.bookmarks.create(book.id, body), { kind: 'replayed', data: created });
  assert.equal(h.bookmarks.remove(created.id, deleteBody(2)).kind, 'saved');
  assert.deepEqual(h.bookmarks.create(book.id, body), { kind: 'replayed', data: created });
  assert.equal(count(h.db, 'bookmarks'), 1, 'a replay never makes a second record or revives the deleted one');
  assert.deepEqual(listed(h, book), []);
  await h.close();
});

test('bookmarks: an operation_id used for another request is operation_id_reused, for a create, a rename and a delete', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const other = await readyBook(h, 'pdf');
  const mark = make(h, book, txt(book, 3), 'One');
  const used = { operation_id: 'shared-operation-id' };

  const created = h.bookmarks.create(book.id, createBody(txt(book, 4), 'Two', used));
  assert.equal(created.kind, 'created');
  const refusal = { kind: 'refused', status: 409, code: 'operation_id_reused' };
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 5), 'Two', used)), refusal, 'another locator');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 4), 'Three', used)), refusal, 'another label');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 4), 'Two', { ...used, tab_id: OTHER_TAB })), refusal, 'another tab');
  assert.deepEqual(h.bookmarks.create(other.id, createBody(pdf(other, 1, 0), 'Two', used)), refusal, 'another book');
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(1, 'Renamed', used)), refusal, 'a rename under a create’s ID');
  assert.deepEqual(h.bookmarks.remove(mark.id, deleteBody(1, used)), refusal, 'a delete under a create’s ID');

  const renamed = h.bookmarks.update(mark.id, patchBody(1, 'Renamed'));
  assert.equal(renamed.kind, 'saved');
  const renameId = { operation_id: 'rename-operation-id' };
  assert.equal(h.bookmarks.update(mark.id, patchBody(2, 'Again', renameId)).kind, 'saved');
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(3, 'Again', renameId)), refusal, 'the same ID on another revision');
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(2, 'Other', renameId)), refusal, 'the same ID with another label');
  assert.equal(count(h.db, 'bookmarks'), 2);
  await h.close();
});

test('bookmarks: when the operation record was trimmed away, a replayed create is refused, never a second record or a revival', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txt(book, 10), 'Trimmed');
  const made = h.bookmarks.create(book.id, body);
  assert.equal(made.kind, 'created');
  const insert = h.db.prepare("INSERT INTO operations (operation_id, scope, request_hash, response, created_at) VALUES (?, 'x', ?, '{}', 't')");
  h.db.exec('BEGIN');
  for (let index = 0; index < OPERATIONS_RETAINED; index += 1) insert.run(`filler-operation-${index}`, 'a'.repeat(64));
  h.db.exec('COMMIT');
  h.db.prepare('DELETE FROM operations WHERE rowid <= (SELECT rowid FROM operations ORDER BY rowid DESC LIMIT 1 OFFSET ?)').run(OPERATIONS_RETAINED);
  assert.equal(h.db.prepare('SELECT 1 FROM operations WHERE operation_id = ?').get(body.operation_id), undefined);

  assert.deepEqual(h.bookmarks.create(book.id, body), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  assert.equal(count(h.db, 'bookmarks'), 1);
  await h.close();
});

test('bookmarks: a locator that is not a position in this book is 422 invalid_locator and nothing is saved (I14)', async () => {
  const h = harness();
  const text = await readyBook(h, 'txt');
  const book = await readyBook(h, 'epub');
  const doc = await readyBook(h, 'pdf');
  const other = 'f'.repeat(64);
  const cases: [ReadyBook, unknown, string][] = [
    [text, epub(book, 0, 0.1, { content_version: text.hash }), 'an EPUB locator on a TXT book'],
    [text, txt(text, 1, { content_version: other }), 'another content_version'],
    [text, txt(text, text.length + 1), 'an offset past the end'],
    [text, txt(text, -1), 'a negative offset'],
    [text, txt(text, 2.5), 'a fractional offset'],
    [text, txt(text, 1, { schema_version: 2 }), 'another schema version'],
    [text, txt(text, 1, { extra: true }), 'a key a locator does not have'],
    [text, txt(text, 1, { quote: 'q'.repeat(201) }), 'a quote over 200 characters'],
    [text, { ...txt(text, 1), position: { text_offset: 1, extra: 1 } }, 'a position with a key it does not have'],
    [text, null, 'null'],
    [text, 'text', 'a string'],
    [book, pdf(doc, 1, 0, { content_version: book.hash }), 'a PDF locator on an EPUB'],
    [book, epub(book, 0, 0.1, { content_version: other }), 'another content_version on an EPUB'],
    [book, { ...epub(book, 0, 0.1), position: { href: 'OEBPS/not-in-the-book.xhtml', progression: 0.1 } }, 'an href outside the reading order'],
    [book, { ...epub(book, 0, 0.1), position: { href: '../package.opf', progression: 0.1 } }, 'an href that escapes the publication'],
    [book, epub(book, 0, 1.5), 'a progression above 1'],
    [book, epub(book, 0, -0.1), 'a negative progression'],
    [book, epub(book, 0, Number.NaN), 'a progression that is not a number'],
    [doc, txt(text, 1, { content_version: doc.hash }), 'a TXT locator on a PDF'],
    [doc, pdf(doc, 1, 0, { content_version: other }), 'another content_version on a PDF'],
    [doc, pdf(doc, 0, 0), 'page 0'],
    [doc, pdf(doc, 1.5, 0), 'a fractional page'],
    [doc, pdf(doc, 999, 0), 'a page past the end'],
    [doc, pdf(doc, 1, 1.5), 'an offset past the bottom of the page'],
  ];
  for (const [target, locator, what] of cases) {
    assert.deepEqual(h.bookmarks.create(target.id, createBody(locator)), { kind: 'refused', status: 422, code: 'invalid_locator' }, what);
  }
  assert.equal(count(h.db, 'bookmarks'), 0);
  assert.equal(count(h.db, 'operations'), 0, 'a refusal is not remembered');
  await h.close();
});

test('bookmarks: when the prepared files are not the book that was imported, the locator is not checked against them: 409 content_mismatch', async () => {
  const h = harness();
  const book = await readyBook(h, 'epub');
  unlinkSync(preparedManifest(h.root, book.id));
  assert.deepEqual(h.bookmarks.create(book.id, createBody(epub(book, 0, 0.1))), { kind: 'refused', status: 409, code: 'content_mismatch' });
  assert.equal(count(h.db, 'bookmarks'), 0);
  await h.close();
});

test('bookmarks: a label is plain text in NFC of at most 200 characters, with no C0 controls but tab and line feed', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const refused = { kind: 'refused', status: 400, code: 'invalid_request' };
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'L'.repeat(201))), refused);
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'a\u0000b')), refused, 'NUL');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'a\u001bb')), refused, 'ESC');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'a\rb')), refused, 'CR');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'a\ud800b')), refused, 'a lone surrogate');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'x', { label: 7 })), refused, 'a number');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 1), 'x', { label: undefined })), refused, 'no label');
  assert.equal(count(h.db, 'bookmarks'), 0);

  const kept = make(h, book, txt(book, 1), 'L'.repeat(200));
  assert.equal(kept.label.length, 200);
  const tabbed = make(h, book, txt(book, 2), 'Tab\there\nand a new line');
  assert.equal(tabbed.label, 'Tab\there\nand a new line');
  // NFC: the server normalises, and the length is that of the normalised text.
  const composed = make(h, book, txt(book, 3), 'Café');
  assert.equal(composed.label, 'Café');
  assert.equal(make(h, book, txt(book, 4), `${'é'.repeat(150)}`).label, 'é'.repeat(150), '300 characters before NFC, 150 after');
  // Markup is only text: it comes back as sent.
  assert.equal(make(h, book, txt(book, 5), '<b>x</b> & <script>alert(1)</script>').label, '<b>x</b> & <script>alert(1)</script>');

  assert.deepEqual(h.bookmarks.update(kept.id, patchBody(1, 'R'.repeat(201))), refused);
  assert.deepEqual(h.bookmarks.update(kept.id, patchBody(1, 'a\u0001b')), refused);
  assert.equal(listed(h, book).find((b) => b.id === kept.id)?.revision, 1, 'a refused rename changes nothing');
  await h.close();
});

test('bookmarks: a malformed request is invalid_request (400) and saves nothing', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txt(book, 1), 'One');
  const good = createBody(txt(book, 2));
  const creates: [string, unknown][] = [
    ['not an object', 'text'],
    ['an array', []],
    ['null', null],
    ['no operation_id', { ...good, operation_id: undefined }],
    ['a short operation_id', { ...good, operation_id: 'short' }],
    ['an operation_id with a space', { ...good, operation_id: 'has a space in it' }],
    ['no tab_id', { ...good, tab_id: undefined }],
    ['a short tab_id', { ...good, tab_id: 'tab' }],
    ['a long tab_id', { ...good, tab_id: 't'.repeat(65) }],
    ['a tab_id with a slash', { ...good, tab_id: 'tab/aaaaaaaa' }],
    ['no locator', { ...good, locator: undefined }],
    ['an extra key', { ...good, extra: 1 }],
    ['an expected_revision a create does not take', { ...good, expected_revision: 0 }],
  ];
  for (const [what, request] of creates) assert.deepEqual(h.bookmarks.create(book.id, request), { kind: 'refused', status: 400, code: 'invalid_request' }, what);

  const patches: [string, unknown][] = [
    ['not an object', 5],
    ['no operation_id', patchBody(1, 'x', { operation_id: undefined })],
    ['no expected_revision', patchBody(1, 'x', { expected_revision: undefined })],
    ['a negative expected_revision', patchBody(-1, 'x')],
    ['a fractional expected_revision', patchBody(1.5, 'x')],
    ['a string expected_revision', patchBody(1, 'x', { expected_revision: '1' })],
    ['no tab_id', patchBody(1, 'x', { tab_id: undefined })],
    ['no label', patchBody(1, 'x', { label: undefined })],
    ['an extra key', patchBody(1, 'x', { locator: txt(book, 9) })],
  ];
  for (const [what, request] of patches) assert.deepEqual(h.bookmarks.update(mark.id, request), { kind: 'refused', status: 400, code: 'invalid_request' }, what);

  const deletes: [string, unknown][] = [
    ['not an object', null],
    ['no tab_id', deleteBody(1, { tab_id: undefined })],
    ['no expected_revision', deleteBody(1, { expected_revision: undefined })],
    ['an extra key', deleteBody(1, { label: 'x' })],
  ];
  for (const [what, request] of deletes) assert.deepEqual(h.bookmarks.remove(mark.id, request), { kind: 'refused', status: 400, code: 'invalid_request' }, what);

  assert.equal(count(h.db, 'bookmarks'), 1);
  assert.deepEqual(listed(h, book), [mark]);
  assert.equal(count(h.db, 'operations'), 1, 'only the one good create was remembered');
  await h.close();
});

test('bookmarks: a book that does not exist or is not ready has no bookmarks to list or make, and a bookmark of one cannot be changed', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txt(book, 1));
  const notFound = { kind: 'refused', status: 404, code: 'not_found' };
  assert.deepEqual(h.bookmarks.list(MISSING, 10), notFound);
  assert.deepEqual(h.bookmarks.create(MISSING, createBody(txt(book, 1))), notFound);
  assert.deepEqual(h.bookmarks.update(MISSING, patchBody(1, 'x')), notFound);
  assert.deepEqual(h.bookmarks.remove(MISSING, deleteBody(1)), notFound);
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(book.id);
  assert.deepEqual(h.bookmarks.list(book.id, 10), notFound);
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 2))), notFound);
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(1, 'x')), notFound);
  assert.deepEqual(h.bookmarks.remove(mark.id, deleteBody(1)), notFound);
  assert.equal(count(h.db, 'bookmarks'), 1);
  await h.close();
});

test('bookmarks: a book holds at most 5,000 live ones; a deleted one does not count, and the one past the cap is 422 limit_reached', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const first = make(h, book, txt(book, 1));
  const insert = h.db.prepare(
    "INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in) VALUES (?, ?, ?, 'x', ?, 1, 't', 't', 'tab-aaaaaaaa')",
  );
  h.db.exec('BEGIN');
  for (let index = 1; index < BOOKMARKS_PER_BOOK_MAX; index += 1) insert.run(`filler-${index}`, book.id, JSON.stringify(txt(book, 1)), 1);
  h.db.exec('COMMIT');
  assert.equal(count(h.db, 'bookmarks'), BOOKMARKS_PER_BOOK_MAX);

  const refused = { kind: 'refused', status: 422, code: 'limit_reached' };
  const body = createBody(txt(book, 2));
  assert.deepEqual(h.bookmarks.create(book.id, body), refused);
  assert.equal(count(h.db, 'bookmarks'), BOOKMARKS_PER_BOOK_MAX);
  assert.equal(h.bookmarks.remove(first.id, deleteBody(1)).kind, 'saved');
  assert.equal(h.bookmarks.create(book.id, body).kind, 'created', 'a deleted bookmark frees its place');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 3))), refused);
  const response = await bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), createBody(txt(book, 3))), idParams(book.id));
  assert.equal(response.status, 422);
  assert.equal((await json<ApiError>(response)).error.code, 'limit_reached');
  await h.close();
});

test('bookmarks: a rename or a delete on a stale revision is 409 revision_conflict with the current bookmark, and changes nothing (I16)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txt(book, 7), 'Original');
  const renamed = h.bookmarks.update(mark.id, patchBody(1, 'Changed in tab A'));
  assert.equal(renamed.kind, 'saved');
  const current = (renamed as { data: Bookmark }).data;

  const rename = h.bookmarks.update(mark.id, patchBody(1, 'Changed in tab B', { tab_id: OTHER_TAB }));
  assert.deepEqual(rename, { kind: 'conflict', code: 'revision_conflict', current });
  assert.deepEqual(h.bookmarks.remove(mark.id, deleteBody(1, { tab_id: OTHER_TAB })), { kind: 'conflict', code: 'revision_conflict', current });
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(3, 'A revision from the future')), { kind: 'conflict', code: 'revision_conflict', current });
  assert.deepEqual(h.bookmarks.update(mark.id, patchBody(0, 'Revision zero')), { kind: 'conflict', code: 'revision_conflict', current });
  assert.deepEqual(listed(h, book), [current]);
  assert.equal(count(h.db, 'operations'), 2, 'a conflict is not remembered: the create and the one good rename');

  // The route answers 409 with the error envelope and the current record in data.current.
  const response = await bookmarkRoute.PATCH(request('PATCH', bookmarkUrl(mark.id), patchBody(1, 'Changed in tab B', { tab_id: OTHER_TAB })), idParams(mark.id));
  assert.equal(response.status, 409);
  const body = await json<RevisionConflict<Bookmark>>(response);
  assert.equal(body.error.code, 'revision_conflict');
  assert.deepEqual(body.data.current, current);
  assert.ok(body.request_id);
  const deleted = await bookmarkRoute.DELETE(request('DELETE', bookmarkUrl(mark.id), deleteBody(1)), idParams(mark.id));
  assert.equal(deleted.status, 409);
  assert.deepEqual((await json<RevisionConflict<Bookmark>>(deleted)).data.current, current);

  // The adopting tab sends again on the current revision, with a new operation ID.
  assert.equal(h.bookmarks.update(mark.id, patchBody(2, 'Changed in tab B', { tab_id: OTHER_TAB })).kind, 'saved');
  await h.close();
});

test('bookmarks: an update or a delete of a deleted bookmark is 409 record_deleted with its tombstone, and never revives it (I17)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txt(book, 7), 'Doomed');
  const removed = h.bookmarks.remove(mark.id, deleteBody(1));
  assert.equal(removed.kind, 'saved');
  const tombstone = (removed as { data: RecordTombstone }).data;

  for (const revision of [1, 2, 3]) {
    assert.deepEqual(h.bookmarks.update(mark.id, patchBody(revision, 'Back again')), { kind: 'conflict', code: 'record_deleted', current: tombstone }, `rename on revision ${revision}`);
    assert.deepEqual(h.bookmarks.remove(mark.id, deleteBody(revision)), { kind: 'conflict', code: 'record_deleted', current: tombstone }, `delete on revision ${revision}`);
  }
  assert.deepEqual(listed(h, book), []);
  assert.deepEqual({ ...h.db.prepare('SELECT revision, deleted_at, label FROM bookmarks WHERE id = ?').get(mark.id) }, { revision: 2, deleted_at: tombstone.deleted_at, label: 'Doomed' });

  const response = await bookmarkRoute.PATCH(request('PATCH', bookmarkUrl(mark.id), patchBody(1, 'Back again')), idParams(mark.id));
  assert.equal(response.status, 409);
  const body = await json<RecordDeleted>(response);
  assert.equal(body.error.code, 'record_deleted');
  assert.deepEqual(body.data.current, tombstone);
  assert.ok(body.error.message.length > 0);
  const again = await bookmarkRoute.DELETE(request('DELETE', bookmarkUrl(mark.id), deleteBody(1)), idParams(mark.id));
  assert.equal(again.status, 409);
  assert.equal((await json<RecordDeleted>(again)).error.code, 'record_deleted');
  await h.close();
});

test('bookmarks: a replayed rename or delete returns its original answer, even when the bookmark has moved on', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const mark = make(h, book, txt(book, 7), 'Original');
  const rename = patchBody(1, 'Renamed once');
  const first = h.bookmarks.update(mark.id, rename);
  assert.equal(first.kind, 'saved');
  const original = (first as { data: Bookmark }).data;
  assert.deepEqual(h.bookmarks.update(mark.id, rename), { kind: 'replayed', data: original });
  assert.equal(h.bookmarks.update(mark.id, patchBody(2, 'Renamed twice')).kind, 'saved');
  assert.deepEqual(h.bookmarks.update(mark.id, rename), { kind: 'replayed', data: original }, 'the original answer, not the current record');
  assert.equal(listed(h, book)[0]?.revision, 3, 'a replay changed nothing');

  const remove = deleteBody(3);
  const removed = h.bookmarks.remove(mark.id, remove);
  assert.equal(removed.kind, 'saved');
  assert.deepEqual(h.bookmarks.remove(mark.id, remove), { kind: 'replayed', data: (removed as { data: RecordTombstone }).data });
  assert.deepEqual(h.bookmarks.update(mark.id, rename), { kind: 'replayed', data: original }, 'a replayed rename of a deleted bookmark is still its answer');
  assert.deepEqual({ ...h.db.prepare('SELECT revision FROM bookmarks WHERE id = ?').get(mark.id) }, { revision: 4 });
  await h.close();
});

test('bookmarks: two creates with different operation IDs make two bookmarks, even at the same place with the same label', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const a = make(h, book, txt(book, 9), 'Same');
  const b = make(h, book, txt(book, 9), 'Same');
  assert.notEqual(a.id, b.id);
  assert.equal(listed(h, book).length, 2);
  await h.close();
});

test('bookmarks: a list pages in reading order with its cursor, every bookmark once, ties kept in a stable order', async () => {
  const h = harness();
  const book = await readyBook(h, 'pdf');
  const places: [number, number][] = [[3, 0.5], [1, 0.5], [2, 0.5], [1, 0.1], [3, 0.2], [2, 0.5], [2, 0.5]];
  const made = places.map(([page, offsetY]) => make(h, book, pdf(book, page, offsetY)));
  const everything = listed(h, book);
  assert.equal(everything.length, made.length);

  const walked: Bookmark[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const url: string = bookmarksUrl(book.id, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    const response = await bookmarksRoute.GET(get(url), idParams(book.id));
    assert.equal(response.status, 200);
    const body = await json<ApiSuccess<Bookmark[], { next_cursor: string | null }>>(response);
    assert.ok(body.data.length <= 2);
    walked.push(...body.data);
    cursor = body.meta.next_cursor;
    pages += 1;
  } while (cursor !== null && pages < 20);
  assert.equal(pages, 4);
  assert.deepEqual(walked, everything);
  assert.deepEqual(walked.map((b) => (b.locator as PdfLocatorV1).position.page), [1, 1, 2, 2, 2, 3, 3]);
  await h.close();
});

test('bookmarks: the list route answers the envelope, defaults to 100, and refuses a bad limit, cursor or book', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  make(h, book, txt(book, 4), 'One');
  const ok = await bookmarksRoute.GET(get(bookmarksUrl(book.id)), idParams(book.id));
  assert.equal(ok.status, 200);
  const body = await json<ApiSuccess<Bookmark[], { next_cursor: string | null }>>(ok);
  assert.equal(body.data.length, 1);
  assert.equal(body.meta.next_cursor, null);
  assert.ok(body.meta.request_id);
  assert.equal((await bookmarksRoute.GET(get(bookmarksUrl(book.id, '?limit=1000')), idParams(book.id))).status, 200, 'a limit over 100 is 100');

  for (const query of ['?limit=0', '?limit=-1', '?limit=abc', '?cursor=not-a-cursor', `?cursor=${encodePositionCursor({ sortKey: 1, createdAt: 'yesterday', id: MISSING })}`]) {
    const response = await bookmarksRoute.GET(get(bookmarksUrl(book.id, query)), idParams(book.id));
    assert.equal(response.status, 400, query);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_request');
  }
  assert.equal((await bookmarksRoute.GET(get(bookmarksUrl(MISSING)), idParams(MISSING))).status, 404);
  assert.equal((await bookmarksRoute.GET(get(bookmarksUrl('x')), idParams('x'))).status, 400);
  await h.close();
});

test('bookmark routes: the status of each answer, the 201 and the safe messages', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const created = await bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), createBody(txt(book, 12), 'Route')), idParams(book.id));
  assert.equal(created.status, 201);
  assert.match(created.headers.get('content-type') ?? '', /^application\/json/);
  const mark = (await json<ApiSuccess<Bookmark>>(created)).data;
  assert.equal(mark.label, 'Route');

  const renamed = await bookmarkRoute.PATCH(request('PATCH', bookmarkUrl(mark.id), patchBody(1, 'Renamed')), idParams(mark.id));
  assert.equal(renamed.status, 200);
  assert.equal((await json<ApiSuccess<Bookmark>>(renamed)).data.revision, 2);
  const removed = await bookmarkRoute.DELETE(request('DELETE', bookmarkUrl(mark.id), deleteBody(2)), idParams(mark.id));
  assert.equal(removed.status, 200);
  const tombstone = (await json<ApiSuccess<RecordTombstone>>(removed)).data;
  assert.deepEqual({ id: tombstone.id, revision: tombstone.revision }, { id: mark.id, revision: 3 });

  const refusals: [Promise<Response>, number, string][] = [
    [bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), createBody(txt(book, 12), 'x'.repeat(201))), idParams(book.id)), 400, 'invalid_request'],
    [bookmarksRoute.POST(request('POST', bookmarksUrl(book.id), createBody(txt(book, book.length + 5))), idParams(book.id)), 422, 'invalid_locator'],
    [bookmarksRoute.POST(request('POST', bookmarksUrl(MISSING), createBody(txt(book, 1))), idParams(MISSING)), 404, 'not_found'],
    [bookmarkRoute.PATCH(request('PATCH', bookmarkUrl(MISSING), patchBody(1, 'x')), idParams(MISSING)), 404, 'not_found'],
    [bookmarkRoute.DELETE(request('DELETE', bookmarkUrl(MISSING), deleteBody(1)), idParams(MISSING)), 404, 'not_found'],
    [bookmarksRoute.POST(new Request(bookmarksUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' }), idParams(book.id)), 400, 'invalid_request'],
    [bookmarksRoute.POST(new Request(bookmarksUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' }), idParams(book.id)), 400, 'invalid_request'],
    [bookmarksRoute.POST(new Request(bookmarksUrl(book.id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(20_000) }) }), idParams(book.id)), 413, 'invalid_request'],
    [bookmarkRoute.PATCH(request('PATCH', bookmarkUrl('not-an-id'), patchBody(1, 'x')), idParams('not-an-id')), 400, 'invalid_request'],
    [bookmarkRoute.DELETE(request('DELETE', bookmarkUrl('../../etc'), deleteBody(1)), idParams('../../etc')), 400, 'invalid_request'],
  ];
  for (const [pending, status, code] of refusals) {
    const response = await pending;
    assert.equal(response.status, status, code);
    const body = await json<ApiError>(response);
    assert.equal(body.error.code, code);
    assert.ok(body.error.message.length > 0 && body.error.message.length < 200);
  }
  assert.equal(count(h.db, 'bookmarks'), 1, 'none of the refusals saved anything');
  await h.close();
});

test('bookmark routes: only the offered methods answer, and the others say so in JSON', async () => {
  const h = harness();
  for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
    const response = bookmarksRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET, POST');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  }
  for (const method of ['GET', 'POST', 'PUT'] as const) {
    const response = bookmarkRoute[method]();
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'PATCH, DELETE');
  }
  await h.close();
});

test('bookmark routes without the runtime: a JSON 503, never a crash', async () => {
  const response = await bookmarksRoute.GET(get(bookmarksUrl(MISSING)), idParams(MISSING));
  assert.equal(response.status, 503);
  assert.equal((await json<ApiError>(response)).error.code, 'processing_failed');
  assert.equal((await bookmarkRoute.PATCH(request('PATCH', bookmarkUrl(MISSING), patchBody(1, 'x')), idParams(MISSING))).status, 503);
});

test('records: plain text is NFC, within its limit, and free of C0 controls but tab and line feed', () => {
  assert.equal(plainText('abc', 3), 'abc');
  assert.equal(plainText('', 3), '');
  assert.equal(plainText('abcd', 3), null);
  assert.equal(plainText('é', 1), 'é');
  assert.equal(plainText('\t\n', 5), '\t\n');
  for (const bad of ['\u0000', '\u0008', '\u000b', '\u000c', '\u000d', '\u001f', '\ud800']) assert.equal(plainText(`a${bad}`, 5), null, JSON.stringify(bad));
  assert.equal(plainText('\u007f', 5), '\u007f', 'DEL is not a C0 control');
  for (const notText of [undefined, null, 7, {}, ['a']]) assert.equal(plainText(notText, 5), null);
});

test('records: a record ID derived from an operation ID is a canonical UUID, stable, and different for each kind and operation', () => {
  const id = recordIdFor('bookmark', 'operation-0001');
  assert.equal(parseId(id), id);
  assert.equal(recordIdFor('bookmark', 'operation-0001'), id);
  assert.notEqual(recordIdFor('annotation', 'operation-0001'), id);
  assert.notEqual(recordIdFor('bookmark', 'operation-0002'), id);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('records: a page cursor round-trips and anything else is refused', () => {
  const cursor = { sortKey: 4_294_967_296, createdAt: '2026-01-02T03:04:05.678Z', id: MISSING };
  assert.deepEqual(decodePositionCursor(encodePositionCursor(cursor)), cursor);
  for (const bad of ['', 'a'.repeat(300), '!!', Buffer.from('1|2|3').toString('base64url'), Buffer.from(`-1|${cursor.createdAt}|${MISSING}`).toString('base64url'), Buffer.from(`1|${cursor.createdAt}|${MISSING}|x`).toString('base64url')]) {
    assert.equal(decodePositionCursor(bad), null, bad.slice(0, 20));
  }
});

test('tombstones: those deleted more than 30 days ago are removed, live records and newer tombstones stay', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse('2026-06-30T12:00:00.000Z');
  const insert = h.db.prepare(
    "INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, '{}', 'x', 0, 2, 't', 't', 'tab-aaaaaaaa', ?)",
  );
  const insertNote = h.db.prepare(
    "INSERT INTO annotations (id, book_id, kind, \"range\", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, 'highlight', '{}', 'green', '', 0, 2, 't', 't', 'tab-aaaaaaaa', ?)",
  );
  const at = (ms: number): string => new Date(ms).toISOString();
  insert.run('old-1', book.id, at(now - TOMBSTONE_RETENTION_MS - 1));
  insert.run('old-2', book.id, at(now - 90 * day));
  insert.run('edge', book.id, at(now - TOMBSTONE_RETENTION_MS));
  insert.run('recent', book.id, at(now - 29 * day));
  insert.run('live', book.id, null);
  insertNote.run('note-old', book.id, at(now - 31 * day));
  insertNote.run('note-recent', book.id, at(now - day));
  insertNote.run('note-live', book.id, null);

  assert.equal(purgeTombstones(h.db, now), 3);
  const ids = (table: string): string[] => (h.db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((row) => row.id);
  assert.deepEqual(ids('bookmarks'), ['edge', 'live', 'recent']);
  assert.deepEqual(ids('annotations'), ['note-live', 'note-recent']);
  assert.equal(purgeTombstones(h.db, now), 0, 'nothing more to remove');

  // After a stale tab's edit of a purged tombstone the record is simply gone (404), not revived.
  assert.deepEqual(h.bookmarks.update('00000000-0000-4000-8000-000000000001', patchBody(2, 'x')), { kind: 'refused', status: 404, code: 'not_found' });
  await h.close();
});

test('bookmarks: a create replayed when the book is full is still answered with its original bookmark, not limit_reached', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txt(book, 1), 'The last one that fits');
  const outcome = h.bookmarks.create(book.id, body);
  assert.equal(outcome.kind, 'created');
  const original = (outcome as { data: Bookmark }).data;
  const insert = h.db.prepare(
    "INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in) VALUES (?, ?, ?, 'x', ?, 1, 't', 't', 'tab-aaaaaaaa')",
  );
  h.db.exec('BEGIN');
  for (let index = 1; index < BOOKMARKS_PER_BOOK_MAX; index += 1) insert.run(`filler-${index}`, book.id, JSON.stringify(txt(book, 1)), 1);
  h.db.exec('COMMIT');
  assert.equal(count(h.db, 'bookmarks'), BOOKMARKS_PER_BOOK_MAX);

  assert.deepEqual(h.bookmarks.create(book.id, body), { kind: 'replayed', data: original }, 'a retry of the create that fitted');
  assert.deepEqual(h.bookmarks.create(book.id, createBody(txt(book, 2))), { kind: 'refused', status: 422, code: 'limit_reached' }, 'a new create does not');
  assert.equal(count(h.db, 'bookmarks'), BOOKMARKS_PER_BOOK_MAX);
  await h.close();
});

test('bookmarks: once its tombstone is purged, the create replayed from its operation record makes no second bookmark and revives nothing (I17)', async () => {
  const h = harness();
  const book = await readyBook(h, 'txt');
  const body = createBody(txt(book, 10), 'Gone for good');
  const outcome = h.bookmarks.create(book.id, body);
  assert.equal(outcome.kind, 'created');
  const original = (outcome as { data: Bookmark }).data;
  const removeBody = deleteBody(1);
  assert.equal(h.bookmarks.remove(original.id, removeBody).kind, 'saved');
  h.db.prepare('UPDATE bookmarks SET deleted_at = ? WHERE id = ?').run(new Date(Date.now() - TOMBSTONE_RETENTION_MS - 24 * 60 * 60 * 1000).toISOString(), original.id);

  assert.equal(purgeTombstones(h.db, Date.now()), 1);
  assert.equal(count(h.db, 'bookmarks'), 0);
  assert.deepEqual(h.bookmarks.create(book.id, body), { kind: 'replayed', data: original }, 'the original answer, from the operation record');
  assert.equal(count(h.db, 'bookmarks'), 0, 'no second record and no revival');
  assert.deepEqual(listed(h, book), []);
  assert.deepEqual(h.bookmarks.remove(original.id, deleteBody(2)), { kind: 'refused', status: 404, code: 'not_found' });
  await h.close();
});

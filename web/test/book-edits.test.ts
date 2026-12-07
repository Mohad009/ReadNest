// Migration 7 and the changes to a book's user-owned fields (DES-0004: Data; Behaviour 4 and 6; invariants I3, I23, I25; Interfaces,
// PATCH /api/books/:id). The service decides; the route only parses and answers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, BookProgress, RevisionConflict } from '../src/lib/contracts.ts';
import { createBookEditService } from '../src/lib/local/book-edits.ts';
import { createLibrary } from '../src/lib/local/library.ts';
import { openDatabase, openMemoryDatabase, type DatabaseSync } from '../src/lib/local/database.ts';
import { MIGRATIONS, migrate, userVersion } from '../src/lib/local/migrations.ts';
import * as bookRoute from '../app/api/books/[id]/route.ts';
import { bookRow, count, fixture, importBytes, makeHarness, PROFILE, type Harness } from './helpers/library.ts';
import { idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-book-edits-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `e${(sequence += 1)}`, { install: true });

async function readyBook(h: Harness, filename = 'the-quiet-tide.txt'): Promise<string> {
  const accepted = await importBytes(h, filename, fixture(filename));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return accepted.book_id;
}

let operations = 0;
const change = (expectedRevision: number, fields: Record<string, unknown>, operationId = `edit-op-${String((operations += 1)).padStart(6, '0')}`) => ({
  operation_id: operationId,
  expected_revision: expectedRevision,
  ...fields,
});

/** The book as the service answers a change that must be saved. */
function saved(h: Harness, book: string, expectedRevision: number, fields: Record<string, unknown>): BookDetail<BookProgress> {
  const outcome = h.bookEdits.update(book, change(expectedRevision, fields));
  assert.equal(outcome.kind, 'saved', JSON.stringify(outcome));
  return (outcome as { data: BookDetail<BookProgress> }).data;
}

const detail = (h: Harness, book: string): BookDetail<BookProgress> => {
  const found = h.library.getBook(book);
  assert.ok(found);
  return found;
};

// ---------------------------------------------------------------------------------------------------------------
// Migration 7
// ---------------------------------------------------------------------------------------------------------------

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const AT = '2026-01-01T00:00:00.000Z';

function version6(): DatabaseSync {
  const db = openDatabase(':memory:');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare('INSERT INTO profiles (id, created_at) VALUES (?, ?)').run('p', AT);
  const book = db.prepare(
    "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, source_author, state, reading_status, text_length, added_at, last_opened_at) VALUES (?, 'p', 'txt', ?, 3, 'a.txt', ?, ?, ?, ?, ?, 3, ?, ?)",
  );
  book.run('b1', HASH_A, 'One', 'Edited one', 'An Author', 'ready', 'reading', AT, '2026-02-01T00:00:00.000Z');
  book.run('b2', HASH_B, 'Two', null, null, 'ready', 'finished', '2026-01-02T00:00:00.000Z', null);
  db.prepare("INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES ('b1', '{}', 4, ?)").run(AT);
  db.prepare("INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in) VALUES ('m1', 'b1', '{}', 'Mark', 5, 1, ?, ?, 'tab-000001')").run(AT, AT);
  db.prepare(
    `INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in) VALUES ('h1', 'b1', 'highlight', '{}', 'blue', 'n', 5, 2, ?, ?, 'tab-000001')`,
  ).run(AT, AT);
  db.prepare("INSERT INTO preferences (profile_id, theme, font_size, font_family, line_height, page_width, revision, updated_at) VALUES ('p', 'dark', 20, 'serif', 1.5, 'wide', 3, ?)").run(AT);
  return db;
}

test('migration 7: a library at version 6 keeps every book, position, bookmark, highlight and preference and gains the new columns and tables', () => {
  const db = version6();
  assert.equal(userVersion(db), 6);
  assert.deepEqual(migrate(db), { from: 6, to: MIGRATIONS.length });
  assert.equal(userVersion(db), MIGRATIONS.length);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  assert.equal(count(db, 'books'), 2);
  assert.equal(count(db, 'reading_state'), 1);
  assert.equal(count(db, 'bookmarks'), 1);
  assert.equal(count(db, 'annotations'), 1);
  const books = db.prepare('SELECT id, source_title, edited_title, source_author, edited_author, reading_status, favorite, revision, last_opened_at FROM books ORDER BY id').all();
  assert.deepEqual(
    books.map((row) => ({ ...row })),
    [
      { id: 'b1', source_title: 'One', edited_title: 'Edited one', source_author: 'An Author', edited_author: null, reading_status: 'reading', favorite: 0, revision: 0, last_opened_at: '2026-02-01T00:00:00.000Z' },
      { id: 'b2', source_title: 'Two', edited_title: null, source_author: null, edited_author: null, reading_status: 'finished', favorite: 0, revision: 0, last_opened_at: null },
    ],
  );
  assert.deepEqual({ ...db.prepare('SELECT theme, font_size, revision, library_view, library_sort FROM preferences').get() }, { theme: 'dark', font_size: 20, revision: 3, library_view: 'grid', library_sort: 'added' });

  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
  for (const name of ['collections', 'collection_books', 'deletion_records']) assert.ok(tables.includes(name), name);
  assert.equal(count(db, 'collections'), 0);
  assert.equal(count(db, 'collection_books'), 0);
  assert.equal(count(db, 'deletion_records'), 0);
  db.close();
});

test('migration 7: I3 no longer counts a deleting book, but two live books with one hash are still refused', () => {
  const db = openMemoryDatabase();
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  db.prepare('INSERT INTO profiles (id, created_at) VALUES (?, ?)').run('p', AT);
  const add = (id: string, state: string): void => {
    db.prepare(
      "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at) VALUES (?, 'p', 'txt', ?, 3, 'a.txt', 'A', ?, ?)",
    ).run(id, HASH_A, state, AT);
  };
  add('old', 'deleting');
  assert.doesNotThrow(() => add('again', 'ready'), 'the file of a book being deleted can be imported again');
  assert.doesNotThrow(() => add('old2', 'deleting'), 'any number of deleting books hold no hash');
  add('f', 'failed');
  add('c', 'canceled');
  assert.throws(() => add('third', 'processing'), /UNIQUE/, 'a second live book');
  assert.throws(() => db.prepare("UPDATE books SET state = 'ready' WHERE id = 'old'").run(), /UNIQUE/, 'a deleting book cannot come back beside a live one');
  db.close();
});

test('I3: the file of a book that is being deleted is imported again as a new book, with none of the old one\'s edits', async () => {
  const h = harness();
  const old = await readyBook(h);
  saved(h, old, 0, { title: 'The old one', favorite: true, reading_status: 'finished' });
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(old);
  const again = await importBytes(h, 'the-quiet-tide.txt', fixture('the-quiet-tide.txt'));
  await h.runner.idle();
  assert.notEqual(again.book_id, old);
  const fresh = detail(h, again.book_id);
  assert.equal(fresh.state, 'ready');
  assert.deepEqual([fresh.revision, fresh.favorite, fresh.reading_status, fresh.edited_title], [0, false, 'to_read', null]);
  await h.close();
});

test('migration 7: the new columns and tables keep their limits', () => {
  const db = openMemoryDatabase();
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  db.prepare('INSERT INTO profiles (id, created_at) VALUES (?, ?)').run('p', AT);
  db.prepare('INSERT INTO profiles (id, created_at) VALUES (?, ?)').run('q', AT);
  db.prepare("INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at) VALUES ('b', 'p', 'txt', ?, 3, 'a.txt', 'A', 'ready', ?)").run(HASH_A, AT);
  assert.throws(() => db.prepare("UPDATE books SET favorite = 2 WHERE id = 'b'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE books SET revision = -1 WHERE id = 'b'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE books SET edited_author = ? WHERE id = 'b'").run('x'.repeat(501)), /CHECK/);
  assert.doesNotThrow(() => db.prepare("UPDATE books SET edited_author = ? WHERE id = 'b'").run('x'.repeat(500)));

  const collection = db.prepare("INSERT INTO collections (id, profile_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)");
  collection.run('c1', 'p', 'Holiday', 'holiday', AT, AT);
  assert.throws(() => collection.run('c2', 'p', 'HOLIDAY', 'holiday', AT, AT), /UNIQUE/, 'a name is unique per profile by its key');
  assert.doesNotThrow(() => collection.run('c3', 'q', 'Holiday', 'holiday', AT, AT), 'another profile may use it');
  assert.throws(() => collection.run('c4', 'p', '', 'x', AT, AT), /CHECK/);
  assert.throws(() => collection.run('c5', 'p', 'n'.repeat(101), 'n', AT, AT), /CHECK/);

  db.prepare("INSERT INTO collection_books (collection_id, book_id, added_at) VALUES ('c1', 'b', ?)").run(AT);
  assert.throws(() => db.prepare("INSERT INTO collection_books (collection_id, book_id, added_at) VALUES ('c1', 'b', ?)").run(AT), /UNIQUE|PRIMARY/);
  assert.throws(() => db.prepare("INSERT INTO collection_books (collection_id, book_id, added_at) VALUES ('nope', 'b', ?)").run(AT), /FOREIGN/);
  db.prepare("INSERT INTO deletion_records (book_id, profile_id, requested_at, state, updated_at) VALUES ('b', 'p', ?, 'pending', ?)").run(AT, AT);
  assert.throws(() => db.prepare("UPDATE deletion_records SET state = 'done' WHERE book_id = 'b'").run(), /CHECK/);

  // The membership goes with the book or the collection; the deletion record outlives the book's row.
  db.prepare("DELETE FROM books WHERE id = 'b'").run();
  assert.equal(count(db, 'collection_books'), 0);
  assert.equal(count(db, 'collections'), 2, 'a collection stays when its book goes');
  assert.equal(count(db, 'deletion_records'), 1, 'no foreign key to books');
  db.prepare("DELETE FROM collections WHERE id = 'c1'").run();
  assert.equal(count(db, 'collections'), 1);

  assert.throws(() => db.prepare("INSERT INTO preferences (profile_id, theme, font_size, font_family, line_height, page_width, revision, updated_at, library_view) VALUES ('p', 'dark', 20, 'serif', 1.5, 'wide', 1, ?, 'tiles')").run(AT), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO preferences (profile_id, theme, font_size, font_family, line_height, page_width, revision, updated_at, library_sort) VALUES ('p', 'dark', 20, 'serif', 1.5, 'wide', 1, ?, 'newest')").run(AT), /CHECK/);
  db.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The changes
// ---------------------------------------------------------------------------------------------------------------

test('book edits: a new book is at revision 0, not a favourite, with its source values and no edits', async () => {
  const h = harness();
  const book = await readyBook(h);
  const first = detail(h, book);
  assert.equal(first.revision, 0);
  assert.equal(first.favorite, false);
  assert.equal(first.reading_status, 'to_read');
  assert.equal(first.edited_title, null);
  assert.equal(first.edited_author, null);
  assert.equal(first.title, first.source_title);
  assert.equal(first.author, first.source_author);
  assert.equal(first.byte_size, fixture('the-quiet-tide.txt').length);
  await h.close();
});

test('book edits: each request that changes a field adds 1 to the revision, however many fields it changes', async () => {
  const h = harness();
  const book = await readyBook(h);
  const one = saved(h, book, 0, { title: 'My title' });
  assert.equal(one.revision, 1);
  assert.equal(one.title, 'My title');
  assert.equal(one.edited_title, 'My title');
  const two = saved(h, book, 1, { author: 'My author', reading_status: 'finished', favorite: true });
  assert.equal(two.revision, 2, 'three fields in one request are one change');
  assert.deepEqual([two.author, two.edited_author, two.reading_status, two.favorite], ['My author', 'My author', 'finished', true]);
  assert.equal(two.title, 'My title', 'a field the request leaves out stays');
  assert.deepEqual(detail(h, book), two);
  await h.close();
});

test('book edits: null puts the source value back, and an empty author clears the shown one', async () => {
  const h = harness();
  const book = await readyBook(h);
  const source = detail(h, book);
  const edited = saved(h, book, 0, { title: 'Mine', author: 'Someone' });
  assert.equal(edited.source_title, source.source_title, 'I25: the source title is not touched');
  assert.equal(edited.source_author, source.source_author, 'I25: the source author is not touched');

  const titleBack = saved(h, book, edited.revision, { title: null });
  assert.equal(titleBack.title, source.source_title);
  assert.equal(titleBack.edited_title, null);
  assert.equal(titleBack.author, 'Someone', 'the author edit stays');
  const authorBack = saved(h, book, titleBack.revision, { author: null });
  assert.equal(authorBack.author, source.source_author);
  assert.equal(authorBack.edited_author, null);

  // An edit to nothing is an edit: the author is shown as none, though the file names one.
  const cleared = saved(h, book, authorBack.revision, { author: '   ' });
  assert.equal(cleared.edited_author, '');
  assert.equal(cleared.author, null, 'the author the reader cleared is shown as none');
  assert.equal(cleared.source_author, source.source_author);
  assert.equal(saved(h, book, cleared.revision, { author: null }).author, source.source_author);
  await h.close();
});

test('book edits: a request that changes nothing leaves the revision alone and still answers 200 with the book', async () => {
  const h = harness();
  const book = await readyBook(h);
  const marked = saved(h, book, 0, { favorite: true, reading_status: 'reading' });
  const again = saved(h, book, marked.revision, { favorite: true, reading_status: 'reading' });
  assert.deepEqual(again, marked, 'nothing changed, so not even the revision');
  assert.equal(saved(h, book, marked.revision, { title: null }).revision, marked.revision, 'putting back a title that was never edited');
  await h.close();
});

test('book edits: a stale revision is a conflict that carries the current book and writes nothing, not even an operation', async () => {
  const h = harness();
  const book = await readyBook(h);
  const current = saved(h, book, 0, { title: 'First' });
  const operationsBefore = count(h.db, 'operations');
  for (const fields of [{ title: 'Stale' }, { author: 'Stale' }, { reading_status: 'finished' }, { favorite: true }]) {
    assert.deepEqual(h.bookEdits.update(book, change(0, fields)), { kind: 'conflict', current });
  }
  assert.equal(count(h.db, 'operations'), operationsBefore, 'a conflict is not remembered: the client sends again on the revision it adopts');
  assert.deepEqual(detail(h, book), current);
  assert.equal(h.bookEdits.update(book, change(current.revision + 1, { title: 'Ahead' })).kind, 'conflict', 'a revision from the future is no better');
  await h.close();
});

test('book edits: the same operation_id and request replays the stored answer after the revision has moved; another request under it is operation_id_reused', async () => {
  const h = harness();
  const book = await readyBook(h);
  const request = change(0, { title: 'Replayed' }, 'edit-replay-0001');
  const first = h.bookEdits.update(book, request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  saved(h, book, 1, { favorite: true });
  assert.deepEqual(h.bookEdits.update(book, request), { kind: 'replayed', data: first.data }, 'the answer of the time, applied once');
  assert.equal(detail(h, book).revision, 2);
  assert.deepEqual(h.bookEdits.update(book, change(0, { title: 'Another' }, 'edit-replay-0001')), { kind: 'refused', status: 409, code: 'operation_id_reused' });
  assert.equal(detail(h, book).title, 'Replayed');
  // The same request written with the text in another form is the same request.
  const other = h.bookEdits.update(book, change(2, { title: 'Café' }, 'edit-replay-0002'));
  assert.equal(other.kind, 'saved');
  assert.equal(h.bookEdits.update(book, change(2, { title: ' Café ' }, 'edit-replay-0002')).kind, 'replayed');
  await h.close();
});

test('book edits: an acknowledged change and its replay are there after a restart', async () => {
  const h = harness();
  const book = await readyBook(h);
  const request = change(0, { title: 'Durable', favorite: true }, 'edit-restart-0001');
  const first = h.bookEdits.update(book, request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  await h.close();
  const reopened = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const library = createLibrary(reopened, PROFILE, h.prepared);
    const service = createBookEditService({ db: reopened, profileId: PROFILE, library });
    assert.deepEqual(library.getBook(book), first.data, 'the acknowledged book is what a restart reads');
    assert.deepEqual(service.update(book, request), { kind: 'replayed', data: first.data });
    assert.equal(service.update(book, change(0, { title: 'Stale after the restart' })).kind, 'conflict');
    assert.equal(service.update(book, change(1, { title: 'Next' })).kind, 'saved');
  } finally {
    reopened.close();
  }
});

test('book edits: a malformed request is 400 invalid_request, a value that is not allowed is 422, and nothing is written', async () => {
  const h = harness();
  const book = await readyBook(h);
  const before = detail(h, book);
  const refused = (body: unknown, status: number, code: string, what: string): void => {
    assert.deepEqual(h.bookEdits.update(book, body), { kind: 'refused', status, code }, what);
  };
  refused('title', 400, 'invalid_request', 'not an object');
  refused(null, 400, 'invalid_request', 'null');
  refused([], 400, 'invalid_request', 'an array');
  refused({ expected_revision: 0, title: 'x' }, 400, 'invalid_request', 'no operation_id');
  refused({ operation_id: 'edit-bad-00001', title: 'x' }, 400, 'invalid_request', 'no expected_revision');
  refused(change(-1, { title: 'x' }), 400, 'invalid_request', 'a negative revision');
  refused(change(0, {}), 400, 'invalid_request', 'none of the four fields');
  refused(change(0, { title: 'x', content_hash: 'y' }), 400, 'invalid_request', 'a field that is not the reader\'s to change');
  refused(change(0, { title: 'x', source_title: 'y' }), 400, 'invalid_request', 'the source title (I25)');

  refused(change(0, { title: '' }), 422, 'invalid_text', 'an empty title');
  refused(change(0, { title: '   ' }), 422, 'invalid_text', 'a title of spaces');
  refused(change(0, { title: 'T'.repeat(501) }), 422, 'invalid_text', 'a title of 501 characters');
  refused(change(0, { author: 'A'.repeat(501) }), 422, 'invalid_text', 'an author of 501 characters');
  refused(change(0, { title: 5 }), 422, 'invalid_text', 'a title that is a number');
  refused(change(0, { author: ['A'] }), 422, 'invalid_text', 'an author that is a list');
  refused(change(0, { reading_status: 'abandoned' }), 422, 'invalid_request', 'an unknown status');
  refused(change(0, { reading_status: null }), 422, 'invalid_request', 'a null status');
  refused(change(0, { favorite: 1 }), 422, 'invalid_request', 'a favourite mark that is not a boolean');
  refused(change(0, { favorite: null }), 422, 'invalid_request', 'a null favourite mark');
  // One bad field refuses the whole request: the good one is not applied.
  refused(change(0, { favorite: true, title: '' }), 422, 'invalid_text', 'a good field beside a bad one');

  assert.deepEqual(detail(h, book), before);
  assert.equal(count(h.db, 'operations'), 0);
  await h.close();
});

test('book edits: control characters, line breaks included, are 422 invalid_text; the limits themselves are allowed; markup is kept as typed', async () => {
  const h = harness();
  const book = await readyBook(h);
  for (const [what, text] of [
    ['a line feed', 'Two\nlines'],
    ['a carriage return', 'Two\rlines'],
    ['a trailing line feed that trimming would remove', 'Title\n'],
    ['a tab', 'Tab\tbed'],
    ['a NUL', 'Nul\u0000title'],
    ['a bell', 'Bell\u0007'],
    ['DEL', 'Del\u007f'],
    ['a C1 control', 'Next\u0085line'],
    ['a line separator', 'Line separator'],
    ['a paragraph separator', 'Para separator'],
    ['a lone surrogate', 'Half\ud800pair'],
  ] as const) {
    for (const field of ['title', 'author'] as const) {
      assert.deepEqual(h.bookEdits.update(book, change(0, { [field]: text })), { kind: 'refused', status: 422, code: 'invalid_text' }, `${field} with ${what}`);
    }
  }
  assert.equal(detail(h, book).revision, 0);

  // 500 characters are characters, not UTF-16 units: 500 emoji are allowed, 501 are not.
  const emoji = '\u{1F4D6}';
  assert.equal(saved(h, book, 0, { title: emoji.repeat(500), author: 'A'.repeat(500) }).title, emoji.repeat(500));
  assert.equal(h.bookEdits.update(book, change(1, { title: emoji.repeat(501) })).kind, 'refused');
  assert.equal(saved(h, book, 1, { author: '' }).author, null, 'an author of 0 characters is allowed');

  // Arabic text and its marks are text; so is markup, which no one interprets.
  assert.equal(saved(h, book, 2, { title: 'كتاب الفانوس' }).title, 'كتاب الفانوس');
  assert.equal(saved(h, book, 3, { title: '<b>Bold</b> & "quoted"' }).title, '<b>Bold</b> & "quoted"');
  // NFC, and no space at either end.
  assert.equal(saved(h, book, 4, { title: '  Café  ' }).title, 'Café');
  await h.close();
});

test('book edits: only a ready book can be changed (404 for any other state or no book at all)', async () => {
  const h = harness();
  const book = await readyBook(h);
  for (const state of ['processing', 'failed', 'canceled', 'deleting']) {
    h.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, book);
    assert.deepEqual(h.bookEdits.update(book, change(0, { title: 'x' })), { kind: 'refused', status: 404, code: 'not_found' }, state);
  }
  assert.deepEqual(h.bookEdits.update('00000000-0000-4000-8000-000000000000', change(0, { title: 'x' })), { kind: 'refused', status: 404, code: 'not_found' });
  assert.equal(count(h.db, 'operations'), 0);
  assert.equal(bookRow(h.db, book)?.reading_status, 'to_read');
  await h.close();
});

test('book edits: opening a To Read book makes it Reading and adds 1 to its revision; opening any other changes no revision', async () => {
  const h = harness();
  const book = await readyBook(h);
  assert.equal((await h.reader.openText(book)).kind, 'text');
  const reading = detail(h, book);
  assert.equal(reading.reading_status, 'reading');
  assert.equal(reading.revision, 1);
  assert.ok(reading.last_opened_at);
  assert.equal((await h.reader.openText(book)).kind, 'text');
  assert.equal(detail(h, book).revision, 1, 'opening a Reading book changes no user-owned field');

  const finished = saved(h, book, 1, { reading_status: 'finished' });
  assert.equal((await h.reader.openText(book)).kind, 'text');
  assert.equal(detail(h, book).reading_status, 'finished');
  assert.equal(detail(h, book).revision, finished.revision);

  // A tab that read the book before another tab opened it is stale, and says so.
  const other = await readyBook(h, 'the-long-walk.txt');
  const unopened = detail(h, other);
  assert.equal((await h.reader.openText(other)).kind, 'text');
  assert.equal(h.bookEdits.update(other, change(unopened.revision, { favorite: true })).kind, 'conflict');
  await h.close();
});

test('book edits: a book is changed only in its own profile', async () => {
  const h = harness();
  const book = await readyBook(h);
  h.db.prepare("INSERT INTO profiles (id, created_at) VALUES ('22222222-2222-4222-8222-222222222222', '2026-01-01T00:00:00.000Z')").run();
  const stranger = createBookEditService({ db: h.db, profileId: '22222222-2222-4222-8222-222222222222', library: h.library });
  assert.deepEqual(stranger.update(book, change(0, { title: 'Not yours' })), { kind: 'refused', status: 404, code: 'not_found' });
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------------------------------------------

const patch = (id: string, body: unknown, contentType: string | null = 'application/json'): Promise<Response> =>
  bookRoute.PATCH(
    new Request(`${ORIGIN}/api/books/${id}`, { method: 'PATCH', headers: contentType ? { 'Content-Type': contentType } : {}, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    idParams(id),
  );

test('PATCH /api/books/:id: 200 with the book, 409 with the current one, 422, 404 and 400 in the JSON envelope', async () => {
  const h = harness();
  const book = await readyBook(h);

  const ok = await patch(book, change(0, { title: 'Through the route', favorite: true }));
  assert.equal(ok.status, 200);
  const body = await json<ApiSuccess<BookDetail<BookProgress>>>(ok);
  assert.equal(body.data.title, 'Through the route');
  assert.equal(body.data.favorite, true);
  assert.equal(body.data.revision, 1);
  assert.deepEqual(body.data, detail(h, book));

  const stale = await patch(book, change(0, { title: 'Stale' }));
  assert.equal(stale.status, 409);
  const conflict = await json<RevisionConflict<BookDetail<BookProgress>>>(stale);
  assert.equal(conflict.error.code, 'revision_conflict');
  assert.deepEqual(conflict.data.current, body.data);

  const text = await patch(book, change(1, { title: 'Two\nlines' }));
  assert.equal(text.status, 422);
  assert.equal((await json<ApiError>(text)).error.code, 'invalid_text');
  assert.equal((await patch(book, change(1, { reading_status: 'nope' }))).status, 422);

  assert.equal((await patch(book, change(1, {}))).status, 400);
  assert.equal((await patch(book, '{not json')).status, 400);
  assert.equal((await patch(book, change(1, { title: 'x' }), 'text/plain')).status, 400);
  assert.equal((await patch(book, change(1, { title: 'x'.repeat(20_000) }))).status, 413);
  assert.equal((await patch('not-a-uuid', change(1, { title: 'x' }))).status, 400);
  assert.equal((await patch('00000000-0000-4000-8000-000000000000', change(0, { title: 'x' }))).status, 404);
  assert.equal(detail(h, book).revision, 1, 'none of the refusals changed the book');
  await h.close();
});

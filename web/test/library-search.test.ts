// The search and sort keys of the library list (DES-0004: Behaviour 3; Data ownership, "Search and sort keys"): a title or an author is
// folded as in-book search folds text (DES-0003, Behaviour 6), kept with its book, and made again when the title or author changes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldQuery } from '../src/features/search/match.ts';
import { openMemoryDatabase } from '../src/lib/local/database.ts';
import { KEY_MAX, bookKeys, createKeyWriter, searchKey, shownAuthor, shownTitle, writeAllKeys } from '../src/lib/local/library-search.ts';
import { MIGRATIONS, migrate } from '../src/lib/local/migrations.ts';

const AT = '2026-01-01T00:00:00.000Z';
const HASH = (n: number): string => n.toString(16).padStart(64, '0');

// Written with escapes so that the marks are not lost in an editor: a book title with its diacritics (fatha, damma, kasra, shadda, sukun), tatweel and the dagger alef.
const KITAB = 'كِتَاب'; // كِتَاب
const KITAB_PLAIN = 'كتاب'; // كتاب
const TATWEEL = 'ـ';

test('keys: case, white space and Unicode form do not matter', () => {
  assert.equal(searchKey('The Quiet Tide'), 'the quiet tide');
  assert.equal(searchKey('  THE   QUIET\t\nTIDE  '), 'the quiet tide');
  assert.equal(searchKey('Café'), searchKey('Café'), 'NFC and NFD forms are one key');
  assert.equal(searchKey('Café'), 'café', 'a base letter with an accent keeps the accent; only Arabic marks are ignored');
  assert.equal(searchKey(''), '');
  assert.equal(searchKey('   '), '');
  assert.equal(searchKey('ـً'), '', 'a text of nothing but tatweel and a diacritic folds to nothing');
});

test('keys: Arabic diacritics U+064B to U+065F and U+0670 and tatweel U+0640 are ignored', () => {
  assert.equal(searchKey(KITAB), KITAB_PLAIN);
  assert.equal(searchKey(`ك${TATWEEL}ت${TATWEEL}${TATWEEL}اب`), KITAB_PLAIN);
  for (let mark = 0x064b; mark <= 0x065f; mark += 1) assert.equal(searchKey(`ك${String.fromCodePoint(mark)}ت`), 'كت', `U+${mark.toString(16)}`);
  assert.equal(searchKey('كٰت'), 'كت', 'the dagger alef U+0670');
  assert.notEqual(searchKey('ك٠ت'), 'كت', 'U+0660, an Arabic-Indic digit, is not a mark');
  // A space with a fatha on it is a space; marks after a space do not make a second one.
  assert.equal(searchKey(`ك َ ${TATWEEL}ت`), 'ك ت');
});

test('keys: a text and the query that finds it fold alike, so a substring of the key is a match', () => {
  const title = `${KITAB} Al-Nur: The Light`;
  assert.ok(searchKey(title).includes(searchKey(KITAB_PLAIN)), 'a query without marks finds a title with them');
  assert.ok(searchKey(title).includes(searchKey(KITAB)), 'a query with marks finds a title with them');
  assert.ok(searchKey(title).includes(searchKey('AL-NUR')));
  assert.ok(!searchKey(title).includes(searchKey('moon')));
});

test('keys agree with in-book search: the same folding as features/search/match.ts, whatever the text', () => {
  const samples = [
    'The Lantern Walk',
    'ReadNest Fixture Authors',
    KITAB,
    `ق${TATWEEL}نديل`,
    'Straße of the İstanbul',
    'ΟΔΟΣ ΟΔΟΣ', // capital sigma at the end of a word: folded one character at a time, as the reader does
    'é̂ combining',
    '́leading mark',
    'tab\tand nbsp and　ideographic',
    'a َ b',
    'line\r\nbreak',
    '\u{1F4D6} book',
    'x'.repeat(40),
  ];
  for (const sample of samples) assert.equal(searchKey(sample), foldQuery(sample), JSON.stringify(sample));
  // A seeded sweep of mixed text.
  let seed = 7;
  const next = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const pieces = ['a', 'B', ' ', '  ', '\n', 'é', 'é', KITAB, TATWEEL, 'َ', 'ٰ', 'ا', 'I', 'İ', 'ß', 'Σ', '\u{1F4D6}', '-', '.'];
  for (let i = 0; i < 300; i += 1) {
    let text = '';
    for (let n = next(12); n > 0; n -= 1) text += pieces[next(pieces.length)];
    assert.equal(searchKey(text), foldQuery(text), JSON.stringify(text));
  }
});

test('keys: a key is at most KEY_MAX characters, cut between characters', () => {
  const long = 'ab '.repeat(400);
  assert.ok([...searchKey(long)].length <= KEY_MAX);
  assert.equal(searchKey('\u{1F4D6}'.repeat(KEY_MAX + 50)), '\u{1F4D6}'.repeat(KEY_MAX), 'a character outside the BMP is one character, never cut in half');
});

test('keys: a book is keyed by the title and author it shows', () => {
  const source = { source_title: 'The Lantern Walk', source_author: 'Readnest Fixture Authors', edited_title: null, edited_author: null };
  assert.equal(shownTitle(source), 'The Lantern Walk');
  assert.equal(shownAuthor(source), 'Readnest Fixture Authors');
  assert.deepEqual(bookKeys(source), { title_key: 'the lantern walk', author_key: 'readnest fixture authors' });
  const edited = { ...source, edited_title: 'Harbour Stroll', edited_author: 'Mira Quill' };
  assert.deepEqual(bookKeys(edited), { title_key: 'harbour stroll', author_key: 'mira quill' });
  assert.deepEqual(bookKeys({ ...source, edited_author: '' }), { title_key: 'the lantern walk', author_key: '' }, 'a cleared author shows none');
  assert.deepEqual(bookKeys({ ...source, source_author: null }), { title_key: 'the lantern walk', author_key: '' }, 'a book with no author has the empty key');
  assert.equal(shownAuthor({ source_author: null, edited_author: null }), null);
});

/** A library at the schema of M-0003 (version 6): books as migration 6 made them, with the title and author columns they had. */
function libraryAtVersion6() {
  const db = openMemoryDatabase();
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO profiles (id, created_at) VALUES ('p', ?)").run(AT);
  const insert = db.prepare(
    "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, source_author, state, text_length, added_at) VALUES (?, 'p', 'txt', ?, 3, 'a.txt', ?, ?, ?, ?, 3, ?)",
  );
  insert.run('a', HASH(1), 'The Lantern Walk', null, 'Readnest Fixture Authors', 'ready', AT);
  insert.run('b', HASH(2), KITAB, 'Edited كِتَاب', null, 'ready', AT);
  insert.run('c', HASH(3), 'Still Importing', null, null, 'validating', AT);
  return db;
}

test('migration 7 keys the books a library already holds, ready or not, and indexes the ready ones', () => {
  const db = libraryAtVersion6();
  assert.deepEqual(migrate(db), { from: 6, to: MIGRATIONS.length });
  const keys = Object.fromEntries((db.prepare('SELECT id, title_key, author_key FROM books ORDER BY id').all() as { id: string; title_key: string; author_key: string }[]).map((row) => [row.id, [row.title_key, row.author_key]]));
  assert.deepEqual(keys, { a: ['the lantern walk', 'readnest fixture authors'], b: [`edited ${KITAB_PLAIN}`, ''], c: ['still importing', ''] });
  const indexes = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'books' AND name LIKE 'books_ready_%' ORDER BY name").all() as { name: string; sql: string }[]);
  assert.deepEqual(indexes.map((index) => index.name), ['books_ready_author', 'books_ready_opened', 'books_ready_title']);
  for (const index of indexes) assert.match(index.sql, /WHERE state = 'ready'$/, `${index.name} covers ready books only`);
  db.close();
});

test('migration 7 keeps the keys of a library migrated by a copy that fails: nothing is half-keyed', () => {
  const db = libraryAtVersion6();
  const failing = MIGRATIONS.map((migration) => (migration.version === 7 ? { ...migration, backfill: () => { throw new Error('boom'); } } : migration));
  assert.throws(() => migrate(db, failing), /Migration 7 .* failed and was rolled back/);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
  assert.equal((db.prepare("SELECT count(*) AS n FROM pragma_table_info('books') WHERE name IN ('title_key', 'author_key')").get() as { n: number }).n, 0, 'the new columns are rolled back with it');
  db.close();
});

test('the key writer makes a book\'s keys again from what it shows now; writeAllKeys keys every book', () => {
  const db = libraryAtVersion6();
  migrate(db);
  db.exec("UPDATE books SET title_key = '', author_key = ''");
  const writer = createKeyWriter(db);
  writer.refresh('a');
  writer.refresh('missing-book');
  const keyOf = (id: string) => ({ ...db.prepare('SELECT title_key, author_key FROM books WHERE id = ?').get(id) });
  assert.deepEqual(keyOf('a'), { title_key: 'the lantern walk', author_key: 'readnest fixture authors' });
  assert.deepEqual(keyOf('b'), { title_key: '', author_key: '' }, 'only the book asked for');
  db.prepare("UPDATE books SET edited_title = 'Harbour Stroll', edited_author = 'Mira Quill' WHERE id = 'a'").run();
  writer.refresh('a');
  assert.deepEqual(keyOf('a'), { title_key: 'harbour stroll', author_key: 'mira quill' });
  writeAllKeys(db);
  assert.deepEqual(keyOf('b'), { title_key: `edited ${KITAB_PLAIN}`, author_key: '' });
  db.close();
});

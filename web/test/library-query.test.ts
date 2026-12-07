// The query of GET /api/books and its cursors (DES-0004: Interfaces; invariant I22): parameters parsed and refused as a whole, and a cursor
// per sort that is a place in the list, bound to the query that made it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_QUERY, decodeCursor, encodeCursor, fingerprintOf, parseLibraryQuery, type LibraryQuery, type Position } from '../src/lib/local/library-query.ts';

const ID = '0a1b2c3d-0000-4000-8000-000000000001';
const COLLECTION = '9f8e7d6c-1111-4222-8333-444455556666';
const parse = (query: string): LibraryQuery | null => parseLibraryQuery(new URLSearchParams(query));
const must = (query: string): LibraryQuery => {
  const parsed = parse(query);
  assert.ok(parsed, `${query} parses`);
  return parsed;
};

test('query: no parameters is All Books, newest added first, with no filter and no search', () => {
  assert.deepEqual(must(''), DEFAULT_QUERY);
  assert.deepEqual(DEFAULT_QUERY, { view: 'all', collection: null, search: '', format: null, status: null, sort: 'added' });
  // limit and cursor are the list's own parameters and belong to no query.
  assert.deepEqual(must('limit=5&cursor=abc'), DEFAULT_QUERY);
});

test('query: each parameter takes its values and no others', () => {
  for (const view of ['all', 'continue', 'favorites']) assert.equal(must(`view=${view}`).view, view);
  for (const format of ['txt', 'epub', 'pdf']) assert.equal(must(`format=${format}`).format, format);
  for (const status of ['to_read', 'reading', 'finished']) assert.equal(must(`status=${status}`).status, status);
  for (const sort of ['title', 'author', 'last_opened', 'added']) assert.equal(must(`sort=${sort}`).sort, sort);
  assert.equal(must(`collection=${COLLECTION}`).collection, COLLECTION);
  assert.equal(must(`collection=${COLLECTION.toUpperCase()}`).collection, COLLECTION, 'an ID is taken in its canonical, lower-case form');

  for (const refused of [
    'view=nonsense',
    'view=collection',
    'view=',
    'view=ALL',
    'view=favourites',
    'status=done',
    'status=',
    'status=Reading',
    'format=docx',
    'format=',
    'format=TXT',
    'sort=size',
    'sort=',
    'sort=Title',
    'collection=',
    'collection=1',
    'collection=../etc',
    `collection=${COLLECTION}x`,
    `collection=${COLLECTION}%00`,
    'collection=%27%20OR%201%3D1',
  ]) {
    assert.equal(parse(refused), null, refused);
  }
});

test('query: a parameter given twice refuses the request, as does a search over 200 characters', () => {
  for (const twice of ['sort=title&sort=author', 'view=all&view=favorites', 'status=reading&status=reading', 'format=txt&format=pdf', 'q=a&q=b', `collection=${COLLECTION}&collection=${COLLECTION}`]) {
    assert.equal(parse(twice), null, twice);
  }
  assert.ok(parse(`q=${'q'.repeat(200)}`), '200 characters');
  assert.equal(parse(`q=${'q'.repeat(201)}`), null, '201 characters');
  assert.ok(parse(`q=${encodeURIComponent('\u{1F4D6}'.repeat(200))}`), '200 characters outside the BMP are 200 characters, not 400');
  assert.equal(parse(`q=${encodeURIComponent('\u{1F4D6}'.repeat(201))}`), null);
  assert.ok(parse(`q=${encodeURIComponent(`  ${'q'.repeat(200)}  `)}`), 'the spaces around a search are not part of its length');
});

test('query: Continue Reading lists the last opened first unless a sort is named; every other view the newest added', () => {
  assert.equal(must('view=continue').sort, 'last_opened');
  assert.equal(must('view=continue&sort=title').sort, 'title');
  assert.equal(must('view=continue&sort=added').sort, 'added');
  assert.equal(must('view=favorites').sort, 'added');
  assert.equal(must(`collection=${COLLECTION}&view=continue`).sort, 'last_opened');
  assert.equal(must('view=all').sort, 'added');
});

test('query: a search is kept folded, so another case, other Arabic marks and other spacing are the same search', () => {
  assert.equal(must('q=The%20QUIET%20%20Tide').search, 'the quiet tide');
  assert.equal(must('q=').search, '', 'an empty search is no search');
  assert.equal(must('q=%20%20').search, '');
  assert.equal(must(`q=${encodeURIComponent('كِتَاب')}`).search, 'كتاب');
  assert.equal(must(`q=${encodeURIComponent('كـتاب')}`).search, 'كتاب', 'tatweel');
  assert.equal(must(`q=${encodeURIComponent('ـً')}`).search, '', 'only marks: no search');
  assert.equal(must('q=100%25%20%26%20more').search, '100% & more', 'what is not a letter is kept, and is not a pattern');
});

const POSITIONS: Record<LibraryQuery['sort'], Position> = {
  added: { sort: 'added', addedAt: '2026-03-04T05:06:07.890Z', id: ID },
  title: { sort: 'title', titleKey: 'the quiet tide', id: ID },
  author: { sort: 'author', missing: 0, authorKey: 'anders vale', titleKey: 'the salt road', id: ID },
  last_opened: { sort: 'last_opened', lastOpenedAt: '2026-03-05T05:06:07.890Z', addedAt: '2026-03-04T05:06:07.890Z', id: ID },
};

/** A change mark as library-changes.ts makes one; decoding only checks its shape. */
const MARK = { run: 'run-0', seq: 3 };
const TAIL = { r: MARK.run, s: MARK.seq };

test('cursor: each sort\'s position survives encoding and decoding', () => {
  for (const sort of ['added', 'title', 'author', 'last_opened'] as const) {
    const query = must(`sort=${sort}`);
    const text = encodeCursor(query, POSITIONS[sort], MARK);
    assert.match(text, /^[A-Za-z0-9_-]+$/, `${sort}: URL-safe text`);
    assert.deepEqual(decodeCursor(query, text)?.position, POSITIONS[sort], sort);
  }
  // The places that have another shape: a book with no author, a book never opened, keys in Arabic and outside the BMP.
  const noAuthor = must('sort=author');
  const missing: Position = { sort: 'author', missing: 1, authorKey: '', titleKey: 'كتاب \u{1F4D6}', id: ID };
  assert.deepEqual(decodeCursor(noAuthor, encodeCursor(noAuthor, missing, MARK))?.position, missing);
  const lastOpened = must('sort=last_opened');
  const never: Position = { sort: 'last_opened', lastOpenedAt: null, addedAt: '2026-03-04T05:06:07.890Z', id: ID };
  assert.deepEqual(decodeCursor(lastOpened, encodeCursor(lastOpened, never, MARK))?.position, never);
});

test('cursor: it belongs to the query that made it, whatever the page size', () => {
  const query = must(`sort=title&view=favorites&status=reading&format=epub&q=tide&collection=${COLLECTION}`);
  const text = encodeCursor(query, POSITIONS.title, MARK);
  assert.deepEqual(decodeCursor(query, text)?.position, POSITIONS.title);
  const others = [
    `sort=title&view=all&status=reading&format=epub&q=tide&collection=${COLLECTION}`,
    `sort=title&view=favorites&status=finished&format=epub&q=tide&collection=${COLLECTION}`,
    `sort=title&view=favorites&status=reading&format=pdf&q=tide&collection=${COLLECTION}`,
    `sort=title&view=favorites&status=reading&format=epub&q=tides&collection=${COLLECTION}`,
    `sort=title&view=favorites&status=reading&format=epub&collection=${COLLECTION}`,
    'sort=title&view=favorites&status=reading&format=epub&q=tide',
    `sort=title&view=favorites&status=reading&format=epub&q=tide&collection=${ID}`,
    `view=favorites&status=reading&format=epub&q=tide&collection=${COLLECTION}`,
    `sort=author&view=favorites&status=reading&format=epub&q=tide&collection=${COLLECTION}`,
  ];
  for (const other of others) assert.equal(decodeCursor(must(other), text), null, other);
  // The same query written another way is the same query: another case, spacing or order of parameters.
  assert.equal(fingerprintOf(must('q=TIDE')), fingerprintOf(must('q=%20tide%20')));
  assert.deepEqual(decodeCursor(must(`collection=${COLLECTION}&q=Tide&format=epub&status=reading&view=favorites&sort=title&limit=3`), text)?.position, POSITIONS.title);
  // Every query has a fingerprint of its own.
  const prints = new Set(['sort=added', 'sort=title', 'sort=author', 'sort=last_opened', 'view=favorites', 'view=continue&sort=added', 'status=reading', 'format=txt', 'q=a', `collection=${COLLECTION}`].map((query) => fingerprintOf(must(query))));
  assert.equal(prints.size, 10);
});

test('cursor: anything this runtime did not hand out is refused', () => {
  const query = must('sort=title');
  const good = encodeCursor(query, POSITIONS.title, MARK);
  const forged = (body: unknown): string => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8').toString('base64url');
  const q = fingerprintOf(query);
  const refused: [string, string][] = [
    ['empty', ''],
    ['not base64url', 'not a cursor!'],
    ['a NUL', '%00'],
    ['text that is not JSON', forged('hello')],
    ['JSON that is not an object', forged([q, 'a', ID])],
    ['null', forged('null')],
    ['no fingerprint', forged({ ...TAIL, p: ['a', ID] })],
    ['a fingerprint of another query', forged({ ...TAIL, q: '0123456789abcdef', p: ['a', ID] })],
    ['no position', forged({ ...TAIL, q })],
    ['a position that is not a list', forged({ ...TAIL, q, p: 'a' })],
    ['a position of the wrong length', forged({ ...TAIL, q, p: ['a'] })],
    ['a position too long', forged({ ...TAIL, q, p: ['a', ID, 'x'] })],
    ['a key that is not text', forged({ ...TAIL, q, p: [1, ID] })],
    ['a key too long', forged({ ...TAIL, q, p: ['k'.repeat(1001), ID] })],
    ['an ID that is not an ID', forged({ ...TAIL, q, p: ['a', '../x'] })],
    ['an ID in upper case', forged({ ...TAIL, q, p: ['a', ID.toUpperCase()] })],
    ['an ID with a suffix', forged({ ...TAIL, q, p: ['a', `${ID}x`] })],
    ['a cursor of another sort\'s shape', forged({ ...TAIL, q, p: ['2026-03-04T05:06:07.890Z', 'a', ID] })],
    ['bytes that are not UTF-8', Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url')],
    ['far too long', 'A'.repeat(9000)],
    ['no change mark', forged({ q, p: ['a', ID] })],
    ['a run that is not text', forged({ q, p: ['a', ID], r: 5, s: 1 })],
    ['a run with other characters', forged({ q, p: ['a', ID], r: 'a b', s: 1 })],
    ['a change number below 0', forged({ q, p: ['a', ID], r: 'run-0', s: -1 })],
    ['a change number that is not whole', forged({ q, p: ['a', ID], r: 'run-0', s: 1.5 })],
    ['a change number that is text', forged({ q, p: ['a', ID], r: 'run-0', s: '1' })],
  ];
  for (const [why, text] of refused) assert.equal(decodeCursor(query, text), null, why);
  assert.deepEqual(decodeCursor(query, good), { position: POSITIONS.title, mark: MARK }, 'the mark comes back as it went');

  // The shapes of the other sorts.
  const added = must('sort=added');
  const addedFp = fingerprintOf(added);
  for (const [why, p] of [
    ['a time that is not ISO', ['yesterday', ID]],
    ['a time without milliseconds', ['2026-03-04T05:06:07Z', ID]],
    ['a time with an offset', ['2026-03-04T05:06:07.890+01:00', ID]],
    ['a time that is a number', [1, ID]],
  ] as const) {
    assert.equal(decodeCursor(added, forged({ ...TAIL, q: addedFp, p })), null, why);
  }
  const author = must('sort=author');
  const authorFp = fingerprintOf(author);
  for (const [why, p] of [
    ['a missing flag of 2', [2, '', 'a', ID]],
    ['a missing flag that is text', ['0', '', 'a', ID]],
    ['a missing flag that is true', [true, '', 'a', ID]],
    ['an author key that is a number', [0, 5, 'a', ID]],
    ['no ID', [0, 'a', 'b', 'c']],
  ] as const) {
    assert.equal(decodeCursor(author, forged({ ...TAIL, q: authorFp, p })), null, why);
  }
  const opened = must('sort=last_opened');
  const openedFp = fingerprintOf(opened);
  for (const [why, p] of [
    ['an opened time that is not ISO', ['x', '2026-03-04T05:06:07.890Z', ID]],
    ['an added time that is null', [null, null, ID]],
    ['an added time that is missing', [null, undefined, ID]],
  ] as const) {
    assert.equal(decodeCursor(opened, forged({ ...TAIL, q: openedFp, p })), null, why);
  }
});

test('cursor: the longest places still fit in one cursor and one URL', () => {
  const query = must('sort=author');
  const key = 'ك'.repeat(500);
  const text = encodeCursor(query, { sort: 'author', missing: 0, authorKey: key, titleKey: key, id: ID }, MARK);
  assert.ok(text.length < 8192, `${text.length} characters`);
  assert.ok(decodeCursor(query, text));
  const wide = 'あ'.repeat(500);
  const wideText = encodeCursor(query, { sort: 'author', missing: 0, authorKey: wide, titleKey: wide, id: ID }, MARK);
  assert.ok(wideText.length < 8192, `${wideText.length} characters of three-byte text`);
  assert.ok(decodeCursor(query, wideText));
});

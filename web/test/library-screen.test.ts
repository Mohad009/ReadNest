// The library screen's pure parts (DES-0004, Behaviour 1 to 3 and 5; Interfaces; R-0012/3): the view and filters an address holds and
// the request they make, the pages the shelf appends, the `readnest-library` messages, the collection dialogs' words, and the
// client's list and collection requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiFailure, bookListPath, createApiClient } from '../src/features/api/client.ts';
import { checkCollectionName, collectionFailure } from '../src/features/library/collection-names.ts';
import type { LibraryBook } from '../src/features/library/format.ts';
import {
  CONTINUE_ROW,
  DEFAULT_SCREEN,
  addressOf,
  clearFilters,
  filtersActive,
  listQueryOf,
  parseAddress,
  viewAddress,
  type LibraryScreen,
} from '../src/features/library/library-address.ts';
import { LIBRARY_CHANNEL, parseLibraryChange } from '../src/features/library/library-sync.ts';
import { appendPage } from '../src/features/library/shelf-pages.ts';

const COLLECTION = '9f8e7d6c-1111-4222-8333-444455556666';
const parse = (query: string): LibraryScreen => parseAddress(new URLSearchParams(query));

test('the address holds the view: All Books is the default, a collection names its ID, and what means nothing is All Books', () => {
  assert.deepEqual(parse(''), DEFAULT_SCREEN);
  for (const view of ['continue', 'all', 'favorites', 'to_read', 'reading', 'finished']) assert.equal(parse(`view=${view}`).view, view);
  assert.deepEqual(parse(`view=collection&id=${COLLECTION}`), { ...DEFAULT_SCREEN, view: 'collection', collectionId: COLLECTION });
  assert.equal(parse('view=collection').view, 'all', 'a collection view without an ID is All Books');
  assert.equal(parse('view=shelf').view, 'all');
  assert.equal(parse(`view=favorites&id=${COLLECTION}`).collectionId, null, 'only a collection view has a collection');
});

test('the address holds the search and the filters, and they come back as they went in', () => {
  const screen = parse('view=favorites&q=%D9%82%D9%86%D8%AF%D9%8A%D9%84&format=epub&status=reading');
  assert.deepEqual(screen, { view: 'favorites', collectionId: null, search: 'قنديل', format: 'epub', status: 'reading' });
  assert.equal(addressOf(screen), '/?view=favorites&q=%D9%82%D9%86%D8%AF%D9%8A%D9%84&format=epub&status=reading');
  assert.equal(addressOf(DEFAULT_SCREEN), '/');
  assert.equal(addressOf({ ...DEFAULT_SCREEN, view: 'collection', collectionId: COLLECTION }), `/?view=collection&id=${COLLECTION}`);
  assert.equal(viewAddress('favorites'), '/?view=favorites');
  assert.equal(viewAddress('collection', COLLECTION), `/?view=collection&id=${COLLECTION}`);
  assert.equal(addressOf({ ...DEFAULT_SCREEN, search: '   ' }), '/', 'a search of spaces is no search');
  assert.deepEqual(parse('format=docx&status=lost'), DEFAULT_SCREEN, 'an unknown filter is no filter');
  assert.equal(parse(`q=${'a'.repeat(300)}`).search.length, 200, 'a search is at most 200 characters');
});

test('R-0015/2: a search is cut by code points, so a character at the cut is kept whole or dropped and the address and the list path still encode', () => {
  const emoji = '\u{1F600}';
  const screen = parse(new URLSearchParams({ q: 'a'.repeat(199) + emoji + 'b' }).toString());
  assert.equal([...screen.search].length, 200, 'a search is at most 200 code points');
  assert.equal(screen.search, 'a'.repeat(199) + emoji, 'the character at the cut is kept whole');
  assert.doesNotThrow(() => addressOf({ ...screen, format: 'epub' }));
  assert.doesNotThrow(() => bookListPath(null, listQueryOf(screen, 'added')));
  assert.equal(parse(new URLSearchParams({ q: 'a'.repeat(300) + emoji }).toString()).search, 'a'.repeat(200));
});

test('a status view is its status: the Status filter has nothing to add and is not kept in the address', () => {
  assert.equal(parse('view=to_read&status=finished').status, null);
  assert.equal(addressOf({ ...DEFAULT_SCREEN, view: 'reading', status: 'finished' }), '/?view=reading');
});

test('Clear filters keeps the view and removes the search and the filters', () => {
  const screen: LibraryScreen = { view: 'collection', collectionId: COLLECTION, search: 'x', format: 'pdf', status: 'finished' };
  assert.equal(filtersActive(screen), true);
  assert.equal(filtersActive(DEFAULT_SCREEN), false);
  assert.equal(filtersActive({ ...DEFAULT_SCREEN, search: '  ' }), false);
  assert.deepEqual(clearFilters(screen), { view: 'collection', collectionId: COLLECTION, search: '', format: null, status: null });
});

test('each screen asks for its books: the view, the collection, the search, the filters and the sort', () => {
  assert.deepEqual(listQueryOf(DEFAULT_SCREEN, 'added'), { sort: 'added' });
  assert.deepEqual(listQueryOf(DEFAULT_SCREEN, 'title'), { sort: 'title' });
  assert.deepEqual(listQueryOf({ ...DEFAULT_SCREEN, view: 'continue' }, 'title'), { view: 'continue' }, 'Continue Reading is most recently opened first whatever the saved sort');
  assert.deepEqual(listQueryOf({ ...DEFAULT_SCREEN, view: 'favorites' }, 'author'), { view: 'favorites', sort: 'author' });
  assert.deepEqual(listQueryOf({ ...DEFAULT_SCREEN, view: 'to_read' }, 'added'), { sort: 'added', status: 'to_read' });
  assert.deepEqual(listQueryOf({ ...DEFAULT_SCREEN, view: 'collection', collectionId: COLLECTION }, 'added'), { sort: 'added', collection: COLLECTION });
  assert.deepEqual(listQueryOf({ view: 'all', collectionId: null, search: '  lantern ', format: 'epub', status: 'reading' }, 'last_opened'), {
    sort: 'last_opened',
    q: 'lantern',
    format: 'epub',
    status: 'reading',
  });
  assert.deepEqual(CONTINUE_ROW, { view: 'continue', limit: 6 }, 'at most 6 Continue Reading books above the shelf');
});

test('the list request carries each parameter encoded and leaves out what is not set', () => {
  assert.equal(bookListPath(null), '/api/books');
  assert.equal(bookListPath(null, {}), '/api/books');
  assert.equal(bookListPath('a b'), '/api/books?cursor=a%20b');
  assert.equal(bookListPath(null, { view: 'continue', limit: 6 }), '/api/books?view=continue&limit=6');
  assert.equal(
    bookListPath('c1', { collection: COLLECTION, q: 'a&b c', format: 'pdf', status: 'to_read', sort: 'last_opened' }),
    `/api/books?collection=${COLLECTION}&q=a%26b%20c&format=pdf&status=to_read&sort=last_opened&cursor=c1`,
  );
  assert.equal(bookListPath(null, { q: '' }), '/api/books', 'an empty search is no search');
});

function book(id: string, title = id): LibraryBook {
  return {
    id,
    title,
    author: null,
    language: null,
    has_cover: false,
    direction_override: null,
    format: 'txt',
    state: 'ready',
    reading_status: 'to_read',
    favorite: false,
    revision: 0,
    collection_ids: [],
    content_hash: 'a'.repeat(64),
    added_at: '2026-10-01T00:00:00.000Z',
    last_opened_at: null,
    progress: null,
  };
}

test('R-0012/3: a page the shelf appends drops a book it already shows, keeps the order, and takes the new cursor', () => {
  const shown = { books: [book('a'), book('b'), book('c')], nextCursor: 'p2' };
  // `b` was edited between the two requests and the next page lists it once more.
  const next = appendPage(shown, { books: [book('b', 'b edited'), book('d'), book('d'), book('e')], nextCursor: 'p3' });
  assert.deepEqual(next.books.map((entry) => entry.id), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(next.books[1].title, 'b', 'the book already shown stays as it is');
  assert.equal(next.nextCursor, 'p3');
  assert.deepEqual(appendPage(shown, { books: [book('a')], nextCursor: null }), { books: shown.books, nextCursor: null });
  assert.deepEqual(shown.books.map((entry) => entry.id), ['a', 'b', 'c'], 'the pages shown are not changed');
});

test('the readnest-library channel carries {book_id, change} and nothing else', () => {
  assert.equal(LIBRARY_CHANNEL, 'readnest-library');
  assert.deepEqual(parseLibraryChange({ book_id: 'b1', change: 'deleted' }), { book_id: 'b1', change: 'deleted' });
  assert.deepEqual(parseLibraryChange({ change: 'updated', book_id: 'b1' }), { book_id: 'b1', change: 'updated' });
  assert.deepEqual(parseLibraryChange({ change: 'restored' }), { change: 'restored' }, 'a restore names no book (DES-0005, Interfaces)');
  for (const other of [null, 'b1', [], {}, { book_id: 'b1' }, { book_id: 'b1', change: 'moved' }, { book_id: '', change: 'updated' }, { book_id: 7, change: 'updated' }, { book_id: 'b1', change: 'updated', title: 'x' }, { change: 'deleted' }, { change: 'updated' }, { book_id: 'b1', change: 'restored' }]) {
    assert.equal(parseLibraryChange(other), null, JSON.stringify(other));
  }
});

test('a collection name is 1 to 100 characters after trimming', () => {
  assert.deepEqual(checkCollectionName('  Weekend  '), { name: 'Weekend' });
  assert.ok('problem' in checkCollectionName('   '));
  assert.deepEqual(checkCollectionName('x'.repeat(100)), { name: 'x'.repeat(100) });
  assert.ok('problem' in checkCollectionName('x'.repeat(101)));
  assert.deepEqual(checkCollectionName('ق'.repeat(100)), { name: 'ق'.repeat(100) }, 'characters are counted, not bytes');
});

test('a refused collection change says what to do, and only a change that got no answer is one to retry', () => {
  assert.equal(collectionFailure(new ApiFailure('runtime_stopped', 0, null)).retry, true);
  assert.equal(collectionFailure(new ApiFailure('http', 503, null)).retry, true);
  for (const [status, code] of [[409, 'name_taken'], [422, 'limit_reached'], [422, 'invalid_text']] as const) {
    const said = collectionFailure(new ApiFailure('http', status, code));
    assert.equal(said.retry, false, code);
    assert.ok(said.message.length > 0 && !/\b4\d\d\b/.test(said.message), code);
  }
  assert.match(collectionFailure(new ApiFailure('http', 409, 'name_taken')).message, /already have a collection/);
});

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

test('the client lists collections and sends a create, rename and delete as the API takes them', async () => {
  const seen: { path: string; init: RequestInit | undefined }[] = [];
  const collection = { id: COLLECTION, name: 'Weekend', revision: 0, book_count: 2 };
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    if (init?.method === 'DELETE') return jsonResponse(200, { data: { id: COLLECTION }, meta: { request_id: 'r' } });
    return jsonResponse(init?.method === 'POST' ? 201 : 200, { data: init?.method === undefined ? [collection] : collection, meta: { request_id: 'r' } });
  });
  assert.deepEqual(await api.listCollections(), [collection]);
  assert.equal(seen[0].path, '/api/collections');
  assert.deepEqual(await api.createCollection({ operation_id: 'o1', name: 'Weekend' }), collection);
  assert.equal(seen[1].init?.method, 'POST');
  assert.deepEqual(JSON.parse(seen[1].init?.body as string), { operation_id: 'o1', name: 'Weekend' });
  assert.deepEqual(seen[1].init?.headers, { 'Content-Type': 'application/json' });
  await api.renameCollection(COLLECTION, { operation_id: 'o2', expected_revision: 0, name: 'Renamed' });
  assert.equal(seen[2].path, `/api/collections/${COLLECTION}`);
  assert.equal(seen[2].init?.method, 'PATCH');
  assert.deepEqual(JSON.parse(seen[2].init?.body as string), { operation_id: 'o2', expected_revision: 0, name: 'Renamed' });
  assert.deepEqual(await api.deleteCollection(COLLECTION, { operation_id: 'o3', expected_revision: 1 }), { id: COLLECTION });
  assert.equal(seen[3].init?.method, 'DELETE');
  assert.deepEqual(JSON.parse(seen[3].init?.body as string), { operation_id: 'o3', expected_revision: 1 });
});

test('a rename or delete on a stale revision is a conflict that carries the collection as it is now', async () => {
  const current = { id: COLLECTION, name: 'Other', revision: 3, book_count: 1 };
  const api = createApiClient(async () => jsonResponse(409, { error: { code: 'revision_conflict', message: 'm' }, data: { current }, request_id: 'r' }));
  await assert.rejects(api.renameCollection(COLLECTION, { operation_id: 'o', expected_revision: 0, name: 'x' }), (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.equal(error.kind, 'conflict');
    assert.deepEqual(error.current, current);
    return true;
  });
});

test('a tab hears the other tabs of the origin and never its own announcement', async () => {
  const { createLibrarySync } = await import('../src/features/library/library-sync.ts');
  const editing = createLibrarySync();
  const library = createLibrarySync();
  const own: unknown[] = [];
  const heard: unknown[] = [];
  const stopEditing = editing.subscribe((change) => own.push(change));
  const stopLibrary = library.subscribe((change) => heard.push(change));
  editing.announce({ book_id: 'b1', change: 'updated' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  stopEditing();
  stopLibrary();
  assert.deepEqual(heard, [{ book_id: 'b1', change: 'updated' }], 'the library tab heard the edit');
  assert.deepEqual(own, [], 'the tab that announced did not hear itself');
});

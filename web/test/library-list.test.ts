// GET /api/books (DES-0004: Behaviour 1 to 3; Interfaces; invariant I22; Verification): the views, the filters, the search, the four sorts
// and their cursors, checked against a plain model of the same rules over seeded books; the cursors across edits made between pages;
// the refusals; the query plans; and the 1,000-book measure that DES-0004 sets ("p95 below 3 seconds", "the query plans use the indexes").
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import type { ApiError, ApiSuccess, BookFormat, BookProgress, BookSummary, LibrarySort, ReadingStatus } from '../src/lib/contracts.ts';
import type { DatabaseSync } from '../src/lib/local/database.ts';
import { BOOK_COLUMNS, createLibrary } from '../src/lib/local/library.ts';
import { listStatement } from '../src/lib/local/library-list.ts';
import { DEFAULT_QUERY, parseLibraryQuery, type LibraryQuery } from '../src/lib/local/library-query.ts';
import { bookKeys } from '../src/lib/local/library-search.ts';
import * as booksRoute from '../app/api/books/route.ts';
import { makeHarness, PROFILE, type Harness } from './helpers/library.ts';
import { get, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-library-list-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `l${(sequence += 1)}`, { install: true });

const queryOf = (params: string): LibraryQuery => {
  const query = parseLibraryQuery(new URLSearchParams(params));
  assert.ok(query, `${params} is a query`);
  return query;
};

type Seed = {
  id: string;
  format: BookFormat;
  title: string;
  author: string | null;
  editedTitle?: string | null;
  editedAuthor?: string | null;
  status: ReadingStatus;
  favorite: boolean;
  addedAt: string;
  lastOpenedAt: string | null;
  state: string;
};

const collectionIdOf = (n: number): string => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-0000000000c0`;
const idOf = (n: number): string => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const timeOf = (n: number): string => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

/** Inserts the books as rows with their keys, as a ready import and an edit would leave them. */
function insertSeeds(db: DatabaseSync, seeds: Seed[]): void {
  const insert = db.prepare(
    `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, source_author, edited_author, state,
       reading_status, favorite, text_length, added_at, last_opened_at, title_key, author_key)
     VALUES (?, ?, ?, ?, 3, 'a.txt', ?, ?, ?, ?, ?, ?, ?, 3, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    for (const seed of seeds) {
      const keys = bookKeys({ source_title: seed.title, edited_title: seed.editedTitle ?? null, source_author: seed.author, edited_author: seed.editedAuthor ?? null });
      insert.run(seed.id, PROFILE, seed.format, seed.id.replace(/-/g, '').padEnd(64, '0'), seed.title, seed.editedTitle ?? null, seed.author, seed.editedAuthor ?? null, seed.state, seed.status, seed.favorite ? 1 : 0, seed.addedAt, seed.lastOpenedAt, keys.title_key, keys.author_key);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// A deterministic mix: repeated and tied titles, Arabic titles with marks and tatweel, no author, an emptied author, equal times.
const WORDS = ['Quiet', 'Tide', 'Lantern', 'Walk', 'Salt', 'Road', 'River', 'Notebook', 'Garden', 'Winter', 'Atlas', 'Harbour', 'Letters', 'Orchard'];
const ARABIC = ['كِتَاب', 'كتاب', 'قـنديل', 'رُحْلَة', 'مكتبة'];
const AUTHORS = ['Anders Vale', 'Mira Quill', 'ReadNest Fixture Authors', 'Zoe Ash', 'نجيب محفوظ', 'anders vale', null, null, ''];

function makeSeeds(count: number, state = 'ready'): Seed[] {
  let random = 12345;
  const next = (n: number): number => (random = (random * 1103515245 + 12345) % 2147483648) % n;
  const seeds: Seed[] = [];
  for (let n = 1; n <= count; n += 1) {
    const title = next(5) === 0 ? ARABIC[next(ARABIC.length)]! : `${WORDS[next(WORDS.length)]} ${WORDS[next(WORDS.length)]}`;
    const author = AUTHORS[next(AUTHORS.length)]!;
    const opened = next(10) < 6;
    const added = n - (next(6) === 0 ? 1 : 0); // some books share their time
    seeds.push({
      id: idOf(n),
      format: (['txt', 'epub', 'pdf'] as const)[next(3)]!,
      title,
      author,
      editedTitle: next(9) === 0 ? `Edited ${WORDS[next(WORDS.length)]}` : null,
      editedAuthor: next(11) === 0 ? 'Edited Author' : next(17) === 0 ? '' : null,
      status: (['to_read', 'reading', 'finished'] as const)[next(3)]!,
      favorite: next(4) === 0,
      addedAt: timeOf(added),
      lastOpenedAt: opened ? timeOf(1000 + next(40)) : null,
      state: next(20) === 0 ? 'failed' : state,
    });
  }
  return seeds;
}

const utf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const byId = (a: Seed, b: Seed): number => utf8(a.id, b.id);

/** What the rules of DES-0004 say a query lists, worked out the plain way. `members` are the books of the collection asked for. */
function expectedIds(seeds: Seed[], query: LibraryQuery, members: Set<string>): string[] {
  const keyed = seeds
    .filter((seed) => seed.state === 'ready')
    .map((seed) => ({ seed, keys: bookKeys({ source_title: seed.title, edited_title: seed.editedTitle ?? null, source_author: seed.author, edited_author: seed.editedAuthor ?? null }) }))
    .filter(({ seed, keys }) => {
      if (query.view === 'continue' && (seed.lastOpenedAt === null || seed.status === 'finished')) return false;
      if (query.view === 'favorites' && !seed.favorite) return false;
      if (query.collection !== null && !members.has(seed.id)) return false;
      if (query.format !== null && seed.format !== query.format) return false;
      if (query.status !== null && seed.status !== query.status) return false;
      return query.search === '' || keys.title_key.includes(query.search) || keys.author_key.includes(query.search);
    });
  const order = (a: (typeof keyed)[number], b: (typeof keyed)[number]): number => {
    switch (query.sort) {
      case 'added':
        return utf8(b.seed.addedAt, a.seed.addedAt) || utf8(b.seed.id, a.seed.id);
      case 'title':
        return utf8(a.keys.title_key, b.keys.title_key) || byId(a.seed, b.seed);
      case 'author':
        return Number(a.keys.author_key === '') - Number(b.keys.author_key === '') || utf8(a.keys.author_key, b.keys.author_key) || utf8(a.keys.title_key, b.keys.title_key) || byId(a.seed, b.seed);
      case 'last_opened': {
        const [x, y] = [a.seed.lastOpenedAt, b.seed.lastOpenedAt];
        if ((x === null) !== (y === null)) return x === null ? 1 : -1;
        return (x !== null && y !== null ? utf8(y, x) : 0) || utf8(b.seed.addedAt, a.seed.addedAt) || utf8(b.seed.id, a.seed.id);
      }
    }
  };
  return keyed.sort(order).map(({ seed }) => seed.id);
}

function listAll(h: Harness, query: LibraryQuery, limit: number): { ids: string[]; sizes: number[] } {
  const ids: string[] = [];
  const sizes: number[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 500; page += 1) {
    const answer = h.library.list(query, limit, cursor);
    assert.equal(answer.kind, 'page', JSON.stringify(answer));
    if (answer.kind !== 'page') return { ids, sizes };
    ids.push(...answer.books.map((book) => book.id));
    sizes.push(answer.books.length);
    if (answer.nextCursor === null) return { ids, sizes };
    cursor = answer.nextCursor;
  }
  assert.fail('the cursor never ended');
}

function makeCollection(h: Harness, name: string, members: string[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const created = h.collections.create({ operation_id: `list-col-${slug}-0001`, name });
  assert.equal(created.kind, 'saved');
  if (created.kind !== 'saved') throw new Error('unreachable');
  for (const [n, member] of members.entries()) assert.equal(h.collections.setMember(created.data.id, member, true, { operation_id: `list-mem-${slug}-${String(n).padStart(5, '0')}` }).kind, 'saved');
  return created.data.id;
}

test('list: every view, filter, search and sort, paged at three sizes, is what the rules say, for books of every state', () => {
  const h = harness();
  const seeds = makeSeeds(70);
  insertSeeds(h.db, seeds);
  const ready = seeds.filter((seed) => seed.state === 'ready');
  assert.ok(ready.length > 55 && ready.length < 70, 'some seeded books are not ready');
  const members = new Set(ready.filter((_, n) => n % 3 === 0).map((seed) => seed.id));
  const collection = makeCollection(h, 'Shelf', [...members]);
  // A book that is not ready can be in a collection (a state change after it was added) and is still not listed.
  const failedMember = seeds.find((seed) => seed.state !== 'ready');
  assert.ok(failedMember);
  h.db.prepare('INSERT INTO collection_books (collection_id, book_id, added_at) VALUES (?, ?, ?)').run(collection, failedMember.id, timeOf(0));

  let checked = 0;
  let nonEmpty = 0;
  for (const view of ['all', 'continue', 'favorites']) {
    for (const sort of ['added', 'title', 'author', 'last_opened'] as const) {
      for (const filter of ['', 'format=epub', 'status=reading', 'format=txt&status=to_read', `collection=${collection}`, `collection=${collection}&format=pdf`]) {
        for (const q of ['', 'the', 'quiet', 'ANDERS', 'edited', 'كتاب', 'zzz-none']) {
          const query = queryOf(`view=${view}&sort=${sort}&${filter}&q=${encodeURIComponent(q)}`);
          const want = expectedIds(seeds, query, members);
          const label = `${view} ${sort} ${filter} q=${q}`;
          assert.deepEqual(h.library.listReady(1).books.length, 1);
          const whole = listAll(h, query, 100);
          assert.deepEqual(whole.ids, want, label);
          for (const limit of [1, 7]) {
            const paged = listAll(h, query, limit);
            assert.deepEqual(paged.ids, want, `${label} at ${limit} a page`);
            assert.ok(paged.sizes.slice(0, -1).every((size) => size === limit), `${label}: every page but the last is full`);
          }
          checked += 1;
          if (want.length > 0) nonEmpty += 1;
        }
      }
    }
  }
  assert.equal(checked, 504);
  assert.ok(nonEmpty > 250, `${nonEmpty} of the ${checked} queries have results`);
  return h.close();
});

test('list: only ready books are listed or counted, in every view and collection (I22)', async () => {
  const h = harness();
  const seeds = makeSeeds(24, 'ready').map((seed, n): Seed => ({ ...seed, state: ['ready', 'validating', 'processing', 'failed', 'canceled', 'deleting'][n % 6]!, lastOpenedAt: timeOf(2000 + n), status: 'reading', favorite: true }));
  insertSeeds(h.db, seeds);
  const ready = seeds.filter((seed) => seed.state === 'ready').map((seed) => seed.id);
  const collection = makeCollection(h, 'All', ready);
  for (const seed of seeds) if (seed.state !== 'ready') h.db.prepare('INSERT INTO collection_books (collection_id, book_id, added_at) VALUES (?, ?, ?)').run(collection, seed.id, timeOf(0));
  for (const params of ['', 'view=continue', 'view=favorites', `collection=${collection}`, 'sort=title', 'sort=author', 'sort=last_opened', 'status=reading', 'q=a']) {
    const ids = listAll(h, queryOf(params), 5).ids;
    assert.ok(ids.every((id) => ready.includes(id)), `${params}: ready books only`);
    if (params !== 'q=a') assert.equal(new Set(ids).size, ready.length, `${params}: every ready book`);
  }
  const counted = h.collections.list();
  assert.equal(counted.find((entry) => entry.id === collection)?.book_count, ready.length, 'the collection counts its ready books');
  return h.close();
});

test('list: a book with no author sorts last under Author, a book never opened last under Last opened, and ties end at the ID', () => {
  const h = harness();
  const base: Omit<Seed, 'id' | 'title' | 'author' | 'addedAt' | 'lastOpenedAt'> = { format: 'txt', status: 'reading', favorite: false, state: 'ready' };
  insertSeeds(h.db, [
    { ...base, id: idOf(1), title: 'Same', author: null, addedAt: timeOf(1), lastOpenedAt: null },
    { ...base, id: idOf(2), title: 'Same', author: 'Bea', addedAt: timeOf(1), lastOpenedAt: timeOf(50) },
    { ...base, id: idOf(3), title: 'Same', author: 'Ann', addedAt: timeOf(1), lastOpenedAt: timeOf(60) },
    { ...base, id: idOf(4), title: 'Other', author: '', addedAt: timeOf(2), lastOpenedAt: null },
    { ...base, id: idOf(5), title: 'Same', author: 'bea', addedAt: timeOf(1), lastOpenedAt: timeOf(50) },
  ]);
  const order = (params: string): number[] => listAll(h, queryOf(params), 2).ids.map((id) => parseInt(id.slice(0, 8), 16));
  assert.deepEqual(order('sort=author'), [3, 2, 5, 4, 1], 'Ann, then Bea and bea (one key, by title then ID), then the two books with no author by title: Other, Same');
  assert.deepEqual(order('sort=last_opened'), [3, 5, 2, 4, 1], 'opened: latest first, a tie by added time and then the larger ID; never opened: newest added first');
  assert.deepEqual(order('sort=title'), [4, 1, 2, 3, 5], 'by title, then ID');
  assert.deepEqual(order('sort=added'), [4, 5, 3, 2, 1], 'newest added first, a tie by the larger ID');
  return h.close();
});

test('list: a book edited between two pages is never missing and no other book repeats, on every sort', () => {
  const h = harness();
  const seeds = makeSeeds(40).map((seed): Seed => ({ ...seed, state: 'ready' }));
  insertSeeds(h.db, seeds);
  let counter = 0;
  for (const sort of ['added', 'title', 'author', 'last_opened'] as const) {
    const query = queryOf(`sort=${sort}`);
    const before = listAll(h, query, 100).ids;
    const seen: string[] = [];
    let cursor: string | null = null;
    let moved = '';
    for (let page = 1; page < 100; page += 1) {
      const answer = h.library.list(query, 6, cursor);
      assert.equal(answer.kind, 'page');
      if (answer.kind !== 'page') return h.close();
      seen.push(...answer.books.map((book) => book.id));
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
      if (page === 2) {
        // The last book shown is changed in every field a sort reads; a book not yet shown is favourited (no sort reads that).
        moved = answer.books.at(-1)!.id;
        counter += 1;
        const current = h.library.getBook(moved)!;
        const edited = h.bookEdits.update(moved, { operation_id: `list-edit-${sort}-${counter}`.padEnd(16, '0'), expected_revision: current.revision, title: `Zz moved ${counter}`, author: `Zz moved ${counter}` });
        assert.equal(edited.kind, 'saved', JSON.stringify(edited));
        h.db.prepare('UPDATE books SET last_opened_at = ? WHERE id = ?').run(timeOf(5000 + counter), moved);
        const later = before[before.length - 1]!;
        const laterBook = h.library.getBook(later)!;
        assert.equal(h.bookEdits.update(later, { operation_id: `list-fav-${sort}-${counter}`.padEnd(16, '0'), expected_revision: laterBook.revision, favorite: !laterBook.favorite }).kind, 'saved');
      }
    }
    const times = new Map<string, number>();
    for (const id of seen) times.set(id, (times.get(id) ?? 0) + 1);
    for (const id of before) {
      const n = times.get(id) ?? 0;
      if (id === moved) assert.ok(n >= 1 && n <= 2, `${sort}: the edited book is listed once or twice (${n})`);
      else assert.equal(n, 1, `${sort}: ${id} is listed once (${n})`);
    }
    assert.equal(seen.length, before.length + (times.get(moved) === 2 ? 1 : 0), `${sort}: nothing else is listed`);
  }
  return h.close();
});

test('list: a book not yet shown that a change puts where the pages already went is still listed, on title and last-opened sorts', () => {
  const h = harness();
  const base = { format: 'epub', author: 'Anders Vale', status: 'reading', favorite: false, state: 'ready' } as const;
  const names = ['Apple', 'Banana', 'Cherry', 'Date', 'Elder', 'Fig'];
  insertSeeds(h.db, names.map((title, i): Seed => ({ ...base, id: idOf(i + 1), title, addedAt: timeOf(i + 1), lastOpenedAt: timeOf(100 - i) })));
  const pagesOf = (query: LibraryQuery, change: () => void): string[] => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 1; page < 20; page += 1) {
      const answer = h.library.list(query, 3, cursor);
      assert.equal(answer.kind, 'page', JSON.stringify(answer));
      if (answer.kind !== 'page') break;
      seen.push(...answer.books.map((book) => book.title));
      if (page === 1) change();
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    return seen;
  };
  // By title: after page 1 (Apple, Banana, Cherry), Fig is renamed Aardvark, before every book shown.
  const fig = idOf(6);
  const byTitle = pagesOf(queryOf('sort=title'), () => {
    const book = h.library.getBook(fig)!;
    assert.equal(h.bookEdits.update(fig, { operation_id: 'list-miss-title-01', expected_revision: book.revision, title: 'Aardvark' }).kind, 'saved');
  });
  assert.deepEqual([...byTitle].sort(), ['Aardvark', 'Apple', 'Banana', 'Cherry', 'Date', 'Elder'], `by title every book is listed once (${byTitle.join(', ')})`);
  // Last opened first: after page 1, a book not yet shown is opened (in another tab), so it goes to the top.
  const elder = idOf(5);
  const byOpened = pagesOf(queryOf('sort=last_opened'), () => {
    h.db.prepare('UPDATE books SET last_opened_at = ? WHERE id = ?').run(timeOf(500), elder);
  });
  assert.deepEqual([...byOpened].sort(), ['Aardvark', 'Apple', 'Banana', 'Cherry', 'Date', 'Elder'], `last opened: every book is listed once (${byOpened.join(', ')})`);
  return h.close();
});

test('list: a cursor from another run of the runtime is refused, so the list starts again', () => {
  const h = harness();
  insertSeeds(h.db, makeSeeds(8).map((seed): Seed => ({ ...seed, state: 'ready' })));
  const query = queryOf('sort=title');
  const first = h.library.list(query, 3, null);
  assert.equal(first.kind, 'page');
  if (first.kind !== 'page' || first.nextCursor === null) return h.close();
  assert.equal(h.library.list(query, 3, first.nextCursor).kind, 'page', 'this run continues its own cursor');
  const restarted = createLibrary(h.db, PROFILE, h.prepared);
  assert.deepEqual(restarted.list(query, 3, first.nextCursor), { kind: 'refused', status: 422, code: 'invalid_cursor' });
  return h.close();
});

test('list: the search follows the title and author shown, ignoring case, Arabic diacritics and tatweel', async () => {
  const h = harness();
  const base = { format: 'epub', status: 'reading', favorite: false, state: 'ready', lastOpenedAt: null } as const;
  insertSeeds(h.db, [
    { ...base, id: idOf(1), title: 'The Lantern Walk', author: 'ReadNest Fixture Authors', addedAt: timeOf(1) },
    { ...base, id: idOf(2), title: 'قِنْدَيل المدينة', author: 'نَجِيب', addedAt: timeOf(2) },
    { ...base, id: idOf(3), title: 'The Salt Road', author: 'Anders Vale', addedAt: timeOf(3) },
  ]);
  const search = (q: string): number[] => listAll(h, queryOf(`q=${encodeURIComponent(q)}`), 10).ids.map((id) => parseInt(id.slice(0, 8), 16)).sort();
  assert.deepEqual(search('lantern'), [1]);
  assert.deepEqual(search('SALT road'), [3]);
  assert.deepEqual(search('anders'), [3]);
  assert.deepEqual(search('قنديل'), [2], 'a title typed without its diacritics');
  assert.deepEqual(search('قـنديل'), [2], 'a title typed with tatweel');
  assert.deepEqual(search('نجيب'), [2], 'an author typed without diacritics');
  assert.deepEqual(search('the'), [1, 3]);
  assert.deepEqual(search('  the   LANTERN\t'), [1], 'white space is one space');
  assert.deepEqual(search('%'), [], 'a percent sign is a character, not a pattern');
  assert.deepEqual(search('_'), []);
  assert.deepEqual(search(`'; DROP TABLE books; --`), []);
  // Edited text is what is shown, so it is what matches; the replaced text no longer does.
  const edited = h.bookEdits.update(idOf(1), { operation_id: 'list-search-edit-001', expected_revision: 0, title: 'Harbour Stroll', author: '' });
  assert.equal(edited.kind, 'saved');
  assert.deepEqual(search('harbour'), [1]);
  assert.deepEqual(search('lantern'), []);
  assert.deepEqual(search('fixture'), [], 'a cleared author no longer matches');
  const back = h.bookEdits.update(idOf(1), { operation_id: 'list-search-edit-002', expected_revision: 1, title: null, author: null });
  assert.equal(back.kind, 'saved');
  assert.deepEqual(search('lantern'), [1]);
  assert.deepEqual(search('fixture'), [1]);
  assert.deepEqual(search('harbour'), []);
  return h.close();
});

test('list: a cursor of another query is invalid_cursor, a collection that is not there is not_found, and the limit is held to 1 and 100', () => {
  const h = harness();
  insertSeeds(h.db, makeSeeds(30).map((seed): Seed => ({ ...seed, state: 'ready' })));
  const title = queryOf('sort=title');
  const first = h.library.list(title, 5, null);
  assert.equal(first.kind, 'page');
  if (first.kind !== 'page' || first.nextCursor === null) throw new Error('a second page was expected');
  assert.equal(h.library.list(title, 5, first.nextCursor).kind, 'page');
  for (const other of ['sort=added', 'sort=title&format=epub', 'sort=title&q=a', 'sort=title&view=favorites', 'sort=title&status=reading', 'sort=author']) {
    assert.deepEqual(h.library.list(queryOf(other), 5, first.nextCursor), { kind: 'refused', status: 422, code: 'invalid_cursor' }, other);
  }
  assert.deepEqual(h.library.list(title, 5, 'garbage'), { kind: 'refused', status: 422, code: 'invalid_cursor' });
  assert.deepEqual(h.library.list(title, 5, ''), { kind: 'refused', status: 422, code: 'invalid_cursor' });
  const gone = '12345678-1234-4234-8234-123456789012';
  assert.deepEqual(h.library.list(queryOf(`collection=${gone}`), 5, null), { kind: 'refused', status: 404, code: 'not_found' });
  const collection = makeCollection(h, 'Soon gone', []);
  const emptyPage = h.library.list(queryOf(`collection=${collection}`), 5, null);
  assert.deepEqual(emptyPage, { kind: 'page', books: [], nextCursor: null }, 'an empty collection is an empty list');
  const removed = h.collections.remove(collection, { operation_id: 'list-remove-0001', expected_revision: 1 });
  assert.equal(removed.kind, 'saved');
  assert.deepEqual(h.library.list(queryOf(`collection=${collection}`), 5, null), { kind: 'refused', status: 404, code: 'not_found' }, 'a deleted collection');
  const sizes = [0, 1, 99, 100, 101, 5000].map((limit) => (h.library.list(DEFAULT_QUERY, limit, null) as { books: unknown[] }).books.length);
  assert.deepEqual(sizes, [1, 1, 30, 30, 30, 30], 'the thirty books of the library, from 1 up');
  return h.close();
});

test('GET /api/books: parameters in the envelope, 422 for unknown values, invalid_cursor and a missing collection', async () => {
  const h = harness();
  const seeds = makeSeeds(40).map((seed): Seed => ({ ...seed, state: 'ready' }));
  insertSeeds(h.db, seeds);
  const call = (query: string) => booksRoute.GET(get(`${ORIGIN}/api/books${query}`));
  const page = async (query: string) => json<ApiSuccess<BookSummary<BookProgress>[], { next_cursor: string | null }>>(await call(query));

  const first = await page('?sort=title&format=epub&limit=4');
  assert.equal(first.data.length, 4);
  assert.ok(first.data.every((book) => book.format === 'epub'));
  assert.ok(first.meta.next_cursor);
  for (const key of ['id', 'title', 'author', 'format', 'reading_status', 'favorite', 'revision', 'collection_ids', 'progress', 'added_at', 'last_opened_at']) assert.ok(key in first.data[0]!, key);
  const second = await page(`?sort=title&format=epub&limit=4&cursor=${first.meta.next_cursor}`);
  assert.ok(second.data.every((book) => !first.data.some((seen) => seen.id === book.id)), 'the second page continues the first');

  for (const query of ['?view=nonsense', '?status=done', '?format=docx', '?sort=size', '?sort=title&sort=added', `?q=${'q'.repeat(201)}`, '?collection=nope']) {
    const response = await call(query);
    assert.equal(response.status, 422, query);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_request', query);
  }
  assert.equal((await call(`?q=${'q'.repeat(200)}`)).status, 200);
  for (const other of ['&sort=added', '&sort=title&format=pdf', '&sort=title&q=a']) {
    const response = await call(`?cursor=${first.meta.next_cursor}${other}`);
    assert.equal(response.status, 422, other);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_cursor', other);
  }
  const missing = await call('?collection=12345678-1234-4234-8234-123456789012');
  assert.equal(missing.status, 404);
  assert.equal((await json<ApiError>(missing)).error.code, 'not_found');
  assert.equal((await call('?limit=0')).status, 400, 'a limit that is not 1 or more is as it was');
  return h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Query plans and the 1,000-book measure (DES-0004, Verification and acceptance evidence)
// ---------------------------------------------------------------------------------------------------------------

const SORT_INDEX: Record<LibrarySort, string> = { added: 'books_profile_added', title: 'books_ready_title', author: 'books_ready_author', last_opened: 'books_ready_opened' };

function planOf(db: DatabaseSync, query: LibraryQuery, position: Parameters<typeof listStatement>[3]): string[] {
  const { sql, values } = listStatement(BOOK_COLUMNS, PROFILE, query, position, 31);
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]).map((row) => row.detail);
}

/** The cursor position after the 30th book of `query`, to plan and time a page that is not the first. */
function positionAfter(h: Harness, query: LibraryQuery, pages: number) {
  let cursor: string | null = null;
  let last: BookSummary<BookProgress> | undefined;
  for (let page = 0; page < pages; page += 1) {
    const answer = h.library.list(query, 30, cursor);
    if (answer.kind !== 'page') throw new Error('a page was expected');
    last = answer.books.at(-1);
    cursor = answer.nextCursor;
    if (cursor === null) break;
  }
  return { cursor, last };
}

test('plans: every sort reads the index made for it, with no sorting step, with and without a cursor, a search, a filter or a collection', (t: TestContext) => {
  const h = harness();
  insertSeeds(h.db, makeSeeds(300).map((seed): Seed => ({ ...seed, state: 'ready' })));
  const collection = makeCollection(h, 'Shelf', [idOf(1), idOf(2), idOf(3)]);
  for (const sort of ['added', 'title', 'author', 'last_opened'] as const) {
    for (const extra of ['', '&q=the', '&format=epub&status=reading', '&q=the&format=epub', '&view=favorites', '&view=continue', `&collection=${collection}`, `&collection=${collection}&q=the&view=favorites`]) {
      const query = queryOf(`sort=${sort}${extra}`);
      const plans = [planOf(h.db, query, null)];
      // A place in the middle of the list, as the cursor of a later page.
      const { cursor } = positionAfter(h, query, 2);
      if (cursor !== null) {
        const decoded = (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { p: (string | number | null)[] }).p;
        const position = {
          added: { sort: 'added' as const, addedAt: String(decoded[0]), id: String(decoded[1]) },
          title: { sort: 'title' as const, titleKey: String(decoded[0]), id: String(decoded[1]) },
          author: { sort: 'author' as const, missing: decoded[0] as 0 | 1, authorKey: String(decoded[1]), titleKey: String(decoded[2]), id: String(decoded[3]) },
          last_opened: { sort: 'last_opened' as const, lastOpenedAt: decoded[0] as string | null, addedAt: String(decoded[1]), id: String(decoded[2]) },
        }[sort];
        plans.push(planOf(h.db, query, position));
      }
      for (const plan of plans) {
        const text = plan.join(' | ');
        assert.match(text, new RegExp(`SEARCH books USING INDEX ${SORT_INDEX[sort]}\\b`), `${sort}${extra}: ${text}`);
        assert.doesNotMatch(text, /TEMP B-TREE|SCAN books/, `${sort}${extra}: no sorting step and no table scan: ${text}`);
        if (extra.includes('collection=')) assert.match(text, /collection_books USING (COVERING )?INDEX|SEARCH collection_books|EXISTS/, `${sort}${extra}: the membership is looked up by its key: ${text}`);
      }
    }
  }
  t.diagnostic('plans: each sort uses its index (books_profile_added, books_ready_title, books_ready_author, books_ready_opened); no temp b-tree, no table scan');
  return h.close();
});

/** 1,000 ready books of mixed language, format, status and history, in 25 collections. */
function seedThousand(h: Harness): Seed[] {
  const seeds = makeSeeds(1000).map((seed): Seed => ({ ...seed, state: 'ready' }));
  insertSeeds(h.db, seeds);
  const insert = h.db.prepare('INSERT INTO collections (id, profile_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
  const member = h.db.prepare('INSERT INTO collection_books (collection_id, book_id, added_at) VALUES (?, ?, ?)');
  h.db.exec('BEGIN');
  for (let c = 1; c <= 25; c += 1) insert.run(collectionIdOf(c), PROFILE, `Collection ${c}`, `collection ${c}`, timeOf(0), timeOf(0));
  seeds.forEach((seed, n) => {
    for (let c = 1; c <= 25; c += 1) if ((n + c) % 9 === 0) member.run(collectionIdOf(c), seed.id, timeOf(0));
  });
  h.db.exec('COMMIT');
  return seeds;
}

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;

test('measure: 1,000 books, each sort with and without a search and a filter, p95 below 3 seconds, every plan on its index', (t: TestContext) => {
  const h = harness();
  const seeds = seedThousand(h);
  assert.equal(h.library.listReady(100).books.length, 100);
  assert.ok(expectedIds(seeds, DEFAULT_QUERY, new Set()).length > 900, 'about a thousand of them are ready');
  const collection = collectionIdOf(1);

  const variants: [string, string][] = [
    ['plain', ''],
    ['search', '&q=the'],
    ['search, long', '&q=quiet%20tide'],
    ['filter', '&format=epub&status=reading'],
    ['search and filter', '&q=the&format=epub&status=reading'],
    ['favorites', '&view=favorites'],
    ['continue', '&view=continue'],
    ['collection', `&collection=${collection}`],
    ['collection, search and filter', `&collection=${collection}&q=a&format=txt`],
  ];
  const REPEATS = 8;
  const all: number[] = [];
  const lines: string[] = [];
  for (const sort of ['title', 'author', 'last_opened', 'added'] as const) {
    const samples: number[] = [];
    for (const [name, extra] of variants) {
      const query = queryOf(`sort=${sort}${extra}`);
      const deep = positionAfter(h, query, 6); // the seventh page, 180 books in
      for (const cursor of [null, deep.cursor]) {
        for (let n = 0; n < REPEATS; n += 1) {
          const start = performance.now();
          const answer = h.library.list(query, 30, cursor);
          const body = answer.kind === 'page' ? JSON.stringify(answer.books) : '';
          samples.push(performance.now() - start);
          assert.equal(answer.kind, 'page', `${sort} ${name}`);
          assert.ok(body.length > 0 || cursor !== null || name !== 'plain');
        }
      }
      const plan = planOf(h.db, query, null).join(' | ');
      assert.match(plan, new RegExp(`USING INDEX ${SORT_INDEX[sort]}\\b`), `${sort} ${name}: ${plan}`);
      assert.doesNotMatch(plan, /TEMP B-TREE|SCAN books/, `${sort} ${name}: ${plan}`);
    }
    samples.sort((a, b) => a - b);
    all.push(...samples);
    lines.push(`sort=${sort}: ${samples.length} requests, p50 ${percentile(samples, 0.5).toFixed(2)} ms, p95 ${percentile(samples, 0.95).toFixed(2)} ms, max ${samples.at(-1)!.toFixed(2)} ms`);
  }
  all.sort((a, b) => a - b);
  const p95 = percentile(all, 0.95);
  lines.push(`all: ${all.length} requests, p50 ${percentile(all, 0.5).toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${all.at(-1)!.toFixed(2)} ms (target: p95 below 3000 ms)`);
  for (const line of lines) t.diagnostic(`measure 1,000 books: ${line}`);
  assert.ok(p95 < 3000, `p95 ${p95.toFixed(1)} ms is below 3 seconds`);
  return h.close();
});

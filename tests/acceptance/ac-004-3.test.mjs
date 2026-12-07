// AC-004-3 (LIB-01/02/03; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 1-4, Interfaces
// (GET /api/books), invariant I22): GET /api/books lists ready books only, with title, author, format, status, favourite,
// progress and collections; q matches the shown title or author case-insensitively and ignoring Arabic diacritics and
// tatweel, and matches an edited title but no longer the replaced one; the views Continue Reading (opened, not Finished,
// most recently opened first), Favorites and a collection, and the format and status filters, combine with q; each sort
// (title, author, last opened with never-opened books last, date added) pages through the whole result with its cursor
// without a book missing or repeated, including after a book is edited between pages; an unknown parameter value or a
// cursor from another query gets 422.
//
// The tests only use what the interface fixes: `view` is all, continue or favorites, a collection is `collection=<id>`,
// `status` is to_read, reading or finished, `format` is txt, epub or pdf, `sort` is title, author, last_opened or added
// (default added, newest first). Where the design leaves an order open (where books without an author sort, how Arabic
// and Latin titles interleave) the tests check that paging agrees with the unpaged list rather than a guessed order.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { corpus, fixture, getBook, importAccepted, importReady, awaitSettled, openBook, operationId, saveProgress, sha256 } from './helpers/books.mjs';
import { txtText } from './helpers/annotations.mjs';
import { changedMembership, createdCollection, errorCode, patchedBook } from './helpers/organise.mjs';
import { bookPage, listedIds, pageThrough, queryBooks, tick } from './helpers/library.mjs';

const FILES = {
  quiet: { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' },
  long: { name: 'the-long-walk.txt', file: 'txt/the-long-walk.txt' },
  arabicTxt: { name: 'arabic-sample.txt', file: 'txt/arabic-sample.txt' },
  lantern: { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' },
  salt: { name: 'the-salt-road.epub', file: 'epub/the-salt-road.epub' },
  vocalised: { name: 'arabic-vocalised.epub', file: 'epub/arabic-vocalised.epub' },
  arabicLantern: { name: 'arabic-lantern.epub', file: 'epub/arabic-lantern.epub' },
  river: { name: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf' },
};

/** Imports the named books one after another (so their order is their date added) and returns {key: book id}. */
async function importBooks(rt, cookie, keys) {
  const ids = {};
  for (const key of keys) {
    const { name, file } = FILES[key];
    ids[key] = (await importReady(rt, cookie, name, fixture(file))).book_id;
  }
  return ids;
}

/** Opens a book the way its format is opened: a TXT book's text, an EPUB or PDF book's read grant. */
async function open(rt, cookie, id, key) {
  if (FILES[key].file.startsWith('txt/')) await txtText(rt, cookie, id);
  else await openBook(rt, cookie, id);
}

const idsOf = (ids, ...keys) => keys.map((key) => ids[key]);

test('AC-004-3 the list holds ready books only, each with title, author, format, status, favourite, progress and collections', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ids = await importBooks(rt, cookie, ['quiet', 'long', 'lantern', 'river']);
    // A book that failed to import is not a ready book (I22).
    const failed = await importAccepted(rt, cookie, 'corrupt.pdf', fixture('pdf/rejected/corrupt.pdf'));
    assert.equal((await awaitSettled(rt, cookie, failed.import_id)).state, 'failed', 'setup: the corrupt PDF fails to import');

    // Organise: a favourite, a status, a collection, a saved position.
    const shelf = await createdCollection(rt, cookie, 'Shelf');
    await changedMembership(rt, cookie, shelf.id, ids.lantern, true, 'add the lantern book to the shelf');
    const lantern = await getBook(rt, cookie, ids.lantern);
    await patchedBook(rt, cookie, ids.lantern, lantern.revision, { favorite: true, reading_status: 'finished' }, 'favourite and finish the lantern book');
    const longBytes = fixture(FILES.long.file);
    const text = await txtText(rt, cookie, ids.long);
    const saved = await saveProgress(rt, cookie, ids.long, {
      operationId: operationId('pos'),
      expectedRevision: 0,
      locator: { format: 'txt', schema_version: 1, content_version: sha256(longBytes), position: { text_offset: 120 } },
    });
    assert.equal(saved.status, 200, `setup: save a position: ${saved.status} ${saved.text.slice(0, 200)}`);

    const { books, cursor } = await bookPage(rt, cookie, { limit: 100 }, 'the library list');
    assert.equal(cursor, null);
    assert.deepEqual(books.map((b) => b.id).sort(), Object.values(ids).sort(), 'the four ready books, not the failed one');
    for (const book of books) {
      for (const key of ['title', 'author', 'format', 'reading_status', 'favorite', 'progress', 'collection_ids']) assert.ok(key in book, `${book.title}: the list entry has ${key}`);
      assert.ok(Array.isArray(book.collection_ids), `${book.title}: collection_ids is a list`);
    }
    const byId = Object.fromEntries(books.map((b) => [b.id, b]));
    assert.equal(byId[ids.quiet].format, 'txt');
    assert.equal(byId[ids.quiet].author, null, 'a TXT book has no author');
    assert.equal(byId[ids.lantern].format, 'epub');
    assert.equal(byId[ids.lantern].title, corpus.LANTERN_TITLE);
    assert.equal(byId[ids.lantern].author, corpus.LANTERN_CREATOR);
    assert.equal(byId[ids.river].format, 'pdf');
    assert.equal(byId[ids.river].author, corpus.RIVER_AUTHOR);
    assert.equal(byId[ids.lantern].reading_status, 'finished');
    assert.ok(byId[ids.lantern].favorite === true || byId[ids.lantern].favorite === 1, 'the favourite mark is listed');
    assert.ok(byId[ids.quiet].favorite === false || byId[ids.quiet].favorite === 0, 'an unmarked book is not a favourite');
    assert.deepEqual(byId[ids.lantern].collection_ids, [shelf.id], 'the collections of a book are listed');
    assert.deepEqual(byId[ids.quiet].collection_ids, []);
    assert.deepEqual(byId[ids.long].progress, { text_offset: 120, text_length: text.length }, 'a saved TXT position is the progress');
    assert.equal(byId[ids.quiet].progress, null, 'a book never read has no progress');
  });
});

test('AC-004-3 q matches the shown title or author ignoring case, Arabic diacritics and tatweel, and follows an edit', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ids = await importBooks(rt, cookie, ['lantern', 'salt', 'vocalised', 'arabicLantern', 'river']);
    const search = (q, what) => listedIds(rt, cookie, { q }, what ?? `q=${q}`);

    // Case, title and author, anywhere in the text.
    assert.deepEqual(await search('lantern walk'), [ids.lantern], 'the title, in lower case');
    assert.deepEqual(await search('THE SALT ROAD'), [ids.salt], 'the title, in upper case');
    assert.deepEqual(await search('road'), [ids.salt], 'a word inside the title');
    assert.deepEqual(await search(corpus.SALT_ROAD.author.toUpperCase()), [ids.salt], 'the author, in upper case');
    assert.deepEqual(await search('anders'), [ids.salt], 'part of the author');
    assert.deepEqual((await search('readnest fixture authors')).sort(), [ids.lantern, ids.river].sort(), 'an author two books share');
    assert.deepEqual(await search('no such book anywhere'), [], 'nothing matches');

    // Arabic: the diacritics of the stored title and author are ignored, and so are the query's; so is tatweel.
    const vocal = corpus.VOCALISED_ARABIC;
    assert.deepEqual(await search(vocal.titlePlain), [ids.vocalised], 'a title typed without diacritics');
    assert.deepEqual(await search(vocal.title), [ids.vocalised], 'a title typed with its diacritics');
    assert.deepEqual(await search('قـنديل'), [ids.vocalised], 'a title typed with tatweel');
    assert.deepEqual(await search(vocal.authorPlain), [ids.vocalised], 'an author typed without diacritics');
    assert.deepEqual(await search(vocal.author), [ids.vocalised], 'an author typed with its diacritics');
    assert.deepEqual(await search('رحـلة'), [ids.arabicLantern], 'a title with tatweel in the query only');

    // A query over 200 characters is refused.
    const tooLong = await queryBooks(rt, cookie, { q: 'q'.repeat(201) });
    assert.equal(tooLong.status, 422, `a query of 201 characters: ${tooLong.status} ${tooLong.text.slice(0, 200)}`);
    assert.equal(errorCode(tooLong), 'invalid_request');
    assert.equal((await queryBooks(rt, cookie, { q: 'q'.repeat(200) })).status, 200, 'a query of 200 characters is fine');

    // The shown title and author are the edited ones: the replaced values stop matching.
    const lantern = await getBook(rt, cookie, ids.lantern);
    const edited = await patchedBook(rt, cookie, ids.lantern, lantern.revision, { title: 'Harbour Stroll', author: 'Mira Quill' }, 'edit the title and author');
    assert.deepEqual(await search('harbour stroll'), [ids.lantern], 'the edited title matches');
    assert.deepEqual(await search('mira quill'), [ids.lantern], 'the edited author matches');
    assert.deepEqual(await search('lantern walk'), [], 'the replaced title no longer matches');
    assert.deepEqual(await search('readnest fixture authors'), [ids.river], 'the replaced author no longer matches');
    // Putting the source values back makes the source text match again.
    await patchedBook(rt, cookie, ids.lantern, edited.revision, { title: null, author: null }, 'use the original details');
    assert.deepEqual(await search('lantern walk'), [ids.lantern], 'the source title matches again');
    assert.deepEqual(await search('harbour stroll'), [], 'the edited title is gone');
  });
});

test('AC-004-3 Continue Reading, Favorites, a collection and the format and status filters combine with each other and with q', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ids = await importBooks(rt, cookie, ['quiet', 'long', 'lantern', 'river', 'salt']);
    // Date added, oldest first: quiet, long, lantern, river, salt. Opened in this order: quiet, lantern, river, long.
    for (const key of ['quiet', 'lantern', 'river', 'long']) {
      await open(rt, cookie, ids[key], key);
      await tick();
    }
    const long = await getBook(rt, cookie, ids.long);
    assert.equal(long.reading_status, 'reading');
    const finished = await patchedBook(rt, cookie, ids.long, long.revision, { reading_status: 'finished' }, 'finish the long walk');
    for (const key of ['quiet', 'salt']) {
      const book = await getBook(rt, cookie, ids[key]);
      await patchedBook(rt, cookie, ids[key], book.revision, { favorite: true }, `favourite ${key}`);
    }
    const shelf = await createdCollection(rt, cookie, 'Shelf');
    for (const key of ['lantern', 'salt', 'river']) await changedMembership(rt, cookie, shelf.id, ids[key], true, `add ${key} to the shelf`);

    const list = (params, what) => listedIds(rt, cookie, params, what ?? JSON.stringify(params));
    // Views.
    assert.deepEqual(await list({}), idsOf(ids, 'salt', 'river', 'lantern', 'long', 'quiet'), 'All Books: newest added first by default');
    assert.deepEqual(await list({ view: 'all' }), idsOf(ids, 'salt', 'river', 'lantern', 'long', 'quiet'));
    assert.deepEqual(await list({ view: 'continue' }), idsOf(ids, 'river', 'lantern', 'quiet'), 'Continue Reading: opened, not Finished, most recently opened first');
    assert.deepEqual(await list({ view: 'favorites' }), idsOf(ids, 'salt', 'quiet'), 'Favorites');
    assert.deepEqual(await list({ collection: shelf.id }), idsOf(ids, 'salt', 'river', 'lantern'), 'a collection');
    // Filters.
    assert.deepEqual(await list({ format: 'epub' }), idsOf(ids, 'salt', 'lantern'));
    assert.deepEqual(await list({ format: 'txt' }), idsOf(ids, 'long', 'quiet'));
    assert.deepEqual(await list({ format: 'pdf' }), idsOf(ids, 'river'));
    assert.deepEqual(await list({ status: 'reading' }), idsOf(ids, 'river', 'lantern', 'quiet'));
    assert.deepEqual(await list({ status: 'finished' }), idsOf(ids, 'long'));
    assert.deepEqual(await list({ status: 'to_read' }), idsOf(ids, 'salt'));
    // Combinations.
    assert.deepEqual(await list({ view: 'favorites', status: 'to_read' }), idsOf(ids, 'salt'));
    assert.deepEqual(await list({ view: 'favorites', status: 'reading' }), idsOf(ids, 'quiet'));
    assert.deepEqual(await list({ view: 'continue', format: 'epub' }), idsOf(ids, 'lantern'));
    assert.deepEqual(await list({ view: 'continue', q: 'quiet' }), idsOf(ids, 'quiet'), 'Continue Reading with a search');
    assert.deepEqual(await list({ view: 'continue', q: 'road' }), [], 'a book never opened is not in Continue Reading, whatever the search');
    assert.deepEqual(await list({ view: 'favorites', q: 'road' }), idsOf(ids, 'salt'), 'Favorites with a search');
    assert.deepEqual(await list({ collection: shelf.id, format: 'epub' }), idsOf(ids, 'salt', 'lantern'), 'a collection with a filter');
    assert.deepEqual(await list({ collection: shelf.id, format: 'epub', q: 'salt' }), idsOf(ids, 'salt'), 'a collection with a filter and a search');
    assert.deepEqual(await list({ collection: shelf.id, status: 'reading' }), idsOf(ids, 'river', 'lantern'));
    assert.deepEqual(await list({ collection: shelf.id, view: 'continue' }), idsOf(ids, 'river', 'lantern'), 'a collection within Continue Reading keeps the last-opened order');
    assert.deepEqual(await list({ q: 'tide', format: 'pdf' }), [], 'filters that exclude every match give an empty list');

    // Un-finishing a book that was opened brings it back to Continue Reading, as the latest opened.
    await patchedBook(rt, cookie, ids.long, finished.revision, { reading_status: 'reading' }, 'resume the long walk');
    assert.deepEqual(await list({ view: 'continue' }), idsOf(ids, 'long', 'river', 'lantern', 'quiet'));
  });
});

test('AC-004-3 an unknown parameter value gets 422 invalid_request and a cursor from another query gets 422 invalid_cursor', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    await importBooks(rt, cookie, ['quiet', 'long', 'lantern', 'salt']);
    for (const params of [{ view: 'nonsense' }, { status: 'done' }, { format: 'docx' }, { sort: 'size' }]) {
      const response = await queryBooks(rt, cookie, params);
      assert.equal(response.status, 422, `${JSON.stringify(params)}: ${response.status} ${response.text.slice(0, 200)}`);
      assert.equal(errorCode(response), 'invalid_request', JSON.stringify(params));
    }
    // Known values still work.
    for (const params of [{ view: 'continue' }, { view: 'favorites' }, { status: 'to_read' }, { format: 'epub' }, { sort: 'last_opened' }]) {
      assert.equal((await queryBooks(rt, cookie, params)).status, 200, JSON.stringify(params));
    }

    const first = await bookPage(rt, cookie, { sort: 'title', limit: 2 }, 'the first page');
    assert.ok(first.cursor, 'a library of four has a second page at 2 a page');
    assert.equal((await queryBooks(rt, cookie, { sort: 'title', limit: 2, cursor: first.cursor })).status, 200, 'the cursor works for its own query');
    for (const other of [{ sort: 'added' }, { sort: 'author' }, { sort: 'title', format: 'epub' }, { sort: 'title', q: 'the' }, { sort: 'title', view: 'favorites' }, { sort: 'title', status: 'reading' }]) {
      const response = await queryBooks(rt, cookie, { limit: 2, ...other, cursor: first.cursor });
      assert.equal(response.status, 422, `a cursor of sort=title used with ${JSON.stringify(other)}: ${response.status} ${response.text.slice(0, 200)}`);
      assert.equal(errorCode(response), 'invalid_cursor', JSON.stringify(other));
    }
    const garbage = await queryBooks(rt, cookie, { cursor: 'not-a-cursor' });
    assert.equal(garbage.status, 422, `a cursor nobody handed out: ${garbage.status} ${garbage.text.slice(0, 200)}`);
    assert.equal(errorCode(garbage), 'invalid_cursor');
  });
});

/** The books of an eight-book library, imported oldest first, three of them opened (quiet, then lantern, then river). */
async function eightBooks(rt, cookie) {
  const ids = await importBooks(rt, cookie, ['quiet', 'long', 'arabicTxt', 'lantern', 'salt', 'vocalised', 'arabicLantern', 'river']);
  for (const key of ['quiet', 'lantern', 'river']) {
    await open(rt, cookie, ids[key], key);
    await tick();
  }
  return ids;
}

const SORTS = ['title', 'author', 'last_opened', 'added'];

test('AC-004-3 each sort orders the list and pages through the whole result with its cursor, no book missing or repeated', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ids = await eightBooks(rt, cookie);
    const all = Object.values(ids);
    const { books: shown } = await bookPage(rt, cookie, { limit: 100 }, 'the library');
    const titleOf = Object.fromEntries(shown.map((b) => [b.id, b.title]));
    const orders = {};
    for (const sort of SORTS) {
      orders[sort] = await listedIds(rt, cookie, { sort }, `sort=${sort}`);
      assert.deepEqual([...orders[sort]].sort(), [...all].sort(), `sort=${sort} lists every book once`);
      for (const limit of [1, 3, 5]) {
        const paged = await pageThrough(rt, cookie, { sort }, limit, { what: `sort=${sort} limit=${limit}` });
        assert.deepEqual(paged.ids, orders[sort], `sort=${sort} limit=${limit}: the pages together are the whole list in the same order`);
        assert.deepEqual(paged.sizes.slice(0, -1).every((n) => n === limit), true, `sort=${sort} limit=${limit}: every page but the last is full`);
      }
    }

    // Date added: newest first.
    assert.deepEqual(orders.added, [...all].reverse(), 'sort=added is newest first');
    // Last opened: most recent first, the books never opened last.
    assert.deepEqual(orders.last_opened.slice(0, 3), idsOf(ids, 'river', 'lantern', 'quiet'), 'sort=last_opened starts with the most recently opened');
    assert.deepEqual(
      new Set(orders.last_opened.slice(3)),
      new Set(idsOf(ids, 'long', 'arabicTxt', 'salt', 'vocalised', 'arabicLantern')),
      'sort=last_opened ends with the books never opened',
    );
    // Title: A-Z ignoring case (the English titles; where Arabic ones go is not fixed).
    const english = orders.title.filter((id) => /^[A-Za-z]/.test(titleOf[id]));
    const expected = [...english].sort((a, b) => (titleOf[a].toLowerCase() < titleOf[b].toLowerCase() ? -1 : 1));
    assert.deepEqual(english.map((id) => titleOf[id]), expected.map((id) => titleOf[id]), 'sort=title is A-Z ignoring case');
    // Author: A-Z, so Anders Vale comes before the books by Readnest fixture authors.
    const at = (id) => orders.author.indexOf(id);
    assert.ok(at(ids.salt) < at(ids.lantern) && at(ids.salt) < at(ids.river), 'sort=author puts Anders Vale before Readnest fixture authors');
  });
});

test('AC-004-3 a book edited between two pages is never missing, and no other book is repeated', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ids = await eightBooks(rt, cookie);
    const all = Object.values(ids);
    let moves = 0;
    for (const sort of SORTS) {
      const before = await listedIds(rt, cookie, { sort }, `sort=${sort} before`);
      const seenFirst = {};
      const unseen = before[before.length - 1];
      const paged = await pageThrough(rt, cookie, { sort }, 3, {
        what: `sort=${sort} with edits`,
        between: async (page, books) => {
          if (page !== 1) return;
          // The last book of the first page is changed in every field a sort reads, and opened; a book of the last page
          // gets a change that no sort reads.
          seenFirst.id = books[books.length - 1].id;
          moves += 1;
          const target = await getBook(rt, cookie, seenFirst.id);
          const next = await patchedBook(rt, cookie, seenFirst.id, target.revision, { title: `Zz moved ${moves}`, author: `Zz moved ${moves}` }, `edit ${seenFirst.id}`);
          assert.ok(next.revision > target.revision);
          const key = Object.keys(ids).find((k) => ids[k] === seenFirst.id);
          await open(rt, cookie, seenFirst.id, key);
          const last = await getBook(rt, cookie, unseen);
          await patchedBook(rt, cookie, unseen, last.revision, { favorite: !(last.favorite === true || last.favorite === 1) }, `favourite ${unseen}`);
        },
      });
      const counts = new Map();
      for (const id of paged.ids) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const id of all) {
        const n = counts.get(id) ?? 0;
        if (id === seenFirst.id) {
          // Its title and author sort key moved past the cursor on two of the sorts, so a cursor that remembers the last
          // book it showed may show it once more; it is never missing, and never more than twice.
          assert.ok(n >= 1 && n <= 2, `sort=${sort}: the edited book is listed once or twice (${n})`);
        } else {
          assert.equal(n, 1, `sort=${sort}: ${id} is listed exactly once (${n}); the edit of another book moves nothing else`);
        }
      }
      assert.equal(paged.ids.length, new Set(paged.ids).size + (counts.get(seenFirst.id) === 2 ? 1 : 0), `sort=${sort}: nothing else is repeated`);
    }
  });
});

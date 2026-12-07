// AC-004-5 (LIB-01/02/03, DESIGN.md Library, D-033; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 1-3,
// Data (preferences library_view and library_sort), UI states), a browser journey in Chrome and Edge at 1280 px and 360 px
// against the production build: the library shows the sidebar views (a drawer at 360 px); the grid and list toggle and the
// sort keep their choice after a reload and after a restart (the restart is a new address, so the browser's own storage
// cannot be where the choice is kept); Continue Reading, Favorites, To Read, Reading, Finished and a collection each list
// just their books; searching an English title, an Arabic title without its diacritics and an author finds them; the
// format and status filters and each sort change the shelf; a search with no match shows "No books match" and Clear
// filters, which keeps the view and brings the books back; every step works by keyboard with a visible focus ring, and at
// 360 px nothing scrolls sideways.
//
// The accessible names relied on are listed at the head of helpers/library-ui.mjs (and helpers/browser.mjs, helpers/reader.mjs).
// The data is set over HTTP (DES-0004 Interfaces), the library as a person sees it is read from the screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { corpus, fixture, getBook, importReady, openBook } from './helpers/books.mjs';
import { txtText } from './helpers/annotations.mjs';
import { changedMembership, createdCollection, patchedBook } from './helpers/organise.mjs';
import { tick } from './helpers/library.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll } from './helpers/browser.mjs';
import { activate, focusByKeyboard } from './helpers/reader.mjs';
import {
  VIEWS,
  awaitSelected,
  awaitShelf,
  chooseLayout,
  choose,
  chosen,
  collectionLink,
  goView,
  isNarrow,
  layoutOf,
  nav,
  openNav,
  preferences,
  searchField,
  searchFor,
  shelfOrder,
  viewLink,
  withRestartableBrowserRuntime,
} from './helpers/library-ui.mjs';
import { waitFor } from './helpers/runtime.mjs';

const FILES = [
  ['quiet', 'the-quiet-tide.txt', 'txt/the-quiet-tide.txt'],
  ['lantern', 'the-lantern-walk.epub', 'epub/the-lantern-walk.epub'],
  ['salt', 'the-salt-road.epub', 'epub/the-salt-road.epub'],
  ['vocalised', 'arabic-vocalised.epub', 'epub/arabic-vocalised.epub'],
  ['river', 'the-river-notebook.pdf', 'pdf/the-river-notebook.pdf'],
];
const MENU = /^(Menu|Open menu|Open navigation)$/i;
const COLLECTION = 'Weekend';

/** Imports the five books in this order (so River Notebook is the newest) and returns {key: {id, title}}. */
async function importAll(rt, cookie) {
  const books = {};
  for (const [key, name, file] of FILES) {
    const accepted = await importReady(rt, cookie, name, fixture(file));
    books[key] = { id: accepted.book_id, title: (await getBook(rt, cookie, accepted.book_id)).title };
  }
  return books;
}

/** Opens the Quiet Tide and then the Lantern Walk (so the Lantern Walk was opened last), then sets statuses, favourites and a collection. */
async function organise(rt, cookie, books) {
  await txtText(rt, cookie, books.quiet.id);
  await tick();
  await openBook(rt, cookie, books.lantern.id);
  await tick();
  const collection = await createdCollection(rt, cookie, COLLECTION);
  const plan = { quiet: ['reading', false], lantern: ['to_read', true], salt: ['to_read', false], vocalised: ['finished', true], river: ['reading', false] };
  for (const [key, [status, favourite]] of Object.entries(plan)) {
    const current = await getBook(rt, cookie, books[key].id);
    await patchedBook(rt, cookie, books[key].id, current.revision, { reading_status: status, favorite: favourite }, `set ${key}`);
  }
  for (const key of ['quiet', 'river']) await changedMembership(rt, cookie, collection.id, books[key].id, true, `add ${key} to ${COLLECTION}`);
  return collection;
}

const fit = async (page, what) => {
  if (isNarrow(page)) await assertNoHorizontalScroll(page, `${what} at ${page.viewportSize().width} px`);
};
const queryOf = (page) => new URL(page.url()).searchParams;

async function journey(channel, viewport) {
  await withRestartableBrowserRuntime(
    channel,
    async (ctx) => {
      const { page } = ctx;
      const books = await importAll(ctx.rt, ctx.cookie);
      const t = Object.fromEntries(Object.entries(books).map(([key, book]) => [key, book.title]));
      const titles = Object.values(t);
      const only = (...keys) => keys.map((key) => t[key]);

      // The sidebar: its views are links; below 1024 px they are in a drawer that Escape closes.
      await page.goto(`${ctx.rt.origin}/`);
      if (isNarrow(page)) {
        await openNav(page);
        await page.keyboard.press('Escape');
        await nav(page).waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('Escape closes the navigation drawer'));
      } else {
        assert.ok(await nav(page).isVisible(), 'the sidebar is on screen at 1280 px');
      }
      for (const [what, name] of Object.entries({ 'Continue Reading': VIEWS.continue, 'All Books': VIEWS.all, Favorites: VIEWS.favorites, 'To Read': VIEWS.toRead, Reading: VIEWS.reading, Finished: VIEWS.finished })) {
        await viewLink(page, name, what);
      }
      await fit(page, 'the library with the drawer');
      if (isNarrow(page)) await page.keyboard.press('Escape');

      const collection = await organise(ctx.rt, ctx.cookie, books);
      await page.goto(`${ctx.rt.origin}/`);
      await awaitShelf(page, titles, titles, 'All Books at first');
      await awaitSelected(page, VIEWS.all, 'All Books');

      // Each view lists just its books; the address holds the view; Back and a reload keep it.
      const views = [
        ['Continue Reading', VIEWS.continue, only('lantern', 'quiet'), true],
        ['Favorites', VIEWS.favorites, only('lantern', 'vocalised'), false],
        ['To Read', VIEWS.toRead, only('lantern', 'salt'), false],
        ['Reading', VIEWS.reading, only('quiet', 'river'), false],
        ['Finished', VIEWS.finished, only('vocalised'), false],
        [COLLECTION, collectionLink(COLLECTION), only('quiet', 'river'), false],
      ];
      for (const [what, name, expected, ordered] of views) {
        await goView(page, name, what);
        await awaitShelf(page, titles, expected, `the ${what} view`, { ordered });
        await awaitSelected(page, name, what);
        await fit(page, `the ${what} view`);
      }
      assert.equal(queryOf(page).get('view'), 'collection', 'a collection view is /?view=collection&id=...');
      assert.equal(queryOf(page).get('id'), collection.id, 'the address names the collection');
      await goView(page, VIEWS.favorites, 'Favorites');
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Favorites');
      assert.equal(queryOf(page).get('view'), 'favorites', 'the Favorites view is /?view=favorites');
      await page.reload();
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Favorites after a reload');
      assert.equal(queryOf(page).get('view'), 'favorites', 'a reload keeps the view in the address');
      await goView(page, VIEWS.all, 'All Books');
      await awaitShelf(page, titles, titles, 'All Books again');
      await page.goBack();
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Favorites after Back');
      await goView(page, VIEWS.all, 'All Books');
      await awaitShelf(page, titles, titles, 'All Books once more');

      // Grid and list.
      assert.equal(await layoutOf(page), 'grid', 'the shelf is a grid by default');
      await fit(page, 'the grid');
      await chooseLayout(page, 'List');
      await waitFor(async () => (await layoutOf(page)) === 'list', { what: 'the list layout', timeoutMs: 10_000 }).catch(() => assert.fail('List shows the books as rows, one under the other'));
      const rows = (await page.getByRole('list', { name: 'Books', exact: true }).first().innerText()).replace(/\s+/g, ' ');
      for (const word of ['TXT', 'EPUB', 'PDF']) assert.ok(rows.includes(word), `the list rows show the format (${word})`);
      for (const word of ['To Read', 'Reading', 'Finished']) assert.ok(rows.includes(word), `the list rows show the status (${word})`);
      await fit(page, 'the list');
      await chooseLayout(page, 'Grid');
      await waitFor(async () => (await layoutOf(page)) === 'grid', { what: 'the grid layout', timeoutMs: 10_000 }).catch(() => assert.fail('Grid shows the books side by side again'));

      // Each sort changes the shelf.
      const latin = (order) => order.filter((entry) => ['lantern', 'quiet', 'river', 'salt'].some((key) => entry === t[key]));
      const orderNow = async () => latin(await shelfOrder(page, titles));
      await choose(page, /^Sort\b/i, /^Date added\b/i);
      await awaitShelf(page, titles, only('river', 'vocalised', 'salt', 'lantern', 'quiet'), 'Date added, newest first', { ordered: true });
      await choose(page, /^Sort\b/i, /^Title\b/i);
      await waitFor(async () => JSON.stringify(await orderNow()) === JSON.stringify(only('lantern', 'quiet', 'river', 'salt')), { what: 'Title order', timeoutMs: 15_000 }).catch(async () =>
        assert.fail(`Title sorts A-Z ignoring case (shelf: ${JSON.stringify(await orderNow())})`),
      );
      await choose(page, /^Sort\b/i, /^Author\b/i);
      await waitFor(async () => {
        const now = await orderNow();
        return now.indexOf(t.salt) >= 0 && now.indexOf(t.salt) < now.indexOf(t.lantern) && now.indexOf(t.salt) < now.indexOf(t.river);
      }, { what: 'Author order', timeoutMs: 15_000 }).catch(async () => assert.fail(`Author puts Anders Vale before Readnest fixture authors (shelf: ${JSON.stringify(await orderNow())})`));
      await choose(page, /^Sort\b/i, /^Last opened\b/i);
      await waitFor(async () => (await shelfOrder(page, titles)).slice(0, 2).join('|') === only('lantern', 'quiet').join('|'), { what: 'Last opened order', timeoutMs: 15_000 }).catch(async () =>
        assert.fail(`Last opened lists the most recently opened first and never-opened books last (shelf: ${JSON.stringify(await shelfOrder(page, titles))})`),
      );

      // The choice and the sort survive a reload and a restart (a new address: only the runtime can hold them).
      await choose(page, /^Sort\b/i, /^Title\b/i);
      await chooseLayout(page, 'List');
      await waitFor(async () => {
        const prefs = await preferences(ctx.rt, ctx.cookie);
        return prefs.library_view === 'list' && prefs.library_sort === 'title';
      }, { what: 'the choice to be saved', timeoutMs: 15_000 }).catch(async () => assert.fail(`the layout and sort are saved as preferences (${JSON.stringify(await preferences(ctx.rt, ctx.cookie))})`));
      const keptAfter = async (what) => {
        await awaitShelf(page, titles, titles, `${what}: All Books`);
        assert.equal(await layoutOf(page), 'list', `${what}: the shelf is still a list`);
        assert.match(await chosen(page, /^Sort\b/i), /^Title\b/i, `${what}: the sort is still Title`);
        await waitFor(async () => JSON.stringify(await orderNow()) === JSON.stringify(only('lantern', 'quiet', 'river', 'salt')), { what: 'Title order', timeoutMs: 15_000 }).catch(async () =>
          assert.fail(`${what}: the books are in Title order (${JSON.stringify(await orderNow())})`),
        );
      };
      await page.reload();
      await keptAfter('after a reload');
      await ctx.restart();
      await page.goto(`${ctx.rt.origin}/`);
      await keptAfter('after a restart');
      await fit(page, 'the restarted library');

      // Search: an English title, an Arabic title without its diacritics, an author.
      await searchFor(page, 'lantern');
      await awaitShelf(page, titles, only('lantern'), 'a search for an English title');
      await searchFor(page, corpus.VOCALISED_ARABIC.titlePlain);
      await awaitShelf(page, titles, only('vocalised'), 'a search for an Arabic title without its diacritics');
      await searchFor(page, corpus.VOCALISED_ARABIC.authorPlain);
      await awaitShelf(page, titles, only('vocalised'), 'a search for an Arabic author without its diacritics');
      await searchFor(page, 'ANDERS');
      await awaitShelf(page, titles, only('salt'), 'a search for an author');
      await searchFor(page, '');
      await awaitShelf(page, titles, titles, 'an empty search');

      // Format and status filters, alone and with the search.
      await choose(page, /^Format\b/i, /^EPUB\b/i);
      await awaitShelf(page, titles, only('lantern', 'salt', 'vocalised'), 'the EPUB filter');
      await choose(page, /^Format\b/i, /^PDF\b/i);
      await awaitShelf(page, titles, only('river'), 'the PDF filter');
      await choose(page, /^Format\b/i, /^TXT\b/i);
      await awaitShelf(page, titles, only('quiet'), 'the TXT filter');
      await choose(page, /^Format\b/i, /^All\b/i);
      await choose(page, /^Status\b/i, /^Finished\b/i);
      await awaitShelf(page, titles, only('vocalised'), 'the Finished filter');
      await choose(page, /^Status\b/i, /^Reading\b/i);
      await searchFor(page, 'river');
      await awaitShelf(page, titles, only('river'), 'the Reading filter with a search');
      await searchFor(page, '');
      await choose(page, /^Status\b/i, /^All\b/i);
      await awaitShelf(page, titles, titles, 'the filters cleared by hand');

      // No match: the message, the search text, and Clear filters, which keeps the view.
      await goView(page, VIEWS.favorites, 'Favorites');
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Favorites before the no-match search');
      await choose(page, /^Status\b/i, /^To Read\b/i);
      await awaitShelf(page, titles, only('lantern'), 'Favorites with the To Read filter');
      await searchFor(page, 'zzzqxv');
      await page.getByText(/No books match/).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('a search with no match shows "No books match"'));
      assert.ok((await page.getByRole('main').first().innerText()).includes('zzzqxv'), 'the message shows the search text');
      await fit(page, 'the no-results state');
      await page.getByRole('button', { name: /^Clear filters\b/i }).first().click();
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Clear filters');
      assert.equal(await searchField(page).inputValue(), '', 'Clear filters empties the search');
      assert.match(await chosen(page, /^Status\b/i), /^All\b/i, 'Clear filters resets the status filter');
      assert.equal(queryOf(page).get('view'), 'favorites', 'Clear filters keeps the view');
      await goView(page, VIEWS.all, 'All Books');
      await awaitShelf(page, titles, titles, 'All Books after Clear filters');

      // The same steps by keyboard, with a visible focus ring on every control reached.
      const menu = async () => {
        if (isNarrow(page)) await activate(page, 'keyboard', MENU, { what: 'Menu' });
      };
      await menu();
      await focusByKeyboard(page, VIEWS.favorites, { what: 'the Favorites link' });
      await page.keyboard.press('Enter');
      await awaitShelf(page, titles, only('lantern', 'vocalised'), 'Favorites by keyboard');
      await menu();
      await focusByKeyboard(page, VIEWS.all, { what: 'the All Books link' });
      await page.keyboard.press('Enter');
      await awaitShelf(page, titles, titles, 'All Books by keyboard');
      await focusByKeyboard(page, /^Search/i, { what: 'the search field' });
      await page.keyboard.type('salt');
      await awaitShelf(page, titles, only('salt'), 'a search typed by keyboard');
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await awaitShelf(page, titles, titles, 'the search cleared by keyboard');
      await focusByKeyboard(page, /^Grid\b/i, { what: 'the Grid control' });
      await page.keyboard.press('Space');
      await waitFor(async () => (await layoutOf(page)) === 'grid', { what: 'the grid by keyboard', timeoutMs: 10_000 }).catch(() => assert.fail('Grid works by keyboard'));
      await focusByKeyboard(page, /^Format\b/i, { what: 'the Format filter' });
      await page.keyboard.press('E');
      await awaitShelf(page, titles, only('lantern', 'salt', 'vocalised'), 'the EPUB filter by keyboard');
      await page.keyboard.press('A');
      await awaitShelf(page, titles, titles, 'the Format filter reset by keyboard');
      // List, Sort, Status and Clear filters, each reached by Tab and driven by a key.
      await focusByKeyboard(page, /^List\b/i, { what: 'the List control' });
      await page.keyboard.press('Space');
      await waitFor(async () => (await layoutOf(page)) === 'list', { what: 'the list by keyboard', timeoutMs: 10_000 }).catch(() => assert.fail('List works by keyboard'));
      await focusByKeyboard(page, /^Sort\b/i, { what: 'the Sort select' });
      await page.keyboard.press('D');
      await awaitShelf(page, titles, only('river', 'vocalised', 'salt', 'lantern', 'quiet'), 'Date added by keyboard', { ordered: true });
      await page.keyboard.press('T');
      await waitFor(async () => JSON.stringify(await orderNow()) === JSON.stringify(only('lantern', 'quiet', 'river', 'salt')), { what: 'Title order by keyboard', timeoutMs: 15_000 }).catch(async () =>
        assert.fail(`Sort works by keyboard (Title order, shelf: ${JSON.stringify(await orderNow())})`),
      );
      await focusByKeyboard(page, /^Status\b/i, { what: 'the Status filter' });
      await page.keyboard.press('F');
      await awaitShelf(page, titles, only('vocalised'), 'the Finished filter by keyboard');
      await page.keyboard.press('A');
      await awaitShelf(page, titles, titles, 'the Status filter reset by keyboard');
      await focusByKeyboard(page, /^Search/i, { what: 'the search field' });
      await page.keyboard.type('zzzqxv');
      await page.getByText(/No books match/).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('a search with no match shows "No books match" (typed by keyboard)'));
      await focusByKeyboard(page, /^Clear filters\b/i, { what: 'the Clear filters button' });
      await page.keyboard.press('Enter');
      await awaitShelf(page, titles, titles, 'Clear filters by keyboard');
      assert.equal(await searchField(page).inputValue(), '', 'Clear filters by keyboard empties the search');
      await fit(page, 'the keyboard pass');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  test(`AC-004-5 [${channel}] at 1280 px, the library shows the sidebar views, keeps grid or list and the sort after a reload and a restart, lists each view's books, searches, filters, sorts, and clears a search with no match, by keyboard`, async () => {
    await journey(channel, DESKTOP);
  });
  test(`AC-004-5 [${channel}] at 360 px, the library shows the sidebar views in a drawer, keeps grid or list and the sort after a reload and a restart, lists each view's books, searches, filters, sorts, and clears a search with no match, by keyboard, without scrolling sideways`, async () => {
    await journey(channel, NARROW);
  });
}

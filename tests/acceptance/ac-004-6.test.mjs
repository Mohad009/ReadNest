// AC-004-6 (LIB-02/04/05, UPL-06, D-033; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 2, 4-6, UI
// states, invariant I25), a browser journey in Chrome and Edge at 1280 px and 360 px against the production build: from a
// book's card the reader opens Details, edits the title and author and sees them on the card, in the list, in search and
// in the reader's title; Use original details puts back the file's values; the status Finished and a favourite mark find
// the book under Finished and Favorites; two collections are created and the book is added to both from Details, one is
// renamed and the other deleted, and the book stays in the library and in the renamed one; all of it survives a reload;
// each dialog traps focus, closes on Escape and returns focus to its control.
//
// The accessible names relied on are listed at the head of helpers/library-ui.mjs. What the screen shows is read from the
// screen; what is saved is read from the API (DES-0004 Interfaces).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, getBook, importReady } from './helpers/books.mjs';
import { collectionList, isFavourite } from './helpers/organise.mjs';
import { CHANNELS, DESKTOP, NARROW, readerUrl } from './helpers/browser.mjs';
import {
  VIEWS,
  awaitSaved,
  awaitShelf,
  backControl,
  chooseLayout,
  collectionCheckbox,
  collectionLink,
  detailsHeading,
  dialogOf,
  editDetails,
  escapeRe,
  exerciseDialog,
  favouriteControl,
  goView,
  mainText,
  nav,
  openDetails,
  openNav,
  searchFor,
  setStatus,
  shelfOrder,
  viewLink,
  withRestartableBrowserRuntime,
} from './helpers/library-ui.mjs';
import { waitFor } from './helpers/runtime.mjs';

const EDITED = { title: 'Harbour Lights', author: 'Mira Haddad' };
const ORIGINAL_AUTHOR = 'Readnest fixture authors';
const FIRST = 'Weekend';
const SECOND = 'Travel';
const RENAMED = 'Weekend reads';

async function awaitBook(ctx, id, check, what) {
  let book;
  try {
    await waitFor(async () => check((book = await getBook(ctx.rt, ctx.cookie, id))), { what, timeoutMs: 15_000, intervalMs: 200 });
  } catch {
    assert.fail(`${what} (saved: ${JSON.stringify(book)})`);
  }
  return book;
}

async function awaitCollections(ctx, check, what) {
  let list;
  try {
    await waitFor(async () => check((list = await collectionList(ctx.rt, ctx.cookie))), { what, timeoutMs: 15_000, intervalMs: 200 });
  } catch {
    assert.fail(`${what} (saved: ${JSON.stringify(list)})`);
  }
  return list;
}

/**
 * A name already used (in another case) is refused, by keyboard: Create is pressed with focus on it, the dialog says the name is
 * taken, focus stays in the dialog, and Escape still closes it (the M-0004 trial walk found focus lost here, T-0037).
 */
async function refusedByKeyboard(page, name) {
  await openNav(page);
  await nav(page).getByRole('button', { name: /^New collection\b/i }).first().click();
  const dialog = dialogOf(page, /^New collection\b/i);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('New collection opens a dialog named New collection'));
  await dialog.getByRole('textbox', { name: /^Name\b/i }).fill(name);
  await dialog.getByRole('button', { name: /^Create\b/i }).focus();
  await page.keyboard.press('Enter');
  await dialog.getByRole('alert').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`a second collection named ${name} is refused with a message`));
  const inside = () => dialog.evaluate((el) => el.contains(document.activeElement));
  await waitFor(inside, { what: 'focus to stay in the New collection dialog after the refusal', timeoutMs: 3000 }).catch(() =>
    assert.fail('after a refused Create, focus stays in the New collection dialog'),
  );
  await page.keyboard.press('Tab');
  assert.ok(await inside(), 'after a refused Create, Tab stays in the New collection dialog');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('after a refused Create, Escape closes the New collection dialog'));
}

/** Creates a collection through the sidebar's New collection dialog. */
async function createCollection(page, name) {
  await openNav(page);
  await nav(page).getByRole('button', { name: /^New collection\b/i }).first().click();
  const dialog = dialogOf(page, /^New collection\b/i);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('New collection opens a dialog named New collection'));
  await dialog.getByRole('textbox', { name: /^Name\b/i }).fill(name);
  await dialog.getByRole('button', { name: /^Create\b/i }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('Create closes the New collection dialog'));
  await viewLink(page, collectionLink(name), `the collection ${name}`);
}

/** The Use original details button, in the view or in the Edit details dialog. */
async function useOriginal(page) {
  const name = /^Use original details\b/i;
  const inView = page.getByRole('button', { name }).first();
  if (await inView.isVisible()) {
    await inView.click();
    return;
  }
  await page.getByRole('button', { name: /^Edit details\b/i }).first().click();
  const dialog = dialogOf(page, /^Edit details\b/i);
  await dialog.getByRole('button', { name }).first().click().catch(() => assert.fail('Use original details is in the details view or in the Edit details dialog'));
  if (await dialog.isVisible()) await page.keyboard.press('Escape');
}

const collectionButton = (page, name) => page.getByRole('main').first().getByRole('button', { name }).first();

async function journey(channel, viewport) {
  const by = viewport.width >= 1024 ? 'keyboard' : 'pointer';
  await withRestartableBrowserRuntime(
    channel,
    async (ctx) => {
      const { page } = ctx;
      const lantern = await importReady(ctx.rt, ctx.cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      const quiet = await importReady(ctx.rt, ctx.cookie, 'the-quiet-tide.txt', fixture('txt/the-quiet-tide.txt'));
      const original = await getBook(ctx.rt, ctx.cookie, lantern.book_id);
      const quietTitle = (await getBook(ctx.rt, ctx.cookie, quiet.book_id)).title;
      const titles = [original.title, EDITED.title, quietTitle];
      const bookId = lantern.book_id;

      // Details from the card: the book's values, and the Edit details dialog.
      await page.goto(`${ctx.rt.origin}/`);
      await awaitShelf(page, titles, [original.title, quietTitle], 'the library at first');
      await openDetails(page, original.title);
      const shown = await mainText(page);
      assert.ok(shown.includes(ORIGINAL_AUTHOR), 'Details shows the author');
      assert.ok(shown.includes('EPUB'), 'Details shows the format');
      await exerciseDialog(page, page.getByRole('button', { name: /^Edit details\b/i }).first(), /^Edit details\b/i, 'Edit details', by);

      // Edit title and author: Details, the card, the list, search, and the reader's title.
      await editDetails(page, EDITED);
      await detailsHeading(page, EDITED.title).waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('Details shows the edited title'));
      assert.ok((await mainText(page)).includes(EDITED.author), 'Details shows the edited author');
      await awaitSaved(page, 'after the edit');
      const edited = await awaitBook(ctx, bookId, (b) => b.title === EDITED.title && b.author === EDITED.author, 'the edited title and author are saved');
      assert.equal(edited.source_title, original.title, "the file's own title is kept (UPL-06)");
      await backControl(page).click();
      await awaitShelf(page, titles, [EDITED.title, quietTitle], 'the library after the edit');
      const shelfText = () => page.getByRole('list', { name: 'Books', exact: true }).first().innerText().then((text) => text.replace(/\s+/g, ' '));
      assert.ok((await shelfText()).includes(EDITED.author), 'the card shows the edited author');
      await chooseLayout(page, 'List');
      await awaitShelf(page, titles, [EDITED.title, quietTitle], 'the list after the edit');
      assert.ok((await shelfText()).includes(EDITED.author), 'the list row shows the edited author');
      await chooseLayout(page, 'Grid');
      await searchFor(page, 'Harbour');
      await awaitShelf(page, titles, [EDITED.title], 'a search for the edited title');
      await searchFor(page, 'Mira');
      await awaitShelf(page, titles, [EDITED.title], 'a search for the edited author');
      await searchFor(page, 'Lantern');
      await awaitShelf(page, titles, [], 'a search for the replaced title');
      await searchFor(page, '');
      await awaitShelf(page, titles, [EDITED.title, quietTitle], 'an empty search');
      await page.getByRole('link', { name: new RegExp(`^${escapeRe(EDITED.title)}`) }).first().click();
      await page.waitForURL(readerUrl(ctx.rt, bookId), { timeout: 15_000 });
      await page.getByText(EDITED.title, { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => assert.fail("the reader's title is the edited title"));
      await backControl(page).click();
      await awaitShelf(page, titles, [EDITED.title, quietTitle], 'the library after the reader');

      // It survives a reload; Use original details puts the file's values back.
      await page.reload();
      await awaitShelf(page, titles, [EDITED.title, quietTitle], 'the library after a reload');
      assert.ok((await shelfText()).includes(EDITED.author), 'after a reload the card still shows the edited author');
      await openDetails(page, EDITED.title);
      await useOriginal(page);
      await detailsHeading(page, original.title).waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail("Use original details puts back the file's title"));
      assert.ok((await mainText(page)).includes(ORIGINAL_AUTHOR), "Use original details puts back the file's author");
      const restored = await awaitBook(ctx, bookId, (b) => b.title === original.title && b.author === ORIGINAL_AUTHOR && !b.edited_title && !b.edited_author, "the file's title and author are saved again");
      assert.equal(restored.source_title, original.title, 'the file title is unchanged');

      // Status and favourite, from Details; found under Finished and Favorites.
      await setStatus(page, /^Finished$/i);
      await favouriteControl(page).click();
      await awaitBook(ctx, bookId, (b) => b.reading_status === 'finished' && isFavourite(b), 'Finished and the favourite mark are saved');
      await awaitSaved(page, 'after the status');
      await backControl(page).click();
      await goView(page, VIEWS.finished, 'Finished');
      await awaitShelf(page, titles, [original.title], 'the Finished view');
      await goView(page, VIEWS.favorites, 'Favorites');
      await awaitShelf(page, titles, [original.title], 'the Favorites view');
      await goView(page, VIEWS.all, 'All Books');
      await awaitShelf(page, titles, [original.title, quietTitle], 'All Books');

      // Two collections; the book in both; rename one, delete the other; every dialog traps focus and returns it.
      await openNav(page);
      await exerciseDialog(page, nav(page).getByRole('button', { name: /^New collection\b/i }).first(), /^New collection\b/i, 'New collection', by);
      await createCollection(page, FIRST);
      await createCollection(page, SECOND);
      await refusedByKeyboard(page, FIRST.toUpperCase());
      await openDetails(page, original.title);
      await collectionCheckbox(page, FIRST).check();
      await collectionCheckbox(page, SECOND).check();
      const both = await awaitCollections(ctx, (list) => list.length === 2 && list.every((c) => c.book_count === 1), 'both collections hold the book');
      const ids = Object.fromEntries(both.map((c) => [c.name, c.id]));
      assert.deepEqual((await getBook(ctx.rt, ctx.cookie, bookId)).collection_ids.slice().sort(), [ids[FIRST], ids[SECOND]].sort(), "the book's details list both collections");
      await backControl(page).click();

      await goView(page, collectionLink(FIRST), FIRST);
      await awaitShelf(page, titles, [original.title], `the ${FIRST} collection`);
      await exerciseDialog(page, collectionButton(page, /^Rename collection\b/i), /^Rename collection\b/i, 'Rename collection', by);
      await collectionButton(page, /^Rename collection\b/i).click();
      const rename = dialogOf(page, /^Rename collection\b/i);
      await rename.waitFor({ state: 'visible', timeout: 10_000 });
      const field = rename.getByRole('textbox', { name: /^Name\b/i });
      assert.equal(await field.inputValue(), FIRST, 'the Rename dialog starts with the current name');
      await field.fill(RENAMED);
      await rename.getByRole('button', { name: /^(Save|Rename)\b/i }).click();
      await rename.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('Save closes the Rename dialog'));
      await viewLink(page, collectionLink(RENAMED), `the collection ${RENAMED}`);

      await goView(page, collectionLink(SECOND), SECOND);
      await awaitShelf(page, titles, [original.title], `the ${SECOND} collection`);
      await exerciseDialog(page, collectionButton(page, /^Delete collection\b/i), /^Delete collection\b/i, 'Delete collection', by);
      await collectionButton(page, /^Delete collection\b/i).click();
      const confirm = dialogOf(page, /^Delete collection\b/i);
      await confirm.waitFor({ state: 'visible', timeout: 10_000 });
      const question = (await confirm.innerText()).replace(/\s+/g, ' ');
      assert.ok(question.includes(`Delete the collection "${SECOND}"?`) && question.includes('Its books stay in your library.'), `the dialog asks as DES-0004 words it (${question})`);
      await confirm.getByRole('button', { name: /^Delete collection\b/i }).click();
      await confirm.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('Delete collection closes its dialog'));

      // The result, on screen and saved, and after a reload.
      const check = async (what) => {
        await openNav(page);
        assert.equal(await nav(page).getByRole('link', { name: collectionLink(SECOND) }).count(), 0, `${what}: the deleted collection is gone from the sidebar`);
        assert.equal(await nav(page).getByRole('link', { name: collectionLink(FIRST) }).count(), 0, `${what}: the old name is gone from the sidebar`);
        if (viewport.width < 1024) await page.keyboard.press('Escape');
        await goView(page, VIEWS.all, 'All Books');
        await awaitShelf(page, titles, [original.title, quietTitle], `${what}: All Books`);
        await goView(page, collectionLink(RENAMED), RENAMED);
        await awaitShelf(page, titles, [original.title], `${what}: the renamed collection`);
        await goView(page, VIEWS.finished, 'Finished');
        await awaitShelf(page, titles, [original.title], `${what}: Finished`);
        await goView(page, VIEWS.favorites, 'Favorites');
        await awaitShelf(page, titles, [original.title], `${what}: Favorites`);
        assert.equal((await shelfOrder(page, titles)).length, 1, `${what}: Favorites lists one book`);
      };
      const left = await awaitCollections(ctx, (list) => list.length === 1 && list[0].name === RENAMED && list[0].book_count === 1, 'one collection is left, renamed, with the book');
      const final = await getBook(ctx.rt, ctx.cookie, bookId);
      assert.deepEqual(final.collection_ids, [left[0].id], 'the book is in the renamed collection only');
      assert.equal((await getBook(ctx.rt, ctx.cookie, quiet.book_id)).id, quiet.book_id, 'the other book is untouched');
      await check('after the changes');
      await page.reload();
      await check('after a reload');
      await goView(page, VIEWS.all, 'All Books');
      await openDetails(page, original.title);
      assert.ok(await collectionCheckbox(page, RENAMED).isChecked(), 'Details shows the book in the renamed collection after a reload');
      assert.equal(await page.getByRole('checkbox', { name: new RegExp(`^${escapeRe(SECOND)}\\b`) }).count(), 0, 'Details no longer lists the deleted collection');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  test(`AC-004-6 [${channel}] at 1280 px, the reader edits a book's details, restores the file's values, sets Finished and a favourite, and organises it into two collections, one renamed and one deleted, with every dialog trapping focus and returning it, by keyboard`, async () => {
    await journey(channel, DESKTOP);
  });
  test(`AC-004-6 [${channel}] at 360 px, the reader edits a book's details, restores the file's values, sets Finished and a favourite, and organises it into two collections, one renamed and one deleted, with every dialog trapping focus and returning it, by pointer`, async () => {
    await journey(channel, NARROW);
  });
}

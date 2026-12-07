// AC-004-7 (LIB-06, D-029, D-025; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 7-9, Interfaces
// (the readnest-library channel, DELETE /api/books/:id), invariant I21), a browser journey in Chrome and Edge at 1280 px and
// 360 px against the production build: Delete book in an EPUB's Details asks for confirmation naming the book, saying its
// bookmarks, highlights, notes and reading position will be removed and that backups and copies are not changed, with
// Cancel focused; Cancel (and Escape) keep the book; confirming removes it from the library at once with a status message;
// a second tab reading that EPUB, and a third reading a TXT book deleted the same way, show "This book was deleted from
// your library" with Back to library and load nothing more from the book; after a restart the books are still gone and
// the library shows no cleanup pending.
//
// What the screen shows is read from the screen; what is hidden or removed is read from the API and the data folder. The
// accessible names relied on are listed at the head of helpers/library-ui.mjs and helpers/browser.mjs (reader), and:
//   Details has a button named "Delete book" (in main, at the end of the view)
//   its confirmation is a dialog or alertdialog whose name starts "Delete" (or that holds the text `Delete "<title>"?`),
//     with buttons Delete book and Cancel (Cancel has focus when it opens)
//   the status message `Deleted "<title>".` is text on the library screen after the delete
//   a reader tab that learns of the deletion shows the text "This book was deleted from your library" and a button or
//     link named "Back to library"
//   the sidebar's storage line says "Removing N book(s)…" while cleanup runs and "N deleted book(s) could not be fully
//     removed from this PC." with Retry when it failed; after a restart neither is shown.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { sendJson } from './helpers/annotations.mjs';
import { fixture, getBook, importReady, listBooks } from './helpers/books.mjs';
import { CHANNELS, DESKTOP, NARROW, contentFrame, readerUrl } from './helpers/browser.mjs';
import { bookFolder, deletions } from './helpers/deletion.mjs';
import { awaitShelf, dialogOf, escapeRe, exerciseDialog, mainText, nav, openDetails, openNav, withRestartableBrowserRuntime } from './helpers/library-ui.mjs';
import { awaitTxtText } from './helpers/reader.mjs';
import { waitFor } from './helpers/runtime.mjs';

const DELETE = /^Delete book\b/i;
const CANCEL = /^Cancel\b/i;
const DELETED_IN_READER = /This book was deleted from your library/i;
const QUIET_MS = 4000;

const deletedStatus = (title) => new RegExp(`Deleted\\s+["“]${escapeRe(title)}["”]\\.`);

/** Every successful response a tab gets for the book or from the content origin, with the time it came. */
function watchBook(page, rt, bookId) {
  const hits = [];
  page.on('response', (response) => {
    const url = response.url();
    if (response.status() < 400 && (url.includes(`/api/books/${bookId}`) || url.startsWith(`http://localhost:${rt.port}/`))) hits.push(`${response.request().method()} ${url} ${response.status()}`);
  });
  return hits;
}

const deleteButton = (page) => page.getByRole('main').first().getByRole('button', { name: DELETE }).first();
const confirmation = (page) => dialogOf(page, /^Delete\b/i).or(page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ hasText: /bookmarks, highlights, notes/i }).first()).first();

async function isHidden(ctx, bookId, what) {
  const response = await sendJson(ctx.rt, ctx.cookie, 'GET', `/api/books/${bookId}`);
  assert.equal(response.status, 404, `${what}: GET /api/books/${bookId} answers 404 (${response.status})`);
  assert.ok(!(await listBooks(ctx.rt, ctx.cookie)).some((b) => b.id === bookId), `${what}: the library list no longer holds the book`);
}

/** Opens the book's Details, asks to delete it, reads the question, and keeps it twice (Escape, Cancel) before the caller confirms. */
async function askAndKeep(ctx, book, by) {
  const { page } = ctx;
  await openDetails(page, book.title);
  await exerciseDialog(page, deleteButton(page), /^Delete\b/i, 'Delete book', by);

  await deleteButton(page).click();
  const dialog = confirmation(page);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Delete book opens a confirmation dialog'));
  const question = (await dialog.innerText()).replace(/\s+/g, ' ');
  assert.ok(question.includes(book.title), `the confirmation names the book (${question})`);
  for (const words of ['bookmarks', 'highlights', 'notes', 'reading position']) assert.ok(question.includes(words), `the confirmation says ${words} are removed (${question})`);
  assert.ok(/will be removed from this PC/i.test(question), `the confirmation says they are removed from this PC (${question})`);
  assert.ok(/Backups and copies you made are not changed/i.test(question), `the confirmation says backups and copies are not changed (${question})`);
  assert.ok(await dialog.getByRole('button', { name: CANCEL }).first().evaluate((el) => el === document.activeElement), 'Cancel has focus when the confirmation opens');
  assert.ok(await dialog.getByRole('button', { name: DELETE }).first().isVisible(), 'the confirmation has Delete book');

  await dialog.getByRole('button', { name: CANCEL }).first().click();
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('Cancel closes the confirmation'));
  assert.equal((await getBook(ctx.rt, ctx.cookie, book.id)).id, book.id, 'Cancel keeps the book');
  assert.ok(await page.getByRole('heading', { name: book.title, exact: true }).first().isVisible(), 'after Cancel the book is still on screen in Details');
}

async function confirmDelete(ctx, book) {
  const { page } = ctx;
  await deleteButton(page).click();
  const dialog = confirmation(page);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Delete book opens a confirmation dialog'));
  await dialog.getByRole('button', { name: DELETE }).first().click();
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('confirming closes the confirmation'));
  // Back in the library, with the status message, and the book gone at once.
  await page.getByText(deletedStatus(book.title)).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`confirming shows the status message Deleted "${book.title}".`));
  await isHidden(ctx, book.id, 'right after the delete');
}

/** The reader tab shows the deleted-book state and loads nothing more from the book. */
async function assertDeletedReader(page, hits, what) {
  const message = page.getByText(DELETED_IN_READER).first();
  try {
    await message.waitFor({ state: 'visible', timeout: 10_000 });
  } catch {
    await page.bringToFront(); // a tab also learns when it becomes visible (DES-0004 Interfaces)
    await message.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: the reader tab shows "This book was deleted from your library."`));
  }
  const back = page.getByRole('button', { name: /^Back to library\b/i }).or(page.getByRole('link', { name: /^Back to library\b/i })).first();
  await back.waitFor({ state: 'visible', timeout: 5000 }).catch(() => assert.fail(`${what}: the deleted-book state has Back to library`));
  const before = hits.length;
  await page.waitForTimeout(QUIET_MS);
  assert.deepEqual(hits.slice(before), [], `${what}: the tab loads nothing more from the deleted book`);
  return back;
}

async function journey(channel, viewport) {
  const by = viewport.width >= 1024 ? 'keyboard' : 'pointer';
  await withRestartableBrowserRuntime(
    channel,
    async (ctx) => {
      const { page } = ctx;
      const lantern = await importReady(ctx.rt, ctx.cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      const quiet = await importReady(ctx.rt, ctx.cookie, 'the-quiet-tide.txt', fixture('txt/the-quiet-tide.txt'));
      const salt = await importReady(ctx.rt, ctx.cookie, 'the-salt-road.epub', fixture('epub/the-salt-road.epub'));
      const epub = { ...(await getBook(ctx.rt, ctx.cookie, lantern.book_id)), id: lantern.book_id };
      const txt = { ...(await getBook(ctx.rt, ctx.cookie, quiet.book_id)), id: quiet.book_id };
      const kept = { ...(await getBook(ctx.rt, ctx.cookie, salt.book_id)), id: salt.book_id };
      const titles = [epub.title, txt.title, kept.title];

      // The library lists the three books; the EPUB and the TXT book are read in two more tabs of the same browser.
      await page.goto(`${ctx.rt.origin}/`);
      await awaitShelf(page, titles, titles, 'the library at first');
      const epubTab = await ctx.context.newPage();
      await epubTab.goto(readerUrl(ctx.rt, epub.id));
      await contentFrame(epubTab, ctx.rt);
      const epubHits = watchBook(epubTab, ctx.rt, epub.id);
      const txtTab = await ctx.context.newPage();
      await txtTab.goto(readerUrl(ctx.rt, txt.id));
      await awaitTxtText(txtTab);
      const txtHits = watchBook(txtTab, ctx.rt, txt.id);
      await page.bringToFront();

      // The EPUB: ask, keep it by Escape and by Cancel, then delete it.
      await askAndKeep(ctx, epub, by);
      await confirmDelete(ctx, epub);
      await awaitShelf(page, titles, [txt.title, kept.title], 'the library right after deleting the EPUB');
      assert.equal((await getBook(ctx.rt, ctx.cookie, txt.id)).id, txt.id, 'the other books are untouched');

      // The second tab, reading that EPUB, shows the deleted-book state.
      const back = await assertDeletedReader(epubTab, epubHits, 'the tab reading the deleted EPUB');
      await back.click();
      await epubTab.waitForURL(`${ctx.rt.origin}/`, { timeout: 10_000 }).catch(() => assert.fail('Back to library returns to the library'));
      await awaitShelf(epubTab, titles, [txt.title, kept.title], 'the library in the tab that was reading the EPUB');
      await epubTab.close();

      // The TXT book, deleted the same way, with the third tab reading it.
      await page.bringToFront();
      await awaitShelf(page, titles, [txt.title, kept.title], 'the library before deleting the TXT book');
      await askAndKeep(ctx, txt, by);
      await confirmDelete(ctx, txt);
      await awaitShelf(page, titles, [kept.title], 'the library right after deleting the TXT book');
      await assertDeletedReader(txtTab, txtHits, 'the tab reading the deleted TXT book');
      await txtTab.close();

      // The cleanup finishes, and a restart changes nothing: the books are gone, and no cleanup is pending.
      await waitFor(async () => (await deletions(ctx.rt, ctx.cookie)).length === 0 && !existsSync(bookFolder(ctx.rt, epub.id)) && !existsSync(bookFolder(ctx.rt, txt.id)), {
        what: 'the cleanup of both books to finish',
        timeoutMs: 30_000,
      }).catch(() => assert.fail('the cleanup of both deleted books finishes (no pending deletion, no folder left)'));
      await ctx.restart();
      for (const book of [epub, txt]) {
        await isHidden(ctx, book.id, 'after a restart');
        assert.ok(!existsSync(bookFolder(ctx.rt, book.id)), `after a restart: the folder of ${book.title} is gone`);
      }
      assert.equal((await getBook(ctx.rt, ctx.cookie, kept.id)).id, kept.id, 'after a restart the other book is still there');
      assert.deepEqual(await deletions(ctx.rt, ctx.cookie), [], 'after a restart no deletion is pending');
      await page.goto(`${ctx.rt.origin}/`);
      await awaitShelf(page, titles, [kept.title], 'the library after a restart');
      await openNav(page);
      assert.ok(await nav(page).isVisible(), 'the navigation is open');
      const shown = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
      assert.ok(!/Removing \d+ books?/i.test(shown), `after a restart the library shows no cleanup running (${shown.slice(0, 300)})`);
      assert.ok(!/could not be fully removed/i.test(shown), 'after a restart the library shows no failed cleanup');
      assert.ok(!(await mainText(page)).includes(epub.title) && !(await mainText(page)).includes(txt.title), 'the deleted books are not on the library screen');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  test(`AC-004-7 [${channel}] at 1280 px, the reader deletes an EPUB and a TXT book after a confirmation that can be cancelled, the open reader tabs stop at once, and the books stay gone after a restart, by keyboard`, async () => {
    await journey(channel, DESKTOP);
  });
  test(`AC-004-7 [${channel}] at 360 px, the reader deletes an EPUB and a TXT book after a confirmation that can be cancelled, the open reader tabs stop at once, and the books stay gone after a restart, by pointer`, async () => {
    await journey(channel, NARROW);
  });
}

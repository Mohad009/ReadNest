// AC-003-7 (READ-09, DES-0002 rule 7; docs/specs/DES-0003-bookmarks-notes-search.md, Behaviour 7, 8 and 10, I20), a
// browser journey in Chrome and Edge at 1280 px and at 360 px, in The Lantern Walk (corpus.LANTERN_NOTEREF,
// LANTERN_INTERNAL_LINK, LANTERN_EXTERNAL_LINK, LANTERN_EPUB_TYPE_NOTEREF):
// - activating a footnote reference, `role="doc-noteref"` (by pointer and by keyboard) and `epub:type="noteref"`,
//   shows the note's text in a dialog in the app with Close (Escape closes it too); the note stays hidden in the text,
//   the reader stays at the same passage, and no new reading position is saved (I20);
// - a link to another site is not followed: the frame stays on the book, and nothing opens until the app has asked;
//   declining opens nothing; agreeing opens the site in a new tab with no opener, and the reader stays where it was;
// - activating the internal link to chapter 3 moves the reader there and saves that position (I20); the toolbar shows
//   Back to where you were, which returns to the passage before the link, and that position saves in turn.
//
// Where the reader is comes from the screen (which paragraphs of the book frame are inside the window) and from the
// position it saves (GET /api/books/:id/progress). The accessible names relied on are those of helpers/browser.mjs and
// helpers/reader.mjs, and:
//   a footnote's dialog is a dialog or alertdialog in the app document holding the note's text and a button whose name
//     starts "Close"
//   the toolbar button is named "Back to where you were"
//   the app asks about a link to another site either with the browser's own confirm (its message holds the address,
//     as M-0002's does) or with a dialog or alertdialog holding the address, whose buttons start "Open" (or "Continue",
//     "Yes") and "Cancel" (or "Don't open", "Stay", "No")
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getProgress, importReady } from './helpers/books.mjs';
import { epubPublication } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, bookFrames, contentFrame, firstVisibleParagraph, paragraphOnScreen, readerUrl, withBrowserRuntime } from './helpers/browser.mjs';
import { activate, locateText } from './helpers/reader.mjs';

const NOTEREF = corpus.LANTERN_NOTEREF;
const OTHER_NOTEREF = corpus.LANTERN_EPUB_TYPE_NOTEREF;
const INTERNAL = corpus.LANTERN_INTERNAL_LINK;
const EXTERNAL = corpus.LANTERN_EXTERNAL_LINK;
const BACK = /^Back to where you were\b/i;
const SAVE_WAIT_MS = 20_000; // READ-10 saves at most every 5 s; allow for a slow CI runner
const QUIET_MS = 7000; // longer than READ-10's save interval: a save would have landed

function appDialog(page, text) {
  return page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ hasText: text }).first();
}

async function settledProgress(ctx) {
  await ctx.page.waitForTimeout(QUIET_MS);
  return getProgress(ctx.rt, ctx.cookie, ctx.bookId);
}

/** Waits for a new saved position (a higher revision than `after`'s) in the resource whose href matches `href`. */
async function awaitSavedIn(ctx, after, href, what) {
  let now;
  try {
    await waitFor(
      async () => {
        now = await getProgress(ctx.rt, ctx.cookie, ctx.bookId);
        return Boolean(now?.locator) && (!after || now.revision > after.revision) && href.test(String(now.locator.position?.href ?? ''));
      },
      { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
    );
  } catch {
    assert.fail(`${what}: a new position is saved in ${href} (saved: ${JSON.stringify(now?.locator?.position)}, revision ${now?.revision})`);
  }
  return now;
}

/** Clicks the middle of the first on-screen line of `where` (text in a book frame), as a reader's pointer would. */
async function clickText(page, rt, where, what) {
  const spot = await locateText(page, rt, where);
  assert.ok(spot?.onScreen, `${what} is on screen`);
  const r = spot.rects[0];
  await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
}

/** The book frame whose document holds the element with this id. */
async function frameHolding(page, rt, id) {
  for (const frame of bookFrames(page, rt)) {
    try {
      if (await frame.evaluate((i) => Boolean(document.getElementById(i)), id)) return frame;
    } catch {
      // a frame that went away while it was read
    }
  }
  return null;
}

/** True when the element with this id is rendered in some book frame (a hidden note is not). */
async function shownInText(page, rt, id) {
  for (const frame of bookFrames(page, rt)) {
    let shown;
    try {
      shown = await frame.evaluate((i) => {
        const el = document.getElementById(i);
        if (!el) return null;
        const style = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }, id);
    } catch {
      continue;
    }
    if (shown !== null) return shown;
  }
  return false;
}

/** Waits for the footnote dialog holding `note`, and checks it is in the app, shows the note as text, and fits. */
async function awaitNoteDialog(page, note, what) {
  const dialog = appDialog(page, note);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: a dialog in the app shows the note "${note}"`));
  const text = (await dialog.textContent()).replace(/\s+/g, ' ');
  assert.ok(text.includes(note), `${what}: the dialog shows the note's text (${JSON.stringify(text.slice(0, 200))})`);
  await dialog.getByRole('button', { name: /^Close\b/i }).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => assert.fail(`${what}: the dialog has Close`));
  const box = await dialog.boundingBox();
  const { width, height } = page.viewportSize();
  assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1 && box.y >= -1 && box.y + box.height <= height + 1, `${what}: the dialog fits in the window (${JSON.stringify(box)})`);
  if (width < 768) await assertNoHorizontalScroll(page, `${what} at ${width} px`);
  return dialog;
}

async function journey(channel, viewport) {
  const by = viewport.width >= 1024 ? 'keyboard' : 'pointer';
  await withBrowserRuntime(
    channel,
    async ({ rt, context, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      const ctx = { rt, page, cookie, bookId: book.book_id };
      const publication = await epubPublication(rt, cookie, book.book_id);
      for (const n of [1, 3]) assert.ok(publication.hrefs.some((h) => new RegExp(`chapter-${n}`).test(h)), `chapter ${n} is in the reading order`);
      const chapter1 = /chapter-1\b/;
      const chapter3 = /chapter-3\b/;

      // The browser's own dialogs are answered as `answer` says, and recorded; new tabs are recorded; the other
      // site is answered here, so nothing leaves the PC.
      const asked = [];
      let answer = 'dismiss';
      page.on('dialog', (dialog) => {
        asked.push(dialog.message());
        (answer === 'accept' ? dialog.accept() : dialog.dismiss()).catch(() => {});
      });
      const opened = [];
      context.on('page', (p) => opened.push(p));
      await context.route(`${new URL(EXTERNAL.href).origin}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Elsewhere</title><p>Elsewhere</p>' }));

      await page.goto(readerUrl(rt, book.book_id));
      const frame = await contentFrame(page, rt);
      await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
      await waitFor(async () => (await locateText(page, rt, { id: NOTEREF.paragraph, scroll: true }))?.onScreen, { what: 'the paragraph with the links on screen', timeoutMs: 15_000 });
      const before = await settledProgress(ctx);
      const startParagraph = await firstVisibleParagraph(page, rt);

      // A role="doc-noteref" footnote, by pointer: a dialog in the app, Close; the note stays hidden in the text.
      assert.equal(await shownInText(page, rt, 'note-2'), false, 'the doc-footnote aside is hidden in the text');
      assert.equal(await shownInText(page, rt, 'note-1'), false, 'the epub:type footnote aside is hidden in the text');
      await clickText(page, rt, { id: NOTEREF.id }, 'the doc-noteref footnote reference');
      let dialog = await awaitNoteDialog(page, NOTEREF.note, 'the doc-noteref footnote');
      assert.equal(asked.length, 0, `the footnote is not shown with the browser's own dialog (${asked.join(' | ')})`);
      await page.waitForTimeout(QUIET_MS);
      assert.equal(await firstVisibleParagraph(page, rt), startParagraph, 'the reader stays at the same passage while the note shows');
      assert.ok(await paragraphOnScreen(page, rt, NOTEREF.paragraph), 'the footnote reference is still on screen');
      assert.equal(await shownInText(page, rt, 'note-2'), false, 'the note stays hidden in the text');
      assert.deepEqual(await getProgress(rt, cookie, ctx.bookId), before, 'opening the footnote saved no reading position (I20)');
      await activate(page, 'pointer', /^Close\b/i, { within: dialog, what: "the footnote's Close" });
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('Close closes the footnote'));

      // The same footnote by keyboard: Enter on the reference, and Escape closes the dialog.
      const noteFrame = await frameHolding(page, rt, NOTEREF.id);
      assert.ok(noteFrame, 'the footnote reference is in a book frame');
      await noteFrame.focus(`#${NOTEREF.id}`);
      await page.keyboard.press('Enter');
      dialog = await awaitNoteDialog(page, NOTEREF.note, 'the footnote by keyboard');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('Escape closes the footnote'));
      assert.equal(await firstVisibleParagraph(page, rt), startParagraph, 'the reader is still at the same passage');

      // A link to another site: the app asks first; declined, nothing opens; agreed, a new tab with no opener.
      const linkQuestion = appDialog(page, new URL(EXTERNAL.href).host);
      async function awaitQuestion(since, what) {
        let kind = null;
        await waitFor(
          async () => {
            if (asked.length > since) kind = 'native';
            else if (await linkQuestion.isVisible()) kind = 'app';
            return kind !== null;
          },
          { what, timeoutMs: 10_000, intervalMs: 100 },
        ).catch(() => assert.fail(`${what}: the app asks before opening ${EXTERNAL.href} (new tabs: ${opened.map((p) => p.url()).join(', ') || 'none'})`));
        if (kind === 'native') assert.ok(asked[since].includes(EXTERNAL.href), `${what}: the question names the address (${JSON.stringify(asked[since])})`);
        else assert.ok((await linkQuestion.textContent()).includes(EXTERNAL.href), `${what}: the question names the address`);
        return kind;
      }
      const otherSiteFrames = () => page.frames().filter((f) => f.url().startsWith(new URL(EXTERNAL.href).origin));

      answer = 'dismiss';
      let since = asked.length;
      await clickText(page, rt, { id: EXTERNAL.from, exact: EXTERNAL.text }, 'the link to another site');
      let kind = await awaitQuestion(since, 'the link to another site');
      assert.equal(opened.length, 0, 'nothing opens before the reader agrees');
      if (kind === 'app') {
        await activate(page, 'pointer', /^(Cancel|Don.t open|Stay|No)\b/i, { within: linkQuestion, what: 'declining to open the site' });
        await linkQuestion.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('the question closes when declined'));
      }
      await page.waitForTimeout(1500);
      assert.equal(opened.length, 0, 'declined, the site does not open');
      assert.deepEqual(otherSiteFrames().map((f) => f.url()), [], 'the frame does not follow the link');
      assert.ok(frame.url().startsWith(`http://localhost:${rt.port}/r/`), 'the content frame stays on the book');
      assert.equal(page.url(), readerUrl(rt, book.book_id), 'the app stays on the reader');

      answer = 'accept';
      since = asked.length;
      await clickText(page, rt, { id: EXTERNAL.from, exact: EXTERNAL.text }, 'the link to another site');
      kind = await awaitQuestion(since, 'the link to another site, again');
      if (kind === 'app') await activate(page, 'pointer', /^(Open|Continue|Yes)\b/i, { within: linkQuestion, what: 'agreeing to open the site' });
      await waitFor(() => opened.length === 1 && opened[0].url() === EXTERNAL.href, { what: 'the site to open in a new tab', timeoutMs: 10_000 }).catch(() =>
        assert.fail(`agreed, the site opens in one new tab (${opened.map((p) => p.url()).join(', ') || 'none'})`),
      );
      assert.equal(await opened[0].evaluate(() => window.opener), null, 'the new tab has no opener (noopener)');
      await opened[0].close();
      assert.deepEqual(otherSiteFrames().map((f) => f.url()), [], 'the frame still does not follow the link');
      assert.equal(page.url(), readerUrl(rt, book.book_id), 'the app stays on the reader');
      assert.ok(await paragraphOnScreen(page, rt, NOTEREF.paragraph), 'the reader stays where it was');

      // The internal link: chapter 3, saved; Back to where you were returns to the passage before it, saved too.
      await clickText(page, rt, { id: INTERNAL.from, exact: INTERNAL.text }, 'the internal link');
      await waitFor(() => paragraphOnScreen(page, rt, INTERNAL.target), { what: 'the link target on screen', timeoutMs: 15_000 }).catch(() => assert.fail(`the internal link moves the reader to "${INTERNAL.targetText}"`));
      assert.equal(await paragraphOnScreen(page, rt, INTERNAL.from), false, 'the passage with the link has left the screen');
      const back = page.getByRole('button', { name: BACK }).first();
      await back.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the toolbar shows Back to where you were'));
      const atTarget = await awaitSavedIn(ctx, before, chapter3, 'the position the link moved to');
      await activate(page, by, BACK, { what: 'Back to where you were' });
      await waitFor(() => paragraphOnScreen(page, rt, INTERNAL.from), { what: 'the passage before the link on screen', timeoutMs: 15_000 }).catch(() => assert.fail('Back to where you were returns to the passage before the link'));
      assert.equal(await paragraphOnScreen(page, rt, INTERNAL.target), false, 'the link target has left the screen');
      await awaitSavedIn(ctx, atTarget, chapter1, 'the position Back returned to');

      // An epub:type="noteref" footnote: the same dialog, and no position saved.
      await waitFor(async () => (await locateText(page, rt, { id: OTHER_NOTEREF.id, scroll: true }))?.onScreen, { what: 'the epub:type footnote reference on screen', timeoutMs: 15_000 });
      const beforeOther = await settledProgress(ctx);
      const otherParagraph = await firstVisibleParagraph(page, rt);
      await clickText(page, rt, { id: OTHER_NOTEREF.id }, 'the epub:type footnote reference');
      dialog = await awaitNoteDialog(page, OTHER_NOTEREF.note, 'the epub:type footnote');
      await activate(page, 'pointer', /^Close\b/i, { within: dialog, what: "the footnote's Close" });
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('Close closes the footnote'));
      await page.waitForTimeout(QUIET_MS);
      assert.equal(await firstVisibleParagraph(page, rt), otherParagraph, 'the reader stays at the same passage');
      assert.deepEqual(await getProgress(rt, cookie, ctx.bookId), beforeOther, 'the epub:type footnote saved no reading position (I20)');
      assert.equal(asked.length, 2, 'the browser asked only the two questions about the other site');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  test(`AC-003-7 [${channel}] at 1280 px, in an EPUB a footnote shows its note in a dialog without moving the reader or saving a position, a link to another site opens only after the app asks, and an internal link moves to another chapter and Back to where you were returns, by keyboard where the app's controls are used`, async () => {
    await journey(channel, DESKTOP);
  });
  test(`AC-003-7 [${channel}] at 360 px, in an EPUB a footnote shows its note in a dialog without moving the reader or saving a position, a link to another site opens only after the app asks, and an internal link moves to another chapter and Back to where you were returns, by pointer`, async () => {
    await journey(channel, NARROW);
  });
}

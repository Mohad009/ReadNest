// AC-003-4 (ANN-01, READ-08, D-033; docs/specs/DES-0003-bookmarks-notes-search.md, Behaviour 1 and 10, UI states), a
// browser journey in Chrome and Edge: in a TXT, an EPUB and a PDF book the reader adds a bookmark with Bookmark this
// place, sees it in the Bookmarks panel with its label (the first words at the position, the chapter title, Page N),
// renames it, reads elsewhere, uses Go to and is back at the bookmarked passage or page (and that position saves as
// usual), deletes it without a confirmation, undoes the delete, and after a reload the bookmark is still listed.
// Each format runs at 1280 px by keyboard alone, checking the visible focus ring on every control it operates and the
// 300 px side panel, and at 360 px by pointer, where the panel opens as a sheet and nothing scrolls sideways.
//
// Reading elsewhere uses what M-0001 and M-0002 already give (scrolling, Contents, the page field); the bookmark steps
// are the ones operated by keyboard. Where the reader is comes from the screen (the passage in view) and from the
// position it saves (GET /api/books/:id/progress); the bookmarks from GET /api/books/:id/bookmarks. The accessible
// names relied on are listed in helpers/browser.mjs and helpers/reader.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getProgress, importReady } from './helpers/books.mjs';
import { listBookmarks, txtText } from './helpers/annotations.mjs';
import {
  CHANNELS,
  DESKTOP,
  NARROW,
  assertNoHorizontalScroll,
  bookFrames,
  contentFrame,
  firstVisibleParagraph,
  paragraphOnScreen,
  readerUrl,
  scrollBook,
  withBrowserRuntime,
} from './helpers/browser.mjs';
import { activate, assertPanelShape, awaitTxtText, firstVisibleTxtParagraph, focusByKeyboard, panel, scrollTxt, txtParagraphOnScreen } from './helpers/reader.mjs';

const SAVE_WAIT_MS = 20_000; // READ-10 saves at most every 5 s; allow for a slow CI runner
const UNDO_LABEL = /^Undo\b/;

/** Waits until the saved reading position satisfies `check`, and returns it. */
async function awaitProgress(ctx, check, what) {
  let progress;
  await waitFor(
    async () => {
      progress = await getProgress(ctx.rt, ctx.cookie, ctx.bookId);
      return Boolean(progress?.locator) && check(progress);
    },
    { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
  );
  return progress;
}

/** The book's bookmarks once there are `count` of them. */
async function awaitBookmarks(ctx, count, what) {
  let listed;
  await waitFor(
    async () => {
      listed = await listBookmarks(ctx.rt, ctx.cookie, ctx.bookId);
      return listed.length === count;
    },
    { what, timeoutMs: 10_000, intervalMs: 200 },
  );
  return listed;
}

async function contentsTo(page, title) {
  await page.getByRole('button', { name: 'Contents', exact: true }).click();
  await page.getByRole('link', { name: title }).or(page.getByRole('button', { name: title })).first().click();
}

async function pdfCanvases(page, rt) {
  let count = 0;
  for (const frame of bookFrames(page, rt)) {
    for (const canvas of await frame.locator('canvas').elementHandles().catch(() => [])) {
      const box = await canvas.boundingBox();
      if (box && box.width > 50 && box.height > 50) count += 1;
    }
  }
  return count;
}

async function enterPage(page, number) {
  const field = page.getByLabel('Page number');
  await field.fill(String(number));
  await field.press('Enter');
}

/**
 * Per format: the file, how to open it, where to bookmark (returning what identifies the place on screen), how to
 * check the bookmark the reader made there, where to read elsewhere, and how to tell the reader is back.
 */
const FORMATS = {
  TXT: {
    name: 'the-long-walk.txt',
    file: 'txt/the-long-walk.txt',
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await awaitTxtText(ctx.page, 'Passage 1.');
      ctx.text ??= await txtText(ctx.rt, ctx.cookie, ctx.bookId);
    },
    async toMark(ctx) {
      const before = await getProgress(ctx.rt, ctx.cookie, ctx.bookId);
      await scrollTxt(ctx.page, 6);
      await awaitProgress(ctx, (p) => p.revision > before.revision, 'a save after scrolling');
      await ctx.page.waitForTimeout(800);
      const first = await firstVisibleTxtParagraph(ctx.page);
      const key = /^Passage (\d+)\./.exec(first ?? '');
      assert.ok(key && Number(key[1]) > 3, `the reader moved past the opening: ${first?.slice(0, 40)}`);
      return { key: key[0], number: Number(key[1]) };
    },
    checkBookmark(ctx, bookmark, mark) {
      assert.equal(bookmark.locator.format, 'txt');
      const offset = bookmark.locator.position.text_offset;
      const at = /^Passage (\d+)\./.exec(ctx.text.slice(ctx.text.lastIndexOf('Passage ', offset)));
      assert.ok(at && Math.abs(Number(at[1]) - mark.number) <= 1, `the bookmark is at the passage in view (${mark.key}), not ${at?.[0]}`);
      // DES-0003 Behaviour 1: a TXT bookmark's label is the first words at the position.
      const words = bookmark.label.replace(/[….\s]+$/u, '').split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
      const near = ctx.text.slice(Math.max(0, offset - 80), offset + 400).replace(/\s+/g, ' ');
      assert.ok(words && near.includes(words), `the label "${bookmark.label}" is the first words at the position`);
    },
    async elsewhere(ctx, bookmark, mark) {
      await scrollTxt(ctx.page, 16);
      await awaitProgress(ctx, (p) => p.locator.position.text_offset > bookmark.locator.position.text_offset + 3000, 'a save well past the bookmark');
      assert.ok(!(await txtParagraphOnScreen(ctx.page, mark.key)), `${mark.key} is off screen after reading on`);
    },
    async back(ctx, bookmark, mark) {
      await waitFor(() => txtParagraphOnScreen(ctx.page, mark.key), { what: `${mark.key} on screen after Go to`, timeoutMs: 15_000 });
      await awaitProgress(ctx, (p) => Math.abs(p.locator.position.text_offset - bookmark.locator.position.text_offset) <= 400, 'the bookmarked position to be saved after Go to');
    },
  },
  EPUB: {
    name: 'the-lantern-walk.epub',
    file: 'epub/the-lantern-walk.epub',
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await firstVisibleParagraph(ctx.page, ctx.rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
    },
    async toMark(ctx) {
      await contentsTo(ctx.page, 'Chapter 2. The lettered stones');
      const jumped = await awaitProgress(ctx, (p) => /chapter-2/.test(p.locator.position.href), 'a save in chapter 2');
      await scrollBook(ctx.page, 2);
      await awaitProgress(ctx, (p) => p.revision > jumped.revision, 'a save after scrolling in chapter 2');
      await ctx.page.waitForTimeout(800);
      const passage = await firstVisibleParagraph(ctx.page, ctx.rt);
      assert.ok(Number(passage?.slice(1)) >= 61 && Number(passage?.slice(1)) <= 110, `a chapter 2 passage is in view: ${passage}`);
      return { passage };
    },
    checkBookmark(ctx, bookmark) {
      assert.equal(bookmark.locator.format, 'epub');
      assert.match(bookmark.locator.position.href, /chapter-2/, 'the bookmark is in chapter 2');
      assert.equal(bookmark.label, 'Chapter 2. The lettered stones', "an EPUB bookmark's label is the chapter title");
    },
    async elsewhere(ctx, bookmark, mark) {
      await contentsTo(ctx.page, 'Chapter 3. The hilltop');
      await awaitProgress(ctx, (p) => /chapter-3/.test(p.locator.position.href), 'a save in chapter 3');
      assert.ok(!(await paragraphOnScreen(ctx.page, ctx.rt, mark.passage)), `${mark.passage} is off screen in chapter 3`);
    },
    async back(ctx, bookmark, mark) {
      await waitFor(() => paragraphOnScreen(ctx.page, ctx.rt, mark.passage), { what: `${mark.passage} on screen after Go to`, timeoutMs: 15_000 });
      await awaitProgress(
        ctx,
        (p) => p.locator.position.href === bookmark.locator.position.href && Math.abs(p.locator.position.progression - bookmark.locator.position.progression) <= 0.1,
        'the bookmarked position to be saved after Go to',
      );
    },
  },
  PDF: {
    name: 'the-river-notebook.pdf',
    file: 'pdf/the-river-notebook.pdf',
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await pdfCanvases(ctx.page, ctx.rt)) > 0, { what: 'a rendered PDF page', timeoutMs: 30_000 });
    },
    async toMark(ctx) {
      await enterPage(ctx.page, 2);
      await awaitProgress(ctx, (p) => p.locator.position.page === 2, 'page 2 to be saved');
      return { page: 2 };
    },
    checkBookmark(ctx, bookmark) {
      assert.equal(bookmark.locator.format, 'pdf');
      assert.equal(bookmark.locator.position.page, 2, 'the bookmark is on page 2');
      assert.equal(bookmark.label, 'Page 2', "a PDF bookmark's label is its page");
    },
    async elsewhere(ctx) {
      await enterPage(ctx.page, corpus.RIVER_PAGES);
      await awaitProgress(ctx, (p) => p.locator.position.page === corpus.RIVER_PAGES, `page ${corpus.RIVER_PAGES} to be saved`);
    },
    async back(ctx) {
      await awaitProgress(ctx, (p) => p.locator.position.page === 2, 'page 2 to be saved after Go to');
      assert.equal(await ctx.page.getByLabel('Page number').inputValue(), '2', 'the page field shows page 2');
    },
  },
};

/** Opens the Bookmarks panel unless it is open, and checks its shape at this width. */
async function openPanel(ctx) {
  const bookmarks = panel(ctx.page, 'Bookmarks');
  if (!(await bookmarks.isVisible())) {
    await activate(ctx.page, ctx.by, 'Bookmarks', { what: 'the Bookmarks button' });
    await bookmarks.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the Bookmarks panel opens'));
  }
  await assertPanelShape(ctx.page, bookmarks, 'the Bookmarks panel');
  if (ctx.page.viewportSize().width < 768) await assertNoHorizontalScroll(ctx.page, 'the Bookmarks sheet');
  return bookmarks;
}

/** Closes the panel: Escape by keyboard, its Close button by pointer. */
async function closePanel(ctx, bookmarks) {
  if (ctx.by === 'keyboard') {
    // Escape closes the panel that has focus; bring focus back into it first if it left.
    if (!(await bookmarks.evaluate((el) => el.contains(document.activeElement)))) await focusByKeyboard(ctx.page, /^Go to\b/, { what: 'Go to, to bring focus into the panel' });
    await ctx.page.keyboard.press('Escape');
  } else await activate(ctx.page, ctx.by, /^Close\b/i, { within: bookmarks, what: "the Bookmarks panel's Close button" });
  await bookmarks.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('the Bookmarks panel closes'));
}

async function journey(channel, format, by, viewport) {
  const spec = FORMATS[format];
  await withBrowserRuntime(
    channel,
    async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, spec.name, fixture(spec.file));
      const ctx = { rt, page, cookie, bookId: book.book_id, by };
      await spec.open(ctx);
      const mark = await spec.toMark(ctx);

      // Add.
      await activate(page, by, 'Bookmark this place', { what: 'Bookmark this place' });
      const [bookmark] = await awaitBookmarks(ctx, 1, 'the bookmark to be saved');
      spec.checkBookmark(ctx, bookmark, mark);
      assert.ok(bookmark.label.length >= 1 && bookmark.label.length <= 200, `the label is 1 to 200 characters (${bookmark.label.length})`);

      // Listed with its label.
      let bookmarks = await openPanel(ctx);
      await bookmarks.getByText(bookmark.label, { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 });

      // Rename.
      const label = `My place in the ${format} book`;
      await activate(page, by, /^Rename\b/, { within: bookmarks, what: 'Rename' });
      const field = await page.evaluate(() => {
        const el = document.activeElement;
        return el ? { tag: el.tagName, type: el.getAttribute('type'), value: 'value' in el ? el.value : null } : null;
      });
      assert.ok(field && (field.tag === 'TEXTAREA' || (field.tag === 'INPUT' && [null, 'text'].includes(field.type))), `Rename puts focus in a text field (${JSON.stringify(field)})`);
      assert.equal(field.value, bookmark.label, 'the field holds the current label');
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.type(label);
      await page.keyboard.press('Enter');
      let renamed;
      await waitFor(
        async () => {
          [renamed] = await listBookmarks(rt, cookie, ctx.bookId);
          return renamed?.label === label;
        },
        { what: 'the new label to be saved', timeoutMs: 10_000, intervalMs: 200 },
      );
      assert.equal(renamed.id, bookmark.id, 'the rename keeps the bookmark');
      assert.ok(renamed.revision > bookmark.revision);
      await bookmarks.getByText(label).first().waitFor({ state: 'visible', timeout: 10_000 });

      // Read elsewhere, then Go to.
      await closePanel(ctx, bookmarks);
      await spec.elsewhere(ctx, bookmark, mark);
      bookmarks = await openPanel(ctx);
      await activate(page, by, /^Go to\b/, { within: bookmarks, what: 'Go to' });
      await spec.back(ctx, bookmark, mark);

      // Delete without a confirmation, then Undo within its 8 seconds.
      bookmarks = await openPanel(ctx);
      await activate(page, by, /^Delete\b/, { within: bookmarks, what: 'Delete' });
      await awaitBookmarks(ctx, 0, 'the delete to be saved, with no confirmation asked');
      await waitFor(async () => (await bookmarks.getByText(label).count()) === 0, { what: 'the entry to leave the panel', timeoutMs: 5000 });
      await bookmarks.getByText('No bookmarks yet.').waitFor({ state: 'visible', timeout: 5000 });
      await activate(page, by, UNDO_LABEL, { what: 'Undo', timeout: 5000 });
      const [restored] = await awaitBookmarks(ctx, 1, 'Undo to recreate the bookmark');
      assert.equal(restored.label, label, 'Undo brings back the renamed label');
      assert.deepEqual(restored.locator, bookmark.locator, 'Undo brings back the same place');
      await bookmarks.getByText(label).first().waitFor({ state: 'visible', timeout: 10_000 });

      // After a reload the bookmark is still listed.
      await page.reload();
      await spec.open(ctx);
      bookmarks = await openPanel(ctx);
      await bookmarks.getByText(label).first().waitFor({ state: 'visible', timeout: 10_000 });
      assert.deepEqual((await listBookmarks(rt, cookie, ctx.bookId)).map((b) => [b.label, b.locator]), [[label, bookmark.locator]], 'one bookmark, as it was before the reload');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  for (const format of Object.keys(FORMATS)) {
    test(`AC-003-4 [${channel}] a ${format} bookmark is added, listed, renamed, gone to, deleted and restored with Undo, and still listed after a reload, by keyboard with visible focus at 1280 px`, async () => {
      await journey(channel, format, 'keyboard', DESKTOP);
    });

    test(`AC-003-4 [${channel}] a ${format} bookmark is added, listed, renamed, gone to, deleted and restored with Undo, and still listed after a reload, by pointer at 360 px with the panel as a sheet`, async () => {
      await journey(channel, format, 'pointer', NARROW);
    });
  }
}

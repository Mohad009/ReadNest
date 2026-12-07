// AC-002-8 (READ-01/04/05/08/10, D-029, D-033; docs/specs/DES-0002-epub-pdf-content-frame.md, Behaviour 3, 5, 7 and 8),
// a browser journey in Chrome and Edge at 1280 px and 360 px: a PDF opens in the frame; page entry, zoom, fit width
// and fit page, and the outline work; no text-size or font control is offered; the image-only PDF shows its
// no-selectable-text note; reloading reopens at the saved page and position. The accessible names relied on are
// listed in helpers/browser.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getProgress, importReady } from './helpers/books.mjs';
import { CHANNELS, NARROW, assertNoHorizontalScroll, bookFrames, contentFrame, readerUrl, scrollBook, withBrowserRuntime } from './helpers/browser.mjs';

const SAVE_WAIT_MS = 20_000;

async function openPdf(page, rt, bookId) {
  await page.goto(readerUrl(rt, bookId));
  const frame = await contentFrame(page, rt);
  await waitFor(async () => (await renderedPages(page, rt)).length > 0, { what: 'a rendered PDF page', timeoutMs: 30_000 });
  return frame;
}

/** Bounding boxes of the visible PDF page canvases, in page coordinates. */
async function renderedPages(page, rt) {
  const boxes = [];
  for (const frame of bookFrames(page, rt)) {
    const canvases = await frame.locator('canvas').elementHandles().catch(() => []);
    for (const canvas of canvases) {
      const box = await canvas.boundingBox();
      if (box && box.width > 50 && box.height > 50) boxes.push(box);
    }
  }
  return boxes;
}

async function awaitSavedPage(rt, cookie, bookId, pageNumber, what) {
  let progress;
  await waitFor(
    async () => {
      progress = await getProgress(rt, cookie, bookId);
      return progress.locator?.position?.page === pageNumber;
    },
    { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
  );
  return progress;
}

for (const channel of CHANNELS) {
  test(`AC-002-8 [${channel}] page entry and the outline move through the PDF and the page is saved`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
      const frame = await openPdf(page, rt, book.book_id);
      assert.equal(new URL(frame.url()).origin, `http://localhost:${rt.port}`, 'the PDF renders on the content origin');

      const pageNumber = page.getByLabel('Page number');
      await pageNumber.fill('3');
      await pageNumber.press('Enter');
      await awaitSavedPage(rt, cookie, book.book_id, 3, 'page 3 to be saved after page entry');
      await assert.doesNotReject(page.getByText(`of ${corpus.RIVER_PAGES}`).first().waitFor({ timeout: 5000 }), `the page count (of ${corpus.RIVER_PAGES}) is shown`);

      await page.getByRole('button', { name: 'Contents' }).click();
      await page.getByRole('link', { name: corpus.RIVER_OUTLINE[1] }).or(page.getByRole('button', { name: corpus.RIVER_OUTLINE[1] })).first().click();
      await awaitSavedPage(rt, cookie, book.book_id, 2, 'page 2 to be saved after the outline jump');
      assert.equal(await pageNumber.inputValue(), '2', 'the page field follows the outline jump');
    });
  });

  test(`AC-002-8 [${channel}] zoom in, zoom out, fit width and fit page change the page size`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
      await openPdf(page, rt, book.book_id);
      const frameBox = await page.locator('iframe[title="Book content"]').boundingBox();
      const widthNow = async () => (await renderedPages(page, rt))[0]?.width ?? 0;

      const start = await widthNow();
      await page.getByRole('button', { name: 'Zoom in' }).click();
      await waitFor(async () => (await widthNow()) > start * 1.05, { what: 'zoom in to enlarge the page', timeoutMs: 10_000 });
      const zoomed = await widthNow();
      await page.getByRole('button', { name: 'Zoom out' }).click();
      await waitFor(async () => (await widthNow()) < zoomed * 0.95, { what: 'zoom out to shrink the page', timeoutMs: 10_000 });

      await page.getByRole('button', { name: 'Fit width' }).click();
      await waitFor(async () => (await widthNow()) > frameBox.width * 0.8 && (await widthNow()) <= frameBox.width * 1.01, { what: 'fit width to fill the frame width', timeoutMs: 10_000 });
      await page.getByRole('button', { name: 'Fit page' }).click();
      await waitFor(
        async () => {
          const [first] = await renderedPages(page, rt);
          return first && first.height <= frameBox.height * 1.01 && first.height > frameBox.height * 0.6;
        },
        { what: 'fit page to show a whole page', timeoutMs: 10_000 },
      );
    });
  });

  test(`AC-002-8 [${channel}] the PDF reader offers no text-size or font control`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
      await openPdf(page, rt, book.book_id);
      const appearance = page.getByRole('button', { name: 'Appearance' });
      if (await appearance.count()) await appearance.first().click();
      assert.equal(await page.getByLabel('Text size').count(), 0, 'no text-size control for a PDF (READ-05)');
      assert.equal(await page.getByRole('radiogroup', { name: 'Font' }).count(), 0, 'no font control for a PDF');
      assert.equal(await page.getByLabel('Line spacing').count(), 0, 'no line-spacing control for a PDF');
    });
  });

  test(`AC-002-8 [${channel}] an image-only PDF opens and says it has no selectable text`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'pictures-of-the-weir.pdf', fixture('pdf/pictures-of-the-weir.pdf'));
      await openPdf(page, rt, book.book_id);
      await assert.doesNotReject(page.getByText('This PDF has no selectable text.').first().waitFor({ timeout: 15_000 }));
    });
  });

  test(`AC-002-8 [${channel}] reloading reopens the PDF at the saved page and position`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
      await openPdf(page, rt, book.book_id);
      const pageNumber = page.getByLabel('Page number');
      await pageNumber.fill('2');
      await pageNumber.press('Enter');
      await awaitSavedPage(rt, cookie, book.book_id, 2, 'page 2 to be saved');

      // Move part-way down page 2, so the position within the page is something a reader could lose.
      let saved;
      await waitFor(
        async () => {
          await scrollBook(page, 1, 120);
          saved = await getProgress(rt, cookie, book.book_id);
          const at = saved.locator?.position;
          return at?.page === 2 && at.offset_y >= 0.2 && at.offset_y <= 0.8;
        },
        { what: 'a saved position part-way down page 2', timeoutMs: 60_000, intervalMs: 1500 },
      );
      await page.waitForTimeout(6000);
      saved = await getProgress(rt, cookie, book.book_id);

      await page.reload();
      await contentFrame(page, rt);
      await waitFor(async () => (await page.getByLabel('Page number').inputValue().catch(() => '')) === '2', { what: 'the reader to reopen at page 2', timeoutMs: 30_000 });
      await page.waitForTimeout(1500);
      // Nothing is saved until the reader moves (DES-0001); a small move then saves where the reopened reader is.
      await scrollBook(page, 1, 40);
      let after;
      await waitFor(
        async () => {
          after = await getProgress(rt, cookie, book.book_id);
          return after.revision > saved.revision;
        },
        { what: 'a save after a small move', timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
      );
      assert.equal(after.locator.position.page, 2, 'still on page 2');
      assert.ok(
        Math.abs(after.locator.position.offset_y - saved.locator.position.offset_y) <= 0.1,
        `the reader reopened where it was on the page (${saved.locator.position.offset_y} then ${after.locator.position.offset_y})`,
      );
    });
  });

  test(`AC-002-8 [${channel}] the PDF reader works at 360 px without sideways scrolling of the page`, async () => {
    await withBrowserRuntime(
      channel,
      async ({ rt, page, cookie }) => {
        const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
        await openPdf(page, rt, book.book_id);
        await assertNoHorizontalScroll(page, 'the PDF reader at 360 px');
        for (const name of ['Back to library', 'Contents', 'Zoom in', 'Zoom out']) {
          await assert.doesNotReject(page.getByRole('button', { name }).first().waitFor({ state: 'visible', timeout: 5000 }), `${name} is visible at 360 px`);
        }
        await assert.doesNotReject(page.getByLabel('Page number').waitFor({ state: 'visible', timeout: 5000 }), 'page entry is visible at 360 px');
      },
      { viewport: NARROW },
    );
  });
}

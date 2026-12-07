// AC-002-7 (READ-01/02/03/04/07/08, D-029, D-033; docs/specs/DES-0002-epub-pdf-content-frame.md, Behaviour 3, 4 and
// 6-8, rules 6-7, invariants I8 and I13), a browser journey in Chrome and Edge at 1280 px and 360 px: an EPUB opens
// with its content in a frame on the content origin; a hostile EPUB runs no script and the frame cannot fetch the
// app API; the contents panel jumps to a chapter; changing text size, font, line spacing, width and page colour keeps
// the same passage and leaves the saved position unchanged; the Arabic EPUB reads right to left and the direction
// override applies; reloading reopens at the saved passage; every control is reachable by keyboard; nothing scrolls
// the page horizontally at 360 px. The accessible names relied on are listed in helpers/browser.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request, waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getBook, getProgress, importReady } from './helpers/books.mjs';
import {
  CHANNELS,
  NARROW,
  assertNoHorizontalScroll,
  bookDirections,
  bookFrames,
  collectConsole,
  contentFrame,
  firstVisibleParagraph,
  paragraphOnScreen,
  readerUrl,
  scrollBook,
  tabThrough,
  withBrowserRuntime,
} from './helpers/browser.mjs';

const SAVE_WAIT_MS = 20_000; // READ-10 saves at most every 5 s; allow for a slow CI runner

/** Waits until the saved position has moved past `revision`, and returns it. */
async function awaitSavedAfter(rt, cookie, bookId, revision, what = 'a saved position') {
  let progress;
  await waitFor(
    async () => {
      progress = await getProgress(rt, cookie, bookId);
      return progress.revision > revision;
    },
    { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
  );
  return progress;
}

async function openReader(page, rt, bookId) {
  await page.goto(readerUrl(rt, bookId));
  const frame = await contentFrame(page, rt);
  await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
  return frame;
}

for (const channel of CHANNELS) {
  test(`AC-002-7 [${channel}] an EPUB opens in a frame on the content origin that cannot reach the app API or its cookie`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      const frame = await openReader(page, rt, book.book_id);
      assert.equal(new URL(frame.url()).origin, `http://localhost:${rt.port}`, 'the frame document is on the content origin');
      assert.notEqual(new URL(page.url()).origin, new URL(frame.url()).origin, 'app and content are different origins');

      let probed = 0;
      for (const bookFrame of bookFrames(page, rt)) {
        const probe = await bookFrame
          .evaluate(async (port) => {
            const attempt = async (init) => {
              try {
                await fetch(`http://127.0.0.1:${port}/api/books`, init);
                return 'reached';
              } catch {
                return 'blocked';
              }
            };
            return { cors: await attempt({ credentials: 'include' }), opaque: await attempt({ mode: 'no-cors', credentials: 'include' }), cookie: document.cookie };
          }, rt.port)
          .catch(() => null);
        if (!probe) continue;
        probed += 1;
        assert.equal(probe.cors, 'blocked', `${bookFrame.url()}: the frame cannot fetch the app API`);
        assert.equal(probe.opaque, 'blocked', `${bookFrame.url()}: not even an opaque request leaves the frame (CSP connect-src)`);
        assert.equal(probe.cookie, '', `${bookFrame.url()}: no cookie is visible in the frame`);
      }
      assert.ok(probed >= 1, 'at least the content frame was probed');
    });
  });

  test(`AC-002-7 [${channel}] a hostile EPUB runs no script and loads nothing remote`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, context, cookie }) => {
      const consoleLines = collectConsole(page);
      const remote = [];
      context.on('request', (request) => {
        const url = new URL(request.url());
        if (!['127.0.0.1', 'localhost'].includes(url.hostname) && !['blob:', 'data:'].includes(url.protocol)) remote.push(request.url());
      });
      await page.addInitScript((marker) => {
        window.__hostileMessages = [];
        window.addEventListener('message', (event) => {
          if (event.data && event.data.type === marker) window.__hostileMessages.push(event.origin);
        });
      }, corpus.HOSTILE_MARKER);
      const book = await importReady(rt, cookie, 'hostile-careful-reader.epub', fixture('epub/hostile-careful-reader.epub'));
      await openReader(page, rt, book.book_id);
      await scrollBook(page, 4);
      await page.getByRole('button', { name: 'Next chapter' }).click();
      await page.waitForTimeout(2000);
      for (const line of consoleLines) assert.ok(!line.includes(corpus.HOSTILE_MARKER), `a publication script ran: ${line}`);
      assert.deepEqual(await page.evaluate(() => window.__hostileMessages), [], 'no message from a publication script reached the app');
      assert.deepEqual(remote, [], 'no remote resource was requested');
    });
  });

  test(`AC-002-7 [${channel}] the contents panel jumps to a chapter and the position is saved there`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      await openReader(page, rt, book.book_id);
      const before = await getProgress(rt, cookie, book.book_id);
      await page.getByRole('button', { name: 'Contents' }).click();
      await page.getByRole('link', { name: 'Chapter 3. The hilltop' }).or(page.getByRole('button', { name: 'Chapter 3. The hilltop' })).first().click();
      const saved = await awaitSavedAfter(rt, cookie, book.book_id, before.revision, 'a save after the jump');
      assert.match(saved.locator.position.href, /chapter-3/, `the saved position is in chapter 3: ${saved.locator.position.href}`);
      const id = await firstVisibleParagraph(page, rt);
      assert.ok(Number(id?.slice(1)) >= 111, `a chapter 3 passage is on screen: ${id}`);
    });
  });

  test(`AC-002-7 [${channel}] appearance changes keep the same passage and leave the saved position unchanged`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      await openReader(page, rt, book.book_id);
      await scrollBook(page, 8);
      const saved = await awaitSavedAfter(rt, cookie, book.book_id, 0, 'a save after scrolling');
      await page.waitForTimeout(6000); // let any trailing save land
      const settled = await getProgress(rt, cookie, book.book_id);
      const passage = await firstVisibleParagraph(page, rt);
      assert.ok(passage, 'a passage is on screen before the changes');
      assert.ok(saved.revision >= 1);

      const prefsBefore = (await request(rt, { path: '/api/preferences', cookie })).json().data;
      await page.getByRole('button', { name: 'Appearance' }).click();
      const textSize = page.getByLabel('Text size');
      await textSize.focus();
      for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowUp');
      await page.getByRole('radiogroup', { name: 'Font' }).getByRole('radio', { name: 'Sans' }).check();
      const lineSpacing = page.getByLabel('Line spacing');
      await lineSpacing.focus();
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
      await page.getByRole('radiogroup', { name: 'Page width' }).getByRole('radio', { name: 'Wide' }).check();
      await page.getByRole('radiogroup', { name: 'Page colour' }).getByRole('radio', { name: 'Sepia' }).check();
      await page.waitForTimeout(6000);

      assert.ok(await paragraphOnScreen(page, rt, passage), `the passage ${passage} is still on screen after the changes`);
      assert.deepEqual(await getProgress(rt, cookie, book.book_id), settled, 'the saved position did not change (I13)');
      const prefsAfter = (await request(rt, { path: '/api/preferences', cookie })).json().data;
      assert.ok(prefsAfter.font_size > prefsBefore.font_size, 'the larger text size is saved');
      assert.equal(prefsAfter.font_family, 'sans');
      assert.equal(prefsAfter.page_width, 'wide');
      assert.equal(prefsAfter.theme, 'sepia');
      assert.ok(prefsAfter.line_height > prefsBefore.line_height, 'the wider line spacing is saved');
    });
  });

  test(`AC-002-7 [${channel}] the Arabic EPUB reads right to left and the direction override applies`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'arabic-lantern.epub', fixture('epub/arabic-lantern.epub'));
      await openReader(page, rt, book.book_id);
      const before = await bookDirections(page, rt);
      assert.ok(before.length > 0 && before.every((d) => d === 'rtl'), `the Arabic text is right to left: ${before}`);
      await page.getByRole('button', { name: 'Appearance' }).click();
      await page.getByRole('radiogroup', { name: 'Direction' }).getByRole('radio', { name: 'Left to right' }).check();
      await waitFor(async () => (await bookDirections(page, rt)).every((d) => d === 'ltr'), { what: 'the override to apply', timeoutMs: 15_000 });
      await waitFor(async () => (await getBook(rt, cookie, book.book_id)).direction_override === 'ltr', { what: 'the override to be saved', timeoutMs: SAVE_WAIT_MS });
    });
  });

  test(`AC-002-7 [${channel}] reloading reopens the EPUB at the saved passage`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      await openReader(page, rt, book.book_id);
      await scrollBook(page, 10);
      await awaitSavedAfter(rt, cookie, book.book_id, 0, 'a save after scrolling');
      await page.waitForTimeout(6000);
      const passage = await firstVisibleParagraph(page, rt);
      assert.ok(Number(passage?.slice(1)) > 3, `the reader moved past the opening: ${passage}`);
      await page.reload();
      await contentFrame(page, rt);
      await waitFor(async () => paragraphOnScreen(page, rt, passage), { what: `passage ${passage} on screen after reload`, timeoutMs: 30_000 });
    });
  });

  test(`AC-002-7 [${channel}] every reader control is reachable by keyboard and nothing scrolls sideways at 360 px`, async () => {
    await withBrowserRuntime(
      channel,
      async ({ rt, page, cookie }) => {
        const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
        await openReader(page, rt, book.book_id);
        await assertNoHorizontalScroll(page, 'the EPUB reader at 360 px');
        const toolbar = ['Back to library', 'Contents', 'Appearance', 'Previous chapter', 'Next chapter'];
        for (const name of toolbar) {
          await assert.doesNotReject(page.getByRole('button', { name }).waitFor({ state: 'visible', timeout: 5000 }), `${name} is visible at 360 px (P-013: every tool)`);
        }
        assert.ok(await page.getByText(corpus.LANTERN_TITLE).first().isVisible(), 'the title stays visible at 360 px (P-013)');

        // From the start of the document, Tab alone reaches every toolbar control.
        await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
        const seen = await tabThrough(page, toolbar);
        for (const name of toolbar) assert.ok(seen.has(name), `${name} takes keyboard focus (seen: ${[...seen].join(', ')})`);

        // The contents panel's entries.
        await page.getByRole('button', { name: 'Contents' }).focus();
        await page.keyboard.press('Enter');
        const entries = await tabThrough(page, ['Chapter 1. The harbour steps'], 30);
        assert.ok(entries.has('Chapter 1. The harbour steps'), `a contents entry takes keyboard focus (seen: ${[...entries].join(', ')})`);
        await page.keyboard.press('Escape');

        // Every Appearance control.
        await page.getByRole('button', { name: 'Appearance' }).focus();
        await page.keyboard.press('Enter');
        const panel = ['Text size', 'Line spacing', 'group:Page colour', 'group:Font', 'group:Page width', 'group:Direction'];
        const panelSeen = await tabThrough(page, panel, 60);
        for (const name of panel) assert.ok(panelSeen.has(name), `${name} takes keyboard focus (seen: ${[...panelSeen].join(', ')})`);
        await assertNoHorizontalScroll(page, 'the Appearance panel at 360 px');
      },
      { viewport: NARROW },
    );
  });
}

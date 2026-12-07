// AC-006-4 (M-0006; the M-0004 and M-0005 walks' console errors), a browser journey in Chrome and Edge: opening an EPUB and
// changing chapter logs no refusal of Readium's <base> by the content origin's `base-uri 'none'`, and no "Ignoring" warning
// from Readium for the app's own messages to the content frame (decorations, go-chapter) (T-0049). The content frame's policy is
// unchanged; the browser's warning about a frame with both allow-scripts and allow-same-origin is expected (see epub-reader.tsx)
// and is not checked here. And the app's pages name an icon, so the browser no longer asks for /favicon.ico (a 404) (T-0050).
// And a book's More actions menu has Download original and Export notes…, as Details has (T-0051), at 1280 and 360 px: the
// original comes down as imported, Export notes asks the format in a dialog that keeps focus and gives it back to the menu's button.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { request, waitFor } from './helpers/runtime.mjs';
import { fixture, importReady, listBooks, operationId, sha256 } from './helpers/books.mjs';
import { expectData, find, postAnnotation, tabId, txtRange, txtText } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, collectConsole, contentFrame, firstVisibleParagraph, readerUrl, withBrowserRuntime } from './helpers/browser.mjs';
import { awaitShelf, dialogOf } from './helpers/library-ui.mjs';

/** Console lines T-0049 removed: the base-uri refusal and Readium's "Ignoring" for a message that is not its own. */
function readerNoise(lines) {
  return lines.filter((line) => /base URI|base-uri/i.test(line) || /^Ignoring\b/.test(line));
}

for (const channel of CHANNELS) {
  test(`AC-006-4 [${channel}] opening an EPUB and changing chapter logs no base-uri refusal and no "Ignoring" from the content frame`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const lines = collectConsole(page);
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
      await page.goto(readerUrl(rt, book.book_id));
      await contentFrame(page, rt);
      await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
      const first = await firstVisibleParagraph(page, rt);

      await page.getByRole('button', { name: 'Next chapter' }).click();
      await waitFor(async () => {
        const now = await firstVisibleParagraph(page, rt);
        return now !== null && now !== first;
      }, { what: 'the next chapter on screen', timeoutMs: 30_000 });
      await page.getByRole('button', { name: 'Previous chapter' }).click();
      await page.waitForTimeout(2000); // let the chapters either side load, each one a content document

      assert.deepEqual(readerNoise(lines), [], `the reader logged:\n${readerNoise(lines).join('\n')}`);
    });
  });
}

for (const channel of CHANNELS) {
  test(`AC-006-4 [${channel}] the app's pages name an icon that loads, and the browser does not ask for /favicon.ico`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const lines = collectConsole(page);
      const asked = [];
      page.on('request', (req) => asked.push(new URL(req.url()).pathname));
      await page.goto(`http://127.0.0.1:${rt.port}/backup`);
      await page.waitForLoadState('networkidle');
      await page.goto(`http://127.0.0.1:${rt.port}/`);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(1000); // the browser asks for an icon after the page has loaded

      assert.ok(!asked.includes('/favicon.ico'), 'the browser did not ask for /favicon.ico');
      const notFound = lines.filter((line) => /status of 404/.test(line));
      assert.deepEqual(notFound, [], `the pages logged:\n${notFound.join('\n')}`);

      const href = await page.locator('head link[rel="icon"]').first().getAttribute('href', { timeout: 1000 });
      assert.ok(href, 'the page names an icon');
      const iconUrl = new URL(href, `http://127.0.0.1:${rt.port}/`);
      const icon = await request(rt, { path: iconUrl.pathname + iconUrl.search, cookie });
      assert.equal(icon.status, 200, `the icon ${href} loads`);
      assert.match(String(icon.headers['content-type']), /^image\/svg\+xml/);
    });
  });
}

/** Clicks `control` and returns the browser download it starts, saved under `dir`. */
async function downloadFrom(page, control, dir, what) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), control.click()]).catch((error) => assert.fail(`${what} starts a download (${error.message})`));
  const file = path.join(dir, download.suggestedFilename());
  await download.saveAs(file);
  assert.equal(await download.failure(), null, `${what}: the download completes`);
  return { name: download.suggestedFilename(), bytes: readFileSync(file) };
}

const isFocused = (locator) => locator.evaluate((el) => el === document.activeElement);

for (const channel of CHANNELS) {
  for (const viewport of [DESKTOP, NARROW]) {
    test(`AC-006-4 [${channel}] at ${viewport.width} px a book's More actions menu downloads the original and exports its notes`, async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'readnest-ac-006-4-'));
      try {
        await withBrowserRuntime(
          channel,
          async ({ rt, page, cookie }) => {
            const bytes = fixture('txt/the-quiet-tide.txt');
            const id = (await importReady(rt, cookie, 'the-quiet-tide.txt', bytes)).book_id;
            const title = (await listBooks(rt, cookie)).find((book) => book.id === id).title;
            const text = await txtText(rt, cookie, id);
            const span = find(text, 'Every morning the tide went out');
            expectData(
              await postAnnotation(rt, cookie, id, { operation_id: operationId('hl'), tab_id: tabId(), range: txtRange(sha256(bytes), text, span.start, span.end), color: 'blue', note: 'Low water.' }),
              201,
              'a highlight with a note',
            );

            await page.goto(`${rt.origin}/`);
            await awaitShelf(page, [title], [title], 'the library');
            const more = page.getByRole('button', { name: `More actions for ${title}`, exact: true }).first();
            const item = (name) => page.getByRole('menuitem', { name, exact: true }).first();

            // Download original: the same bytes, under the file's name; the menu closes and focus goes back to its button.
            await more.click();
            const original = await downloadFrom(page, item('Download original'), dir, 'Download original from the menu');
            assert.equal(original.name, 'the-quiet-tide.txt', 'the original is offered under its file name');
            assert.equal(sha256(original.bytes), sha256(bytes), 'the original comes down exactly as imported');
            await page.getByRole('menu').first().waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('the menu closes after Download original'));
            await waitFor(() => isFocused(more), { what: 'focus back on More actions after Download original', timeoutMs: 3000 });

            // Export notes…: a dialog that keeps focus; Escape closes it and focus goes back to the menu's button.
            await more.click();
            await item('Export notes…').click();
            const dialog = dialogOf(page, 'Export notes');
            await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Export notes… opens a dialog named Export notes'));
            const inside = () => dialog.evaluate((el) => el.contains(document.activeElement));
            await waitFor(inside, { what: 'focus inside the Export notes dialog', timeoutMs: 3000 });
            for (const key of ['Tab', 'Shift+Tab']) {
              for (let i = 0; i < 6; i++) {
                await page.keyboard.press(key);
                assert.ok(await inside(), `${key} number ${i + 1} stays inside the Export notes dialog`);
              }
            }
            if (viewport.width < 1024) await assertNoHorizontalScroll(page, `the Export notes dialog at ${viewport.width} px`);
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('Escape closes the Export notes dialog'));
            await waitFor(() => isFocused(more), { what: 'focus back on More actions after the Export notes dialog', timeoutMs: 3000 });

            // Export notes as Markdown: the dialog closes and the notes come down.
            await more.click();
            await item('Export notes…').click();
            await dialog.waitFor({ state: 'visible', timeout: 10_000 });
            const notes = await downloadFrom(page, dialog.getByRole('button', { name: 'Markdown (.md)', exact: true }), dir, 'Export notes as Markdown from the menu');
            assert.match(notes.name, /\.md$/, 'the Markdown export is a .md file');
            const markdown = notes.bytes.toString('utf8');
            assert.ok(markdown.includes('Low water'), 'the export holds the note');
            assert.ok(/Every morning the tide went out/.test(markdown.replace(/\\/g, '')), 'the export quotes the highlighted passage');
            await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('choosing a format closes the Export notes dialog'));
            await waitFor(() => isFocused(more), { what: 'focus back on More actions after exporting', timeoutMs: 3000 });
            if (viewport.width < 1024) await assertNoHorizontalScroll(page, `the library at ${viewport.width} px`);
            assert.equal(await page.getByText('Needs attention.').count(), 0, 'nothing needs attention');
          },
          { viewport },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

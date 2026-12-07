// A book's open More actions menu is on top of the books after it (T-0063; DES-0004, Behaviour 6; DES-0005, Behaviour 1 and 2), in a
// real browser against the production build: at 1280 px a Continue Reading card's menu reaches down over the grid, and at 390 px it is
// a sheet at the bottom of the screen over the shelf. It needs a current build
// (`npm --prefix web run build`): without one it is skipped, or fails under `npm run test:browser` (T-0064).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skipWithoutBuild } from './helpers/production-build.ts';

const HELPERS = new URL('../../tests/acceptance/helpers/', import.meta.url);
const FILES = ['txt/the-quiet-tide.txt', 'txt/the-long-walk.txt', 'txt/arabic-sample.txt', 'pdf/the-river-notebook.pdf', 'epub/the-lantern-walk.epub'];

// The acceptance helpers are plain modules without types.
type Locator = { click: () => Promise<void>; waitFor: (options?: Record<string, unknown>) => Promise<void>; first: () => Locator };
type Page = {
  goto: (url: string) => Promise<unknown>;
  getByRole: (role: string, options?: Record<string, unknown>) => Locator;
  locator: (selector: string) => Locator;
  evaluate: <T>(body: () => T) => Promise<T>;
};
type Context = { rt: { origin: string }; page: Page; cookie: string };
type Browser = { withBrowserRuntime: (channel: string, body: (context: Context) => Promise<void>, options?: Record<string, unknown>) => Promise<void> };
type Books = {
  fixture: (relative: string) => Buffer;
  importReady: (rt: unknown, cookie: string, name: string, bytes: Buffer) => Promise<{ book_id: string }>;
  openBook: (rt: unknown, cookie: string, id: string) => Promise<unknown>;
};

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(
    `T-0063: at ${viewport.width} px every item of a Continue Reading card's open menu is on top: a pointer there reaches that item, not a book below`,
    { skip: skipWithoutBuild, timeout: 120_000 },
    async () => {
      const browser = (await import(new URL('browser.mjs', HELPERS).href)) as Browser;
      const books = (await import(new URL('books.mjs', HELPERS).href)) as Books;
      await browser.withBrowserRuntime(
        'chrome',
        async ({ rt, page, cookie }) => {
          const ids: string[] = [];
          for (const file of FILES) ids.push((await books.importReady(rt, cookie, file.split('/')[1]!, books.fixture(file))).book_id);
          // Opening a book (an EPUB or PDF read grant) puts it in Continue Reading: two cards there, as in the walk.
          await books.openBook(rt, cookie, ids[3]!);
          await books.openBook(rt, cookie, ids[4]!);
          await page.goto(`${rt.origin}/`);
          await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
          await page.getByRole('heading', { name: 'Continue Reading', level: 2 }).waitFor({ state: 'visible', timeout: 20_000 });

          // The first "More actions" button on the page is the Continue Reading card's: that row comes before the shelf.
          await page.locator('button[aria-label^="More actions for "]').first().click();
          await page.getByRole('menu').first().waitFor({ state: 'visible', timeout: 5000 });

          // Each item is brought into view (the menu scrolls when it is taller than the screen allows) and hit-tested at five points
          // across its middle, the centre among them, and at the centre of any other book's button that lies inside it: whatever the
          // browser finds on top there must be the item or inside it. At 390 px the menu is a sheet fixed to the bottom of the screen,
          // so the page is first scrolled to bring a shelf card's button under the item, which is how the shelf meets it there.
          const missed = await page.evaluate(() => {
            const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
            const items = Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
            const shelf = Array.from(document.querySelectorAll<HTMLElement>('button[aria-label^="More actions for "]')).filter(
              (button) => button.closest('section[aria-labelledby="continue-heading"]') === null,
            );
            const sheet = getComputedStyle(menu).position === 'fixed';
            const out: string[] = [];
            if (items.length < 6) out.push(`only ${items.length} items`);
            if (shelf.length === 0) out.push('no shelf card');
            for (const item of items) {
              item.scrollIntoView({ block: 'nearest' });
              if (sheet && shelf[0]) {
                const button = shelf[0].getBoundingClientRect();
                const row = item.getBoundingClientRect();
                window.scrollBy(0, button.top + button.height / 2 - (row.top + row.height / 2));
              }
              const box = item.getBoundingClientRect();
              const y = box.top + box.height / 2;
              const points = [0.1, 0.3, 0.5, 0.7, 0.9].map((share) => [box.left + box.width * share, y] as const);
              for (const button of document.querySelectorAll<HTMLElement>('button[aria-label^="More actions for "]')) {
                const at = button.getBoundingClientRect();
                const x = at.left + at.width / 2;
                if (x > box.left && x < box.right && at.top < box.bottom && at.bottom > box.top) points.push([x, y]);
              }
              for (const [x, py] of points) {
                const hit = document.elementFromPoint(x, py);
                if (hit === null || !item.contains(hit)) {
                  const owner = hit?.closest('[aria-label]')?.getAttribute('aria-label') ?? hit?.tagName ?? 'nothing';
                  out.push(`"${item.textContent?.trim()}" at ${Math.round(x)},${Math.round(py)}: ${owner}`);
                }
              }
            }
            return out;
          });
          assert.deepEqual(missed, [], `points of the menu covered by something else at ${viewport.width} px`);
        },
        { viewport },
      );
    },
  );
}

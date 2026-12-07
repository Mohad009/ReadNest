// The library's search field and shelf count in a real browser, against the production build (R-0016/1, /2 and /3; DES-0004,
// Behaviour 3; WCAG 2.2 4.1.3 and 2.4.3), and the menu's download status line (T-0057; DES-0005, UI states). It needs Chrome and a
// current build (`npm --prefix web run build`): without one it is skipped, or fails under `npm run test:browser` (T-0064).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skipWithoutBuild } from './helpers/production-build.ts';

const HELPERS = new URL('../../tests/acceptance/helpers/', import.meta.url);
const FILES = ['txt/the-quiet-tide.txt', 'txt/the-long-walk.txt', 'txt/arabic-sample.txt'];

// The acceptance helpers are plain modules without types.
type Page = {
  goto: (url: string) => Promise<unknown>;
  getByRole: (role: string, options?: Record<string, unknown>) => Locator;
  locator: (selector: string) => Locator;
  evaluate: <T>(body: () => T) => Promise<T>;
  waitForTimeout: (ms: number) => Promise<void>;
  waitForURL: (matcher: (url: URL) => boolean, options?: Record<string, unknown>) => Promise<void>;
  waitForFunction: (body: () => unknown, arg?: unknown, options?: Record<string, unknown>) => Promise<unknown>;
  keyboard: { type: (text: string) => Promise<void> };
  url: () => string;
  route: (url: string, handler: (route: Route) => Promise<unknown>) => Promise<void>;
};
type Route = { request: () => { headers: () => Record<string, string>; url: () => string }; abort: () => Promise<void>; continue: () => Promise<void> };
type Locator = {
  fill: (text: string) => Promise<void>;
  click: () => Promise<void>;
  focus: () => Promise<void>;
  waitFor: (options?: Record<string, unknown>) => Promise<void>;
  inputValue: () => Promise<string>;
  textContent: () => Promise<string | null>;
  filter: (options: Record<string, unknown>) => Locator;
  first: () => Locator;
  nth: (index: number) => Locator;
  count: () => Promise<number>;
};
type Context = { rt: { origin: string }; page: Page; cookie: string };
type Browser = { withBrowserRuntime: (channel: string, body: (context: Context) => Promise<void>) => Promise<void> };
type Books = {
  fixture: (relative: string) => Buffer;
  importReady: (rt: unknown, cookie: string, name: string, bytes: Buffer) => Promise<{ book_id: string }>;
  getBook: (rt: unknown, cookie: string, id: string) => Promise<{ revision: number }>;
};
type Organise = {
  patchedBook: (rt: unknown, cookie: string, id: string, revision: number, fields: Record<string, unknown>, what: string) => Promise<unknown>;
};

async function withLibrary(body: (page: Page) => Promise<void>): Promise<void> {
  const browser = (await import(new URL('browser.mjs', HELPERS).href)) as Browser;
  const books = (await import(new URL('books.mjs', HELPERS).href)) as Books;
  await browser.withBrowserRuntime('chrome', async ({ rt, page, cookie }) => {
    for (const file of FILES) await books.importReady(rt, cookie, file.split('/')[1]!, books.fixture(file));
    await page.goto(`${rt.origin}/`);
    await page.getByRole('searchbox', { name: /^Search/i }).waitFor({ state: 'visible', timeout: 20_000 });
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
    await body(page);
  });
}

const search = (page: Page): Locator => page.getByRole('searchbox', { name: /^Search/i });

test('R-0016/1: a keystroke typed after the 250 ms commit and before the address catches up is not lost', { skip: skipWithoutBuild, timeout: 120_000 }, async () => {
  await withLibrary(async (page) => {
    // The address is slow to catch up: this holds Next's address update (a transition) back for 400 ms, so the render the
    // commit makes sees the new text and the old address for certain, instead of by luck.
    await page.evaluate(() => {
      const replace = window.history.replaceState.bind(window.history);
      window.history.replaceState = (...args: Parameters<History['replaceState']>) => {
        window.setTimeout(() => replace(...args), 400);
      };
    });
    await search(page).focus();
    await page.keyboard.type('qui');
    await page.waitForTimeout(330); // the commit is at 250 ms; the address is due at 650 ms
    await page.keyboard.type('et');
    await page.waitForTimeout(1500);
    assert.equal(await search(page).inputValue(), 'quiet', 'the field keeps what was typed');
    await page.waitForURL((url) => url.searchParams.get('q') === 'quiet', { timeout: 10_000 });
  });
});

test('R-0016/2: the book count is a status message, so a screen reader hears it change with the search', { skip: skipWithoutBuild, timeout: 120_000 }, async () => {
  await withLibrary(async (page) => {
    const count = (text: RegExp): Locator => page.getByRole('status').filter({ hasText: text });
    await count(/^3 books$/).waitFor({ state: 'visible', timeout: 10_000 });
    await search(page).fill('quiet');
    await count(/^1 book$/).waitFor({ state: 'visible', timeout: 10_000 });
    await search(page).fill('zzzzzz');
    await count(/^0 books$/).waitFor({ state: 'visible', timeout: 10_000 });
  });
});

test('R-0016/3: Clear search leaves the keyboard focus in the search field', { skip: skipWithoutBuild, timeout: 120_000 }, async () => {
  await withLibrary(async (page) => {
    await search(page).fill('quiet');
    await page.getByRole('button', { name: 'Clear search' }).click();
    await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT', undefined, { timeout: 5_000 }).catch(() => undefined);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT', 'the focus is in the search field, not on the page');
    assert.equal(await search(page).inputValue(), '');
  });
});

test(
  'a view chosen in the sidebar shows nothing of the view it leaves, from the click on, not from when the address catches up',
  { skip: skipWithoutBuild, timeout: 120_000 },
  async () => {
    const browser = (await import(new URL('browser.mjs', HELPERS).href)) as Browser;
    const books = (await import(new URL('books.mjs', HELPERS).href)) as Books;
    const organise = (await import(new URL('organise.mjs', HELPERS).href)) as Organise;
    await browser.withBrowserRuntime('chrome', async ({ rt, page, cookie }) => {
      const ids: string[] = [];
      for (const file of FILES) ids.push((await books.importReady(rt, cookie, file.split('/')[1]!, books.fixture(file))).book_id);
      await organise.patchedBook(rt, cookie, ids[0]!, (await books.getBook(rt, cookie, ids[0]!)).revision, { favorite: true }, 'the favourite mark');
      await page.goto(`${rt.origin}/`);
      await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
      const shown = (): Promise<number> => page.evaluate(() => document.querySelector('ul[aria-label="Books"]')?.children.length ?? 0);
      assert.equal(await shown(), 3, 'All Books lists the three books');

      // From the click on, the shelf is sampled on every frame: it may be empty (the view is loading) or Favorites, never All Books.
      // Next's router takes a moment to commit the new address; a shelf that waited for it would keep All Books on screen until then.
      await page.evaluate(() => {
        const frames: number[] = [];
        (window as unknown as { framesAfterClick: number[] }).framesAfterClick = frames;
        document.addEventListener(
          'click',
          () => {
            const started = performance.now();
            const sample = (): void => {
              frames.push(document.querySelector('ul[aria-label="Books"]')?.children.length ?? 0);
              if (performance.now() - started < 1500) window.requestAnimationFrame(sample);
            };
            window.setTimeout(sample, 0);
          },
          { capture: true, once: true },
        );
      });
      await page.getByRole('link', { name: /^Favou?rites\b/i }).first().click();
      await page.waitForTimeout(1800);
      const frames = await page.evaluate(() => (window as unknown as { framesAfterClick: number[] }).framesAfterClick);
      assert.ok(frames.length > 10, `the shelf was sampled (${frames.length} frames)`);
      assert.deepEqual(
        frames.filter((count) => count > 1),
        [],
        `no frame after the click shows the books of All Books (books listed per frame: ${frames.join(',')})`,
      );
      assert.equal(frames.at(-1), 1, 'Favorites lists its one book in the end');
    });
  },
);

test(
  'T-0053: a view link clicked while a search is still waiting to be applied opens that view, and the search does not take the address back',
  { skip: skipWithoutBuild, timeout: 120_000 },
  async () => {
    await withLibrary(async (page) => {
      // The view's address is slow to come: prefetches fail and Next's request for the view is held back for 600 ms, so the
      // search, due 250 ms after the field is cleared, comes while the view is still on its way, for certain instead of by luck
      // (on a phone the drawer's links are shown a moment before the tap, so their prefetch is often still on its way).
      await page.route('**/*', async (route) => {
        const headers = route.request().headers();
        if (headers['next-router-prefetch'] !== undefined) return route.abort();
        if (headers['rsc'] !== undefined) await new Promise((done) => setTimeout(done, 600));
        return route.continue();
      });
      await page.goto(page.url());
      await search(page).waitFor({ state: 'visible', timeout: 20_000 });
      await search(page).fill('quiet');
      await page.waitForURL((url) => url.searchParams.get('q') === 'quiet', { timeout: 10_000 });
      await search(page).fill('');
      await page.getByRole('link', { name: /^Favou?rites\b/i }).first().click();
      await page.waitForURL((url) => url.searchParams.get('view') === 'favorites', { timeout: 10_000 });
      await page.waitForTimeout(1500);
      const address = new URL(await page.evaluate(() => window.location.href));
      assert.equal(address.searchParams.get('view'), 'favorites', `the address stays on Favorites (${address.search})`);
      assert.equal(address.searchParams.get('q'), null, 'the view opens without the search');
      assert.equal(await search(page).inputValue(), '');
    });
  },
);

test(
  'T-0055: a view link that drops a search still waiting to be applied also empties the search field',
  { skip: skipWithoutBuild, timeout: 120_000 },
  async () => {
    await withLibrary(async (page) => {
      // Every address the page writes is kept, so the test knows the search was still waiting when the link was clicked (had it
      // been applied first, the view's address would take it away and the field would follow, with or without the fix).
      await page.evaluate(() => {
        const written: string[] = [];
        (window as unknown as { written: string[] }).written = written;
        const replace = window.history.replaceState.bind(window.history);
        window.history.replaceState = (data: unknown, unused: string, url?: string | URL | null) => {
          written.push(String(url ?? ''));
          replace(data, unused, url);
        };
      });
      await search(page).fill('abc');
      await page.getByRole('link', { name: /^Favou?rites\b/i }).first().click();
      await page.waitForURL((url) => url.searchParams.get('view') === 'favorites', { timeout: 10_000 });
      await page.waitForTimeout(1000);
      const written = await page.evaluate(() => (window as unknown as { written: string[] }).written);
      assert.ok(!written.some((url) => /[?&]q=abc\b/.test(url)), `the search was still waiting when the link was clicked (${written.join(', ')})`);
      const address = new URL(await page.evaluate(() => window.location.href));
      assert.equal(address.searchParams.get('view'), 'favorites');
      assert.equal(address.searchParams.get('q'), null, 'the view opens without the search');
      assert.equal(await search(page).inputValue(), '', 'the field does not show a search the view did not apply');
    });
  },
);

test(
  'T-0057: a second download asked for from a book\'s menu while one runs is not run, and the status line says a download is in progress',
  { skip: skipWithoutBuild, timeout: 120_000 },
  async () => {
    await withLibrary(async (page) => {
      // The first download's answer is held until the test lets it go, so the second is asked for while it runs.
      let asked = 0;
      let release = (): void => undefined;
      const held = new Promise<void>((done) => (release = done));
      await page.route('**/api/books/*/download', async (route) => {
        asked += 1;
        await held;
        return route.continue();
      });
      const more = page.locator('button[aria-label^="More actions for "]');
      const downloadOriginal = (): Locator => page.getByRole('menuitem', { name: 'Download original', exact: true }).first();
      const notice = 'A download is already in progress.';
      const shows = (text: string): Promise<boolean> => page.evaluate(() => document.body.innerText).then((all) => all.includes(text));

      await more.nth(0).click();
      await downloadOriginal().click();
      await page.waitForFunction(() => document.querySelectorAll('[aria-label^="More actions for "]').length > 1);
      await more.nth(1).click();
      await downloadOriginal().click();
      await page.waitForFunction(() => document.body.innerText.includes('A download is already in progress.'), undefined, { timeout: 5000 });
      await page.waitForTimeout(500);
      assert.equal(asked, 1, 'the second download is not run');

      release();
      await page.waitForFunction(() => !document.body.innerText.includes('A download is already in progress.'), undefined, { timeout: 10_000 });
      assert.equal(await shows(notice), false, 'the notice goes when the first download ends');
      assert.equal(asked, 1);
    });
  },
);

test(
  'T-0062: a view link clicked right after the delayed search is applied, before the page has shown it, opens the view with an empty search field',
  { skip: skipWithoutBuild, timeout: 120_000 },
  async () => {
    await withLibrary(async (page) => {
      // The timing is forced, not hoped for: the moment the page writes the search to the address, the Favorites link is clicked in
      // the same task, so the router has the search and the view to apply and React has shown neither.
      await page.evaluate(() => {
        const state = { clicked: false };
        (window as unknown as { forced: typeof state }).forced = state;
        const replace = window.history.replaceState.bind(window.history);
        window.history.replaceState = (data: unknown, unused: string, url?: string | URL | null) => {
          replace(data, unused, url);
          if (state.clicked || !/[?&]q=tide\b/.test(String(url ?? ''))) return;
          state.clicked = true;
          const link = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav a')).find((a) => /^Favou?rites\b/.test(a.textContent?.trim() ?? ''));
          link?.click();
        };
      });
      await search(page).fill('tide');
      await page.waitForURL((url) => url.searchParams.get('view') === 'favorites', { timeout: 10_000 });
      assert.equal(await page.evaluate(() => (window as unknown as { forced: { clicked: boolean } }).forced.clicked), true, 'the link was clicked as the search was applied');
      await page.waitForTimeout(1000);
      const address = new URL(await page.evaluate(() => window.location.href));
      assert.equal(address.searchParams.get('view'), 'favorites');
      assert.equal(address.searchParams.get('q'), null, 'the view opens without the search');
      assert.equal(await search(page).inputValue(), '', 'the field matches the view: no search');
    });
  },
);

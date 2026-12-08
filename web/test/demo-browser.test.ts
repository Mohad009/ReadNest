// The read-only hosted demo in a real browser against the production build (T-0067; AC-007-4): the real server.ts in demo mode
// on a data folder seeded by an ordinary run, reached under two fake host names that Chrome maps to 127.0.0.1, with the edge
// header added the way Cloudflare's Transform Rule adds it. A TXT, an EPUB and a PDF book are read; the EPUB and PDF through the
// content host, which needs the open route (T-0076) and the demo's frame origins (T-0070).
// Needs a current build (`npm --prefix web run build`): without one it is skipped, or fails under `npm run test:browser`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { test } from 'node:test';
import { skipWithoutBuild } from './helpers/production-build.ts';

const HELPERS = new URL('../../tests/acceptance/helpers/', import.meta.url);
const SECRET = 'demo-edge-secret-for-the-browser-test-0123456789';

type Locator = { click: () => Promise<void>; waitFor: (options?: Record<string, unknown>) => Promise<void>; count: () => Promise<number>; first: () => Locator; getAttribute: (name: string) => Promise<string | null>; isVisible: () => Promise<boolean>; check: () => Promise<void>; selectOption: (value: string) => Promise<string[]> };
type Page = {
  goto: (url: string) => Promise<{ status: () => number } | null>;
  getByRole: (role: string, options?: Record<string, unknown>) => Locator;
  getByText: (text: string | RegExp, options?: Record<string, unknown>) => Locator;
  locator: (selector: string) => Locator;
  evaluate: <T, A>(body: (arg: A) => T | Promise<T>, arg?: A) => Promise<T>;
  url: () => string;
  mouse: { move: (x: number, y: number, o?: Record<string, unknown>) => Promise<void>; down: () => Promise<void>; up: () => Promise<void> };
  frames: () => { url: () => string; evaluate: <T>(body: () => T) => Promise<T> }[];
  on: (event: string, handler: (arg: any) => void) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });

function get(port: number, host: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { host, ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on('error', reject);
  });
}

test('T-0067: the demo opens a book, hides every write control, and refuses a forced write', { skip: skipWithoutBuild, timeout: 240_000 }, async () => {
  const runtime = (await import(new URL('runtime.mjs', HELPERS).href)) as { startRuntime: (o?: Record<string, unknown>) => Promise<{ dataDir: string; origin: string; launchToken: string; port: number; stop: (o?: Record<string, unknown>) => Promise<void> }>; removeDir: (dir: string) => void };
  const books = (await import(new URL('books.mjs', HELPERS).href)) as { fixture: (r: string) => Buffer; importReady: (rt: unknown, cookie: string, name: string, bytes: Buffer) => Promise<{ book_id: string }> };
  const organise = (await import(new URL('organise.mjs', HELPERS).href)) as { createdCollection: (rt: unknown, cookie: string, name: string) => Promise<{ id: string }>; changedMembership: (rt: unknown, cookie: string, c: string, b: string, m: boolean, what: string) => Promise<unknown> };
  type Context = { newPage: () => Promise<Page>; addCookies: (c: Record<string, string>[]) => Promise<void> };
  const { chromium } = createRequire(import.meta.url)('playwright-core') as { chromium: { launch: (o: Record<string, unknown>) => Promise<{ newContext: (o?: Record<string, unknown>) => Promise<Context>; close: () => Promise<void> }> } };

  const port = await freePort();
  const appHost = `demo.example.test:${port}`;
  const contentHost = `books.example.test:${port}`;
  // The real demo is https; Chrome gives plain http on a fake host no crypto.randomUUID unless told it is secure.
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: [`--host-resolver-rules=MAP demo.example.test 127.0.0.1, MAP books.example.test 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=http://${appHost},http://${contentHost}`] });

  const isShown = async (page: Page, text: string): Promise<boolean> => page.getByText(text, { exact: true }).first().isVisible().catch(() => false);
  const headingShown = async (page: Page, name: string): Promise<boolean> => page.getByRole('heading', { name, exact: true }).first().isVisible().catch(() => false);
  /** Selects the start of the TXT book's first paragraph with the mouse, as a reader would. */
  async function selectSomeText(page: Page): Promise<void> {
    const box = await page.evaluate(() => {
      const paragraph = document.querySelector('article p');
      const node = paragraph?.firstChild;
      if (!node || !node.textContent) return null;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(24, node.textContent.length));
      const rect = range.getBoundingClientRect();
      return { x: rect.left, y: rect.top + rect.height / 2, right: rect.right };
    });
    assert.ok(box, 'the reader has a paragraph to select');
    await page.mouse.move(box.x + 1, box.y);
    await page.mouse.down();
    await page.mouse.move(box.right - 1, box.y, { steps: 5 });
    await page.mouse.up();
  }
  /**
   * Every write control the read-only demo must not show, screen by screen. The same function runs in the downloaded app first,
   * where each must show: so a control renamed or gone cannot make the demo's check pass on missing text (T-0080).
   */
  async function writeControls(page: Page, origin: string, ids: { txt: string; collection: string }): Promise<Record<string, boolean>> {
    const seen: Record<string, boolean> = {};
    await page.goto(`${origin}/`);
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
    for (const name of ['Add books', 'New collection', 'Backup and restore']) seen[`library: ${name}`] = await isShown(page, name);
    // Wording that is not true of the demo (owner, 7 December 2026: "4 fix"): shown in the downloaded app, not in the demo.
    seen['library: "Saved on this PC" line'] = await isShown(page, 'Saved on this PC. No account, no ads, no fuss.');
    await page.locator('button[aria-label^="More actions for "]').first().click();
    await page.getByRole('menu').first().waitFor({ state: 'visible', timeout: 5000 });
    const menuText = await page.evaluate(() => document.querySelector<HTMLElement>('[role="menu"]')!.innerText);
    for (const word of ['Favorite', 'Reading', 'Finished', 'Export notes']) seen[`book menu: ${word}`] = menuText.includes(word);
    await page.goto(`${origin}/books/${ids.txt}/details`);
    await page.getByRole('link', { name: /Read this book|Continue reading/ }).first().waitFor({ state: 'visible', timeout: 20_000 });
    seen['details: Edit details'] = await isShown(page, 'Edit details');
    seen['details: Organise'] = await headingShown(page, 'Organise');
    seen['details: Delete this book'] = await headingShown(page, 'Delete this book');
    await page.goto(`${origin}/backup`);
    await page.getByRole('heading', { name: 'Backup and restore' }).first().waitFor({ state: 'visible', timeout: 20_000 });
    // The downloaded app reads its backups before it shows Make a backup; the demo never shows that line (full check at 62a8704).
    await page.getByText('Reading your backups…').first().waitFor({ state: 'hidden', timeout: 20_000 });
    seen['backup: Make a backup'] = await isShown(page, 'Make a backup');
    await page.goto(`${origin}/?view=collection&id=${ids.collection}`);
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
    for (const name of ['Rename collection', 'Delete collection']) seen[`collection: ${name}`] = await isShown(page, name);
    await page.goto(`${origin}/books/${ids.txt}`);
    await page.locator('article p').first().waitFor({ state: 'visible', timeout: 20_000 });
    seen['reader: Bookmark this place'] = await isShown(page, 'Bookmark this place');
    await page.getByRole('button', { name: 'Notes' }).first().click();
    await page.getByText(/^No highlights yet\./).first().waitFor({ state: 'visible', timeout: 10_000 });
    seen['notes: "Select text to highlight it."'] = await isShown(page, 'No highlights yet. Select text to highlight it.');
    await page.getByRole('button', { name: 'Notes' }).first().click();
    await selectSomeText(page);
    seen['reader: highlight bar'] = await page.getByRole('toolbar', { name: 'Highlight selection' }).first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
    return seen;
  }

  // Seed: an ordinary run imports three books and makes a collection, then stops and keeps its data folder for the demo.
  // Everything after Chrome starts is inside the try, so a failed start closes Chrome at once instead of hanging to the timeout.
  const ids = { txt: '', collection: '' };
  let dataDir = '';
  let epubId = '';
  let pdfId = '';
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<void> = Promise.resolve();
  try {
    const seed = await runtime.startRuntime();
    dataDir = seed.dataDir;
    try {
      const signIn = await fetch(`${seed.origin}/launch/${seed.launchToken}`, { redirect: 'manual' });
      const cookie = signIn.headers.get('set-cookie')!.split(';')[0]!;
      ids.txt = (await books.importReady(seed, cookie, 'the-quiet-tide.txt', books.fixture('txt/the-quiet-tide.txt'))).book_id;
      epubId = (await books.importReady(seed, cookie, 'the-lantern-walk.epub', books.fixture('epub/the-lantern-walk.epub'))).book_id;
      pdfId = (await books.importReady(seed, cookie, 'the-river-notebook.pdf', books.fixture('pdf/the-river-notebook.pdf'))).book_id;
      ids.collection = (await organise.createdCollection(seed, cookie, 'Harbour books')).id;
      await organise.changedMembership(seed, cookie, ids.collection, ids.txt, true, 'the TXT book joins the collection');
      // The downloaded app's pages are never marked as the demo, whatever a client sends (T-0079).
      const local = await (await fetch(`${seed.origin}/`, { headers: { cookie, 'x-readnest-demo-page': '1' } })).text();
      assert.doesNotMatch(local, /<html[^>]*data-demo/, 'the local app page is not marked');
      assert.doesNotMatch(local, /data-testid="demo-banner"/, 'the local app page has no banner');
      // The positive control: in the downloaded app every one of these write controls shows.
      const localContext = await browser.newContext();
      const [name, value] = cookie.split('=') as [string, string];
      await localContext.addCookies([{ name, value, url: seed.origin }]);
      const shown = await writeControls(await localContext.newPage(), seed.origin, ids);
      assert.deepEqual(Object.entries(shown).filter(([, visible]) => !visible).map(([what]) => what), [], 'the downloaded app shows every write control the demo hides');
    } finally {
      await seed.stop({ keepData: true });
    }

    child = spawn(process.execPath, ['web/server.ts'], {
      cwd: new URL('../../', import.meta.url),
      env: { ...process.env, READNEST_DEMO: '1', READNEST_DEMO_APP_HOST: appHost, READNEST_DEMO_CONTENT_HOST: contentHost, READNEST_DEMO_EDGE_SECRET: SECRET, READNEST_DEMO_SCHEME: 'http', PORT: String(port), READNEST_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines: string[] = [];
    child.stdout!.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
    child.stderr!.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
    const running = child;
    exited = new Promise<void>((resolve) => running.once('exit', () => resolve()));
    for (let i = 0; i < 300 && !lines.join('').includes('is listening on port'); i += 1) await new Promise((r) => setTimeout(r, 100));
    const output = lines.join('');
    assert.match(output, /Readnest demo \(read-only\) is listening on port/, output);
    assert.doesNotMatch(output, /launch/i, 'no launch link is printed');
    for (let i = 0; i < 50 && !lines.join('').includes('Warning: READNEST_DEMO_SCHEME=http'); i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.match(lines.join(''), /Warning: READNEST_DEMO_SCHEME=http is for tests only/, 'a test-only http demo says so at start (T-0081, N4)');

    // The edge header is required: a request without it is refused before anything else.
    assert.equal(await get(port, appHost, '/', {}), 403);
    assert.equal(await get(port, appHost, '/', { 'x-readnest-edge': SECRET }), 303);

    const context = await browser.newContext({ extraHTTPHeaders: { 'x-readnest-edge': SECRET } });
    const page = await context.newPage();
    const problems: string[] = [];
    let failedLoads = 0;
    const failedUrls: string[] = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      // Chrome logs every refused request as a console error without its address; they are matched with `allowed` below.
      if (/^Failed to load resource: the server responded with a status of 40[34]/.test(m.text())) {
        failedLoads += 1;
        failedUrls.push((m as { location?: () => { url?: string } }).location?.().url ?? '?');
      }
      else problems.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${String(e)}`));
    const demoAsks: string[] = [];
    page.on('request', (r) => r.url().includes('/api/demo') && demoAsks.push(r.url()));
    // The refusals the test causes on purpose: the forced write and /launch/. The reader itself sends no write but the open route
    // (no position save, no grant close: T-0081, N6), so any other write fails the test through `sentWrites`.
    const allowed: string[] = [];
    const expectedRefusals = [/^403 POST .*\/api\/collections$/, /^404 GET .*\/launch\/A+$/];
    // A write is counted when it is sent: a keepalive one (the grant closed as the reader leaves) answers after the page moved on.
    const sentWrites: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'GET' || r.method() === 'HEAD' || !new URL(r.url()).pathname.startsWith('/api/')) return;
      const line = `403 ${r.method()} ${r.url()}`;
      if (expectedRefusals.some((pattern) => pattern.test(line))) allowed.push(line);
      else if (!/^POST .*\/api\/books\/[^/]+\/open$/.test(`${r.method()} ${r.url()}`)) sentWrites.push(`${r.method()} ${r.url()}`);
    });
    page.on('response', (r) => {
      const line = `${r.status()} ${r.request().method()} ${r.url()}`;
      if (r.status() === 404 && expectedRefusals.some((pattern) => pattern.test(line))) allowed.push(line);
      else if (r.status() >= 400 && !(r.status() === 403 && expectedRefusals.some((pattern) => pattern.test(line)))) problems.push(line);
    });
    await page.goto(`http://${appHost}/`);

    // The page comes from the server already marked read-only (T-0079): no flash of write controls, no request to ask.
    const served = await page.evaluate(async () => (await fetch('/')).text());
    assert.match(served, /<html[^>]*data-demo="1"/, 'the served HTML is marked');
    assert.match(served, /data-testid="demo-banner"/, 'the banner is in the served HTML');
    // The banner, with its link, and the book.
    await page.locator('[data-testid="demo-banner"]').waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="demo-banner"] a').first().getAttribute('href'), 'https://github.com/Mohad009/ReadNest');
    const bannerText = await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="demo-banner"]')!.innerText);
    assert.equal(bannerText.replace(/\s+/g, ' ').trim(), 'Demo: read-only. Download Readnest to use your own books.', 'the banner, in the project\'s spelling (T-0081, N8)');

    // No write control shows on any screen: the library, the book menu, details, backup, a collection, the reader.
    const demoShown = await writeControls(page, `http://${appHost}`, ids);
    assert.deepEqual(Object.entries(demoShown).filter(([, visible]) => visible).map(([what]) => what), [], 'the demo shows no write control');

    // Arrow keys move through the items that are drawn and never stop on a hidden one (T-0074).
    await page.goto(`http://${appHost}/`);
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
    // A layout and a sort apply on screen and are not saved: no `PUT /api/preferences` (milestone review at e269d49; `sentWrites`).
    await page.locator('[role="group"][aria-label="Layout"] button:has-text("List")').click();
    await page.getByRole('combobox', { name: 'Sort' }).selectOption('author');
    await page.locator('[role="group"][aria-label="Layout"] button:has-text("Grid")').click();
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('button[aria-label^="More actions for "]').first().click();
    await page.getByRole('menu').first().waitFor({ state: 'visible', timeout: 5000 });
    const walked = await page.evaluate(async () => {
      const seen: string[] = [];
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
      for (let i = 0; i < 5; i += 1) {
        seen.push((document.activeElement as HTMLElement | null)?.textContent?.trim() ?? '');
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return seen;
    });
    assert.deepEqual(walked.slice(0, 3), ['Details', 'Download original', 'Details'], `ArrowDown cycles the two drawn items: ${walked.join(' | ')}`);

    // Forced writes are refused by the gate.
    const refused = await page.evaluate(async () => {
      const response = await fetch('/api/collections', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      return { status: response.status, code: ((await response.json()) as { error: { code: string } }).error.code };
    });
    assert.deepEqual(refused, { status: 403, code: 'demo_read_only' });

    // The launch route does not exist, and the book reads.
    const launch = await page.goto(`http://${appHost}/launch/${'A'.repeat(43)}`);
    assert.equal(launch?.status(), 404);
    await page.goto(`http://${appHost}/`);
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });
    await page.getByRole('link', { name: /Quiet Tide/i }).first().click();
    await page.locator('article').first().waitFor({ state: 'visible', timeout: 20_000 }).catch(async (error: unknown) => {
      throw new Error(`the reader did not show at ${page.url()}: ${await page.evaluate(() => document.body.innerText.slice(0, 400))}\n${problems.join('\n')}\n${String(error)}`);
    });
    // The reader sends no position save at all in the demo (T-0081, N6), however long it is read, and says nothing about saving.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await new Promise((r) => setTimeout(r, 6500)); // longer than the 5 s save interval
    assert.equal(await page.getByText(/Not saved|Saving|Saved to this PC/i).first().isVisible().catch(() => false), false, 'no save status shown');

    // An EPUB and a PDF open through the content host: the open route is let through (T-0076), and the app and its frame accept
    // each other's messages on the demo's two origins (T-0070). The book's own words in a frame on the content host mean the
    // frame was told to open the book; the PDF's "of N" pages means the app heard back from it.
    const frameText = async (): Promise<string> => {
      let text = '';
      for (const frame of page.frames()) {
        if (!/^(http:\/\/books\.example\.test:|blob:|about:srcdoc)/.test(frame.url())) continue;
        text += await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      }
      return text;
    };
    await page.goto(`http://${appHost}/books/${epubId}`);
    let epubText = '';
    for (let i = 0; i < 200 && !epubText.includes('Mira counted the steps'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      epubText = await frameText();
    }
    assert.ok(epubText.includes('Mira counted the steps'), `the EPUB shows in its frame: ${JSON.stringify(epubText.slice(0, 200))}\n${problems.join('\n')}`);
    assert.ok(page.frames().some((frame) => frame.url().startsWith(`http://${contentHost}/r/`)), 'the frame is on the content host');
    // Appearance and direction apply and are not saved (milestone review at e269d49): no preference or direction PUT.
    await page.getByRole('button', { name: 'Appearance' }).first().click();
    await page.getByRole('radio', { name: 'Sepia' }).check();
    await page.getByRole('radio', { name: 'Right to left' }).check();
    await new Promise((r) => setTimeout(r, 1000)); // longer than the 400 ms preference save delay

    await page.goto(`http://${appHost}/books/${pdfId}`);
    await page.getByText(/^of \d+$/).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(async (error: unknown) => {
      throw new Error(`the PDF did not report its pages: ${await page.evaluate(() => document.body.innerText.slice(0, 400))}\n${problems.join('\n')}\n${String(error)}`);
    });
    // Nothing failed but the refusals the demo means, and every refused-resource console line is one of them.
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(problems, [], 'no other refusal or error');
    // Each refused load Chrome logged is one of the refusals the demo means, or `/favicon.ico` (a known 404 in every mode: the
    // app has no favicon.ico, and Chrome asks for one after a page without an icon link, such as the /launch/ 404).
    const meant = new Set(allowed.map((line) => line.split(' ').at(-1)));
    const unmeant = failedUrls.filter((url) => !meant.has(url) && new URL(url, 'http://x').pathname !== '/favicon.ico');
    assert.deepEqual(unmeant, [], `refused loads that are not the demo's own refusals (${failedLoads} in all)`);
    assert.deepEqual(sentWrites, [], 'the demo sends no write but the open route: no position, preference or direction save, no grant close');
    assert.deepEqual(demoAsks, [], 'the page never asks /api/demo');
  } finally {
    await browser.close();
    child?.kill();
    await exited;
    if (dataDir !== '') runtime.removeDir(dataDir);
  }
});

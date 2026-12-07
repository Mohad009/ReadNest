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

type Locator = { click: () => Promise<void>; waitFor: (options?: Record<string, unknown>) => Promise<void>; count: () => Promise<number>; first: () => Locator; getAttribute: (name: string) => Promise<string | null>; isVisible: () => Promise<boolean> };
type Page = {
  goto: (url: string) => Promise<{ status: () => number } | null>;
  getByRole: (role: string, options?: Record<string, unknown>) => Locator;
  getByText: (text: string | RegExp, options?: Record<string, unknown>) => Locator;
  locator: (selector: string) => Locator;
  evaluate: <T, A>(body: (arg: A) => T | Promise<T>, arg?: A) => Promise<T>;
  url: () => string;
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

test('T-0067: the demo opens a book, hides every write control, and refuses a forced write', { skip: skipWithoutBuild, timeout: 180_000 }, async () => {
  const runtime = (await import(new URL('runtime.mjs', HELPERS).href)) as { startRuntime: (o?: Record<string, unknown>) => Promise<{ dataDir: string; origin: string; launchToken: string; port: number; stop: (o?: Record<string, unknown>) => Promise<void> }>; removeDir: (dir: string) => void };
  const books = (await import(new URL('books.mjs', HELPERS).href)) as { fixture: (r: string) => Buffer; importReady: (rt: unknown, cookie: string, name: string, bytes: Buffer) => Promise<{ book_id: string }> };
  const { chromium } = createRequire(import.meta.url)('playwright-core') as { chromium: { launch: (o: Record<string, unknown>) => Promise<{ newContext: (o: Record<string, unknown>) => Promise<{ newPage: () => Promise<Page> }>; close: () => Promise<void> }> } };

  // Seed: an ordinary run imports one book into a data folder, then stops and keeps it.
  const seed = await runtime.startRuntime();
  const dataDir = seed.dataDir;
  let epubId = '';
  let pdfId = '';
  try {
    const signIn = await fetch(`${seed.origin}/launch/${seed.launchToken}`, { redirect: 'manual' });
    const cookie = signIn.headers.get('set-cookie')!.split(';')[0]!;
    await books.importReady(seed, cookie, 'the-quiet-tide.txt', books.fixture('txt/the-quiet-tide.txt'));
    epubId = (await books.importReady(seed, cookie, 'the-lantern-walk.epub', books.fixture('epub/the-lantern-walk.epub'))).book_id;
    pdfId = (await books.importReady(seed, cookie, 'the-river-notebook.pdf', books.fixture('pdf/the-river-notebook.pdf'))).book_id;
    // The downloaded app's pages are never marked as the demo, whatever a client sends (T-0079).
    const local = await (await fetch(`${seed.origin}/`, { headers: { cookie, 'x-readnest-demo-page': '1' } })).text();
    assert.doesNotMatch(local, /<html[^>]*data-demo/, 'the local app page is not marked');
    assert.doesNotMatch(local, /data-testid="demo-banner"/, 'the local app page has no banner');
  } finally {
    await seed.stop({ keepData: true });
  }

  const port = await freePort();
  const appHost = `demo.example.test:${port}`;
  const contentHost = `books.example.test:${port}`;
  const child = spawn(process.execPath, ['web/server.ts'], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, READNEST_DEMO: '1', READNEST_DEMO_APP_HOST: appHost, READNEST_DEMO_CONTENT_HOST: contentHost, READNEST_DEMO_EDGE_SECRET: SECRET, READNEST_DEMO_SCHEME: 'http', PORT: String(port), READNEST_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    for (let i = 0; i < 300 && !lines.join('').includes('is listening on port'); i += 1) await new Promise((r) => setTimeout(r, 100));
    const output = lines.join('');
    assert.match(output, /Readnest demo \(read-only\) is listening on port/, output);
    assert.doesNotMatch(output, /launch/i, 'no launch link is printed');

    // The edge header is required: a request without it is refused before anything else.
    assert.equal(await get(port, appHost, '/', {}), 403);
    assert.equal(await get(port, appHost, '/', { 'x-readnest-edge': SECRET }), 303);

    browser = await chromium.launch({ channel: 'chrome', headless: true, // The real demo is https; Chrome gives plain http on a fake host no crypto.randomUUID unless told it is secure.
      args: [`--host-resolver-rules=MAP demo.example.test 127.0.0.1, MAP books.example.test 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=http://${appHost},http://${contentHost}`] });
    const context = await browser.newContext({ extraHTTPHeaders: { 'x-readnest-edge': SECRET } });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
    page.on('pageerror', (e) => problems.push(`pageerror: ${String(e)}`));
    const demoAsks: string[] = [];
    page.on('request', (r) => r.url().includes('/api/demo') && demoAsks.push(r.url()));
    const refusedSaves: string[] = [];
    page.on('response', (r) => {
      if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
      if (r.status() === 403 && r.request().method() !== 'GET' && r.url().includes('/progress')) refusedSaves.push(`${r.request().method()} ${r.url()}`);
    });
    await page.goto(`http://${appHost}/`);

    // The page comes from the server already marked read-only (T-0079): no flash of write controls, no request to ask.
    const served = await page.evaluate(async () => (await fetch('/')).text());
    assert.match(served, /<html[^>]*data-demo="1"/, 'the served HTML is marked');
    assert.match(served, /data-testid="demo-banner"/, 'the banner is in the served HTML');
    // The banner, with its link, and the book.
    await page.locator('[data-testid="demo-banner"]').waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="demo-banner"] a').first().getAttribute('href'), 'https://github.com/Mohad009/ReadNest');
    await page.getByRole('list', { name: 'Books' }).waitFor({ state: 'visible', timeout: 20_000 });

    // No write control is visible in the library.
    for (const name of ['Add books', 'New collection', 'Backup and restore']) {
      assert.equal(await page.getByText(name, { exact: true }).first().isVisible().catch(() => false), false, `${name} is hidden`);
    }
    await page.locator('button[aria-label^="More actions for "]').first().click();
    await page.getByRole('menu').first().waitFor({ state: 'visible', timeout: 5000 });
    const menuText = await page.evaluate(() => document.querySelector<HTMLElement>('[role="menu"]')!.innerText);
    for (const word of ['Favorite', 'Reading', 'Finished', 'Export notes']) assert.ok(!menuText.includes(word), `menu has no "${word}": ${menuText}`);
    assert.ok(menuText.includes('Details'));
    // Arrow keys move through the items that are drawn and never stop on a hidden one (T-0074).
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
    assert.equal(await page.getByText('Bookmark this place', { exact: true }).first().isVisible().catch(() => false), false, 'no bookmark control in the reader');
    // The reader's own position save is refused by the gate, and the page says nothing about it.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    for (let i = 0; i < 100 && !refusedSaves.some((entry) => entry.startsWith('PUT ')); i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.ok(refusedSaves.some((entry) => entry.startsWith('PUT ')), `a position save was sent and refused: ${refusedSaves.join(' | ')}`);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await page.getByText(/Not saved/i).first().isVisible().catch(() => false), false, 'no save error shown');

    // An EPUB and a PDF open through the content host: the open route is let through (T-0076), and the app and its frame accept
    // each other's messages on the demo's two origins (T-0070). Book text in a frame on the content host means the frame was
    // told to open the book; the PDF's "of N" pages means the app heard back from it.
    const frameText = async (): Promise<string> => {
      let text = '';
      for (const frame of page.frames()) {
        if (!/^(http:\/\/books\.example\.test:|blob:|about:srcdoc)/.test(frame.url())) continue;
        text += await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      }
      return text;
    };
    problems.length = 0; // the forced write and the /launch/ visit above were meant to fail
    await page.goto(`http://${appHost}/books/${epubId}`);
    let epubText = '';
    for (let i = 0; i < 200 && epubText.trim().length < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      epubText = await frameText();
    }
    assert.ok(epubText.trim().length >= 40, `the EPUB shows in its frame: ${JSON.stringify(epubText.slice(0, 200))}\n${problems.join('\n')}`);
    assert.ok(page.frames().some((frame) => frame.url().startsWith(`http://${contentHost}/r/`)), 'the frame is on the content host');

    await page.goto(`http://${appHost}/books/${pdfId}`);
    await page.getByText(/^of \d+$/).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(async (error: unknown) => {
      throw new Error(`the PDF did not report its pages: ${await page.evaluate(() => document.body.innerText.slice(0, 400))}\n${problems.join('\n')}\n${String(error)}`);
    });
    // Reading writes nothing (T-0076 lets only the open route through), and nothing else failed on the way.
    const unexpected = problems.filter((line) => !/^403 .*\/progress/.test(line) && !/^console: Failed to load resource: the server responded with a status of 403/.test(line));
    assert.deepEqual(unexpected, [], 'no other refusal or error');
    assert.deepEqual(demoAsks, [], 'the page never asks /api/demo');
  } finally {
    await browser?.close();
    child.kill();
    await exited;
    runtime.removeDir(dataDir);
  }
});

// AC-005-8 (LOC-06; docs/TESTING.md, release gate row "Local offline"): after installation Readnest needs no network. A browser
// journey in Chrome and Edge against the production build adds books from the library's own file picker (a TXT, an EPUB, a PDF
// and the hostile EPUB, whose pages ask for remote images, styles, a form and a refresh), opens each in the reader, adds a
// highlight with a note and bookmarks, searches the library and a book, exports notes, makes and downloads a backup, and restores
// it with the confirmation. Meanwhile:
//   - the runtime runs with helpers/offline-guard.mjs, which refuses and records every TCP connection, DNS question and UDP
//     datagram that is not for this PC: none may be recorded;
//   - the browser context routes every request of every page and frame: any request (or WebSocket) not for the app origin
//     (127.0.0.1:<port>) or the content origin (localhost:<port>) is aborted and recorded: none may be recorded.
// A first test shows the guard does refuse and record a remote request, so a silent pass means something. The isolated worker is
// started with an empty NODE_OPTIONS, beyond the guard's reach; a third test inspects its code: it loads no network module and
// calls no fetch, and the worker's sandbox (Node's permission model) gives it only its book and its work folder.
//
// The accessible names relied on are those of ac-005-7.test.mjs, helpers/library-ui.mjs and helpers/reader.mjs, plus the library's
// file input "Choose books to add" and the reader's button "Bookmark this place".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fixture, listBooks } from './helpers/books.mjs';
import { listAnnotations, listBookmarks } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, bookFrames, contentFrame, firstVisibleParagraph, readerUrl } from './helpers/browser.mjs';
import { awaitTxtText, panel, selectWithMouse, txtArticle } from './helpers/reader.mjs';
import { awaitShelf, dialogOf, openDetails, searchFor } from './helpers/library-ui.mjs';
import { WEB_DIR, startRuntime, waitFor } from './helpers/runtime.mjs';

const requireFromWeb = createRequire(path.join(WEB_DIR, 'package.json'));
const { chromium } = requireFromWeb('playwright-core');

const GUARD = path.join(import.meta.dirname, 'helpers', 'offline-guard.mjs');
const guardOptions = () => `--import="${pathToFileURL(GUARD).href}"`;

const BOOKS = [
  { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt', mimeType: 'text/plain' },
  { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub', mimeType: 'application/epub+zip' },
  { name: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf', mimeType: 'application/pdf' },
  { name: 'hostile-careful-reader.epub', file: 'epub/hostile-careful-reader.epub', mimeType: 'application/epub+zip' },
];
const QUOTE = 'Every morning the tide went out';
const TXT_P = 'article[aria-label="Book text"] p';

const button = (scope, name) => scope.getByRole('button', { name, exact: true }).first();
const link = (scope, name) => scope.getByRole('link', { name, exact: true }).first();
const shown = async (page, text, what, timeout = 30_000) => {
  await page.getByText(text).first().waitFor({ state: 'visible', timeout }).catch(() => assert.fail(`${what}: the page shows ${text}`));
};

/** The lines the guard wrote, without its "loaded" lines. */
function guardLog(file) {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { loaded: 0, remote: [] };
  }
  const entries = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { loaded: entries.filter((e) => e.kind === 'loaded').length, remote: entries.filter((e) => e.kind !== 'loaded') };
}

/** Waits until `check` holds in one of the book's frames (the content frame and the frames below it). */
async function inBookFrames(page, rt, check, what) {
  await waitFor(
    async () => {
      for (const frame of bookFrames(page, rt)) {
        if (await frame.evaluate(check).catch(() => false)) return true;
      }
      return false;
    },
    { what, timeoutMs: 30_000, intervalMs: 250 },
  );
}

async function downloadFrom(page, control, dir, what) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), control.click()]).catch((error) => assert.fail(`${what} starts a download (${error.message})`));
  const file = path.join(dir, download.suggestedFilename());
  await download.saveAs(file);
  assert.equal(await download.failure(), null, `${what}: the download completes`);
  return file;
}

test('AC-005-8 the offline check refuses and records a request for another computer (the guard works)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'readnest-ac-005-8-'));
  try {
    const log = path.join(dir, 'network.jsonl');
    const script = "await fetch('http://example.invalid/').then(() => console.log('reached'), () => console.log('refused'));";
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NODE_OPTIONS: guardOptions(), READNEST_TEST_NETWORK_LOG: log },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(run.stdout.trim(), 'refused', `the request is refused (${run.stderr})`);
    const { loaded, remote } = guardLog(log);
    assert.equal(loaded, 1, 'the guard loaded');
    assert.ok(remote.some((e) => e.host === 'example.invalid'), `the request is recorded (${JSON.stringify(remote)})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-005-8 the isolated worker loads no network module and calls no fetch, and its sandbox allows only its book and work folder', () => {
  const workerDir = path.join(WEB_DIR, 'worker');
  const network = /\b(?:from|import|require)\s*\(?\s*['"](?:node:)?(?:net|tls|http|https|http2|dgram|dns|undici)(?:\/[^'"]*)?['"]|\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b/;
  for (const name of readdirSync(workerDir).filter((n) => /\.[cm]?[jt]s$/.test(n))) {
    const source = readFileSync(path.join(workerDir, name), 'utf8');
    assert.doesNotMatch(source, network, `web/worker/${name} uses no network`);
  }
  const spawnSource = readFileSync(path.join(WEB_DIR, 'src', 'lib', 'local', 'worker-process.ts'), 'utf8');
  assert.match(spawnSource, /'--permission'/, 'the worker runs under the permission model');
  assert.doesNotMatch(spawnSource, /--allow-(?:net|child-process|worker|addons)/, 'the worker is given no network, child process, thread or addon permission');
  assert.match(spawnSource, /NODE_OPTIONS: ''/, 'the worker starts with an empty NODE_OPTIONS');
});

const REPO_ROOT = path.dirname(path.dirname(import.meta.dirname));
const readSource = (...parts) => readFileSync(path.join(WEB_DIR, ...parts), 'utf8');

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading) => heading.trim().toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-');

// The links README.md may hold outside the repository, each checked by a person when it was added. A new one fails this test
// until it is checked and added here, so no link is published unchecked (LOC-09: no fake commands or installer links).
const CHECKED_LINKS = ['https://nodejs.org/', 'https://git-scm.com/', 'https://github.com/Mohad009/ReadNest.git'];

test('AC-005-8 README.md states what LOC-09 asks, and its commands, settings, defaults, limits and links are the real ones', () => {
  const readme = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const headings = [...readme.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1].trim());

  // The sections LOC-09 and AC-005-8 name, and the one the start-up messages point to (DES-0005, Failure).
  for (const wanted of [/^Before you install$/, /^Install$/, /^Start and stop$/, /npm run open/, /^Where your library is$/, /^Updating$/, /^Back up and restore$/, /^Going back to an earlier release$/, /^Uninstall$/, /^Troubleshooting$/, /^Known limitations$/]) {
    assert.ok(headings.some((h) => wanted.test(h)), `README.md has a section matching ${wanted} (it has ${JSON.stringify(headings)})`);
  }
  const goingBack = /see "([^"]+)" in README\.md/.exec(readSource('src', 'lib', 'local', 'migration-copies.ts'));
  assert.ok(goingBack && headings.includes(goingBack[1]), `the section the start-up messages name is in README.md (${goingBack?.[1]})`);
  for (const said of ['Windows 10', 'Chrome', 'Edge', 'must be running', 'cache']) assert.ok(readme.includes(said), `README.md says ${said}`);

  // Every npm command is one the web folder has.
  const scripts = JSON.parse(readSource('package.json')).scripts;
  const commands = [...readme.matchAll(/\bnpm (run \S+|start|ci|test)\b/g)].map((m) => m[1].replace(/[`.,;:]+$/, ''));
  assert.ok(commands.length > 0);
  for (const command of new Set(commands)) {
    if (command === 'ci') continue;
    const name = command.startsWith('run ') ? command.slice(4) : command;
    assert.ok(Object.hasOwn(scripts, name), `npm ${command} is a script in web/package.json`);
  }
  const startFlags = [...readme.matchAll(/npm start -- (--[a-z-]+)/g)].map((m) => m[1]);
  for (const flag of startFlags) assert.ok(readSource('server.ts').includes(`'${flag}'`), `server.ts takes ${flag}`);

  // Every setting it names is read by Readnest, with the default it states.
  const sources = ['paths.ts', 'runtime.ts', 'storage.ts'].map((f) => readSource('src', 'lib', 'local', f)).join('\n');
  for (const name of new Set(readme.match(/\bREADNEST_[A-Z_]+/g))) assert.ok(sources.includes(name), `${name} is read by the runtime`);
  const port = /export const DEFAULT_PORT = (\d+);/.exec(sources)?.[1];
  assert.ok(port && readme.includes(`\`${port}\``) && readme.includes(`127.0.0.1:${port}`), `README.md states the default port ${port}`);
  assert.ok(sources.includes('\\\\Readnest') && readme.includes('%LOCALAPPDATA%\\Readnest'), 'README.md states the default data folder');
  for (const folder of ['books', 'staging', 'work', 'archives', 'migration-copies']) assert.ok(readme.includes(`\`${folder}\\\``), `README.md names the data folder's ${folder}\\ folder`);

  // The size limits and the Node version it states are the ones Readnest enforces.
  const contracts = readSource('src', 'lib', 'contracts.ts');
  const mib = (name) => Number(new RegExp(`export const ${name} = (\\d+) \\* 1024 \\* 1024;`).exec(contracts)?.[1]);
  assert.ok(readme.includes(`EPUB 2 and 3 (up to ${mib('EPUB_MAX_BYTES')} MiB)`), 'the EPUB limit');
  assert.ok(readme.includes(`PDF (up to ${mib('PDF_MAX_BYTES')} MiB)`), 'the PDF limit');
  assert.ok(readme.includes(`up to ${mib('TXT_MAX_BYTES')} MiB`), 'the TXT limit');
  assert.equal(JSON.parse(readSource('package.json')).engines.node, '>=24.11 <25', 'web/package.json still asks for Node 24.11 or later 24.x, as README.md says');
  assert.ok(readme.includes('Node 24.11 or a later 24.x release'));

  // Every link resolves: a file in the repository, a section of README.md, or a checked outside address.
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const outside = new Set([...links.filter((l) => /^[a-z]+:/i.test(l)), ...(readme.match(/https?:\/\/[^\s)`>]+/g) ?? [])].filter((l) => !/^http:\/\/127\.0\.0\.1:/.test(l)));
  for (const link of outside) assert.ok(CHECKED_LINKS.includes(link), `${link} is a checked link`);
  for (const link of links.filter((l) => !/^[a-z]+:/i.test(l))) {
    if (link.startsWith('#')) assert.ok(headings.map(slug).includes(link.slice(1)), `${link} is a section of README.md`);
    else assert.ok(existsSync(path.join(REPO_ROOT, link)), `${link} is a file in the repository`);
  }
});

async function offlineJourney(channel) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'readnest-ac-005-8-'));
  const log = path.join(dir, 'network.jsonl');
  writeFileSync(log, '');
  const blocked = [];
  const rt = await startRuntime({ env: { NODE_OPTIONS: guardOptions(), READNEST_TEST_NETWORK_LOG: log } });
  let browser;
  try {
    const own = (url) => url.startsWith(`${rt.origin}/`) || url.startsWith(`http://localhost:${rt.port}/`);
    browser = await chromium.launch({ channel, headless: true });
    const context = await browser.newContext({ viewport: DESKTOP, acceptDownloads: true });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (own(url)) return route.continue();
      blocked.push(url);
      return route.abort('internetdisconnected');
    });
    const watchSockets = (p) => p.on('websocket', (ws) => !own(ws.url().replace(/^ws/, 'http')) && blocked.push(ws.url()));
    context.on('page', watchSockets);
    const page = await context.newPage();
    watchSockets(page);
    // The library asks for its books from the page's own code, so once that request is answered the page is running and the file
    // input's change handler is attached. Choosing files before that loses them (M-0007 gate: an intermittent 3-minute timeout here).
    const libraryAsked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/books' && r.request().method() === 'GET', { timeout: 30_000 });
    await page.goto(`${rt.origin}/launch/${rt.launchToken}`);
    await page.waitForURL(`${rt.origin}/`);
    await libraryAsked;
    const session = (await context.cookies(`${rt.origin}/`)).find((c) => c.name === 'readnest_session');
    assert.ok(session, 'the browser holds the session cookie');
    const cookie = `readnest_session=${session.value}`;
    // The control: a request for another computer is aborted and recorded; then the record starts empty.
    assert.equal(await page.evaluate(() => fetch('https://example.invalid/').then(() => 'reached', () => 'refused')), 'refused', 'a remote request from the page fails');
    assert.deepEqual(blocked, ['https://example.invalid/'], 'the browser context records a request for another computer');
    blocked.length = 0;

    // Import: the library's own file picker, four books at once.
    await page.locator('input[aria-label="Choose books to add"]').setInputFiles(BOOKS.map((b) => ({ name: b.name, mimeType: b.mimeType, buffer: fixture(b.file) })));
    let books = [];
    await waitFor(async () => (books = await listBooks(rt, cookie)).length === BOOKS.length, { what: 'the four books to be ready', timeoutMs: 180_000, intervalMs: 500 });
    const titles = books.map((b) => b.title);
    await page.goto(`${rt.origin}/`);
    await awaitShelf(page, titles, titles, 'the library after the import');

    // Library search.
    const tideBook = books.find((b) => /tide/i.test(b.title));
    assert.ok(tideBook, `the TXT is listed (${JSON.stringify(titles)})`);
    const tide = tideBook.id;
    await searchFor(page, 'tide');
    await awaitShelf(page, titles, [tideBook.title], 'a library search for "tide"');

    // Read the TXT, highlight a passage with a note, and search inside it.
    await page.goto(readerUrl(rt, tide));
    await txtArticle(page).waitFor({ state: 'visible', timeout: 30_000 }).catch(() => assert.fail('the TXT opens in the reader'));
    await awaitTxtText(page, '');
    await selectWithMouse(page, rt, { selector: TXT_P, contains: QUOTE, exact: QUOTE });
    await button(page, 'Add note').click();
    const editor = page.locator('textarea').filter({ visible: true }).first();
    await editor.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Add note opens a text area'));
    await editor.fill('Written with no network.');
    await page.getByRole('button', { name: /^Save( note)?$/ }).first().click();
    await waitFor(async () => (await listAnnotations(rt, cookie, tide)).some((a) => a.note === 'Written with no network.'), { what: 'the note to be saved' });
    await page.getByRole('button', { name: 'Search', exact: true }).first().click();
    const search = panel(page, 'Search').or(page.getByRole('search')).first();
    const field = search.getByRole('searchbox').or(search.getByRole('textbox', { name: /^Search/i })).first();
    await field.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Search opens a search field'));
    await field.fill('tide');
    await field.press('Enter');
    await search.getByText(/\d+ match(es)?\b/).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => assert.fail('the book search shows its matches'));

    // Read the EPUB and the PDF, and bookmark a place in each.
    for (const book of books.filter((b) => b.format !== 'txt' && !/careful/i.test(b.title))) {
      await page.goto(readerUrl(rt, book.id));
      await contentFrame(page, rt);
      if (book.format === 'pdf') await inBookFrames(page, rt, () => document.querySelector('canvas') !== null, 'the PDF to show a page');
      else await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== null, { what: 'the EPUB to show its text', timeoutMs: 30_000 });
      await waitFor(
        async () => {
          if ((await listBookmarks(rt, cookie, book.id)).length > 0) return true;
          await button(page, 'Bookmark this place').click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(700);
          return false;
        },
        { what: `a bookmark in ${book.title}`, timeoutMs: 30_000, intervalMs: 300 },
      );
    }

    // The hostile EPUB asks for remote images, styles, a form and a refresh: the reader shows it, and none of it is fetched.
    const careful = books.find((b) => /careful/i.test(b.title));
    await page.goto(readerUrl(rt, careful.id));
    await contentFrame(page, rt);
    await inBookFrames(page, rt, () => (document.body?.textContent ?? '').includes('A careful reader'), 'the hostile EPUB to show its text');
    await page.waitForTimeout(2000);

    // Export notes from Details.
    await page.goto(`${rt.origin}/`);
    await awaitShelf(page, titles, titles, 'the library before the export');
    await openDetails(page, tideBook.title);
    await button(page, 'Export notes…').click();
    const exported = await downloadFrom(page, button(dialogOf(page, 'Export notes'), 'JSON (.json)'), dir, 'Export notes as JSON');
    assert.ok(readFileSync(exported, 'utf8').includes('Written with no network.'), 'the export holds the note');

    // Backup, then restore it with the confirmation.
    await page.goto(`${rt.origin}/backup`);
    await page.getByRole('heading', { name: 'Backup and restore', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });
    await button(page, 'Make a backup').click();
    await shown(page, /^Your backup is ready \(.+\)\.$/, 'a backup that has been made', 90_000);
    const backup = await downloadFrom(page, link(page, 'Download backup'), dir, 'Download backup');
    await shown(page, 'Backup downloaded. Readnest kept no copy.', 'a downloaded backup');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10_000 }), button(page, 'Restore from a backup…').click()]);
    await chooser.setFiles(backup);
    await button(page, 'Replace library…').waitFor({ state: 'visible', timeout: 180_000 }).catch(() => assert.fail('the backup is checked and ready to restore'));
    await button(page, 'Replace library…').click();
    await button(dialogOf(page, 'Replace library'), 'Replace library').click();
    await shown(page, /^Library restored from the backup of .+\.$/, 'a confirmed restore', 60_000);
    const restored = await listBooks(rt, cookie);
    assert.deepEqual(restored.map((b) => b.title).sort(), [...titles].sort(), 'the restored library holds the same books');

    // Nothing left this PC.
    assert.deepEqual(blocked, [], 'the browser asked for nothing outside Readnest');
    const { loaded, remote } = guardLog(log);
    assert.ok(loaded >= 1, 'the offline guard was loaded into the runtime');
    assert.deepEqual(remote, [], 'the runtime made no request outside this PC');
  } finally {
    await browser?.close().catch(() => {});
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const channel of CHANNELS) {
  test(`AC-005-8 [${channel}] importing, reading, notes, search, export, backup and restore make no request outside this PC`, async () => {
    await offlineJourney(channel);
  });
}

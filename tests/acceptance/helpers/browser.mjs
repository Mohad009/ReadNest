// Browser journeys for M-0002 (D-033): playwright-core drives the Chrome and Edge already installed on the PC and
// on windows-latest (channel 'chrome' and 'msedge'), so no browser is downloaded. Tests stay on node:test.
//
// The reader's accessible names these journeys rely on (DES-0002, Behaviour 4-8 and READ-08 "named controls"); the
// tasks that build the reader (T-0012, T-0013) keep them:
//   iframe titled "Book content" (its document on http://localhost:<port>)
//   buttons "Back to library", "Contents", "Appearance", "Next chapter", "Previous chapter"
//   the Contents panel lists each navigation entry as a link or button named by its title
//   the Appearance panel: radio groups "Page colour" (Follow app, Light, Sepia, Dark), "Font" (Original, Serif,
//     Sans), "Page width" (Narrow, Comfortable, Wide), "Direction" (Book, Left to right, Right to left); sliders or
//     spin buttons labelled "Text size" and "Line spacing" that ArrowUp raises
//   PDF: a field labelled "Page number" (Enter goes to the page), buttons "Zoom in", "Zoom out", "Fit width",
//     "Fit page"; the text "This PDF has no selectable text." for an image-only PDF
//   the save state text "Saved to this PC"
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { WEB_DIR, startRuntime, waitFor } from './runtime.mjs';

const requireFromWeb = createRequire(path.join(WEB_DIR, 'package.json'));
const { chromium } = requireFromWeb('playwright-core');

export const CHANNELS = ['chrome', 'msedge'];
export const DESKTOP = { width: 1280, height: 800 };
export const NARROW = { width: 360, height: 780 };

/**
 * Starts a runtime and a browser on `channel`, signs the browser in through the launch link, and runs
 * body({ rt, browser, context, page, cookie }). `cookie` is the browser's session as a Cookie header value, for
 * HTTP calls made alongside the page. Everything is closed afterwards.
 */
export async function withBrowserRuntime(channel, body, { viewport = DESKTOP } = {}) {
  const rt = await startRuntime();
  let browser;
  try {
    browser = await chromium.launch({ channel, headless: true });
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const response = await page.goto(`http://127.0.0.1:${rt.port}/launch/${rt.launchToken}`);
    assert.ok(response, 'the launch link answered');
    await page.waitForURL(`http://127.0.0.1:${rt.port}/`);
    const session = (await context.cookies(`http://127.0.0.1:${rt.port}/`)).find((c) => c.name === 'readnest_session');
    assert.ok(session, 'the browser holds the session cookie');
    const cookie = `readnest_session=${session.value}`;
    return await body({ rt, browser, context, page, cookie });
  } finally {
    await browser?.close().catch(() => {});
    await rt.stop();
  }
}

/** The app's reader page for a book. */
export function readerUrl(rt, bookId) {
  return `http://127.0.0.1:${rt.port}/books/${bookId}`;
}

/** Waits for the content frame and returns its Playwright Frame. */
export async function contentFrame(page, rt) {
  const element = page.locator('iframe[title="Book content"]');
  await element.waitFor({ state: 'attached', timeout: 30_000 });
  const handle = await element.elementHandle();
  const frame = await handle.contentFrame();
  assert.ok(frame, 'the content frame has a document');
  await waitFor(() => frame.url().startsWith(`http://localhost:${rt.port}/r/`), { what: 'the content frame to load from the content origin', timeoutMs: 30_000 });
  return frame;
}

/** Frames below the content frame (Readium's resource frames, PDF.js), the content frame included. */
export function bookFrames(page, rt) {
  return page.frames().filter((frame) => frame !== page.mainFrame() && (frame.url().startsWith(`http://localhost:${rt.port}/`) || frame.url().startsWith('blob:') || frame.url() === 'about:srcdoc' || frame.url() === 'about:blank'));
}

/**
 * The first paragraph with an id that is on screen, below the toolbar and above the bottom bar, in any book frame.
 * The corpus numbers paragraphs across the whole book (p1, p2, ...), so the id names a passage.
 */
export async function firstVisibleParagraph(page, rt, { top = 90, bottomMargin = 60 } = {}) {
  const viewportHeight = page.viewportSize().height;
  for (const frame of bookFrames(page, rt)) {
    let rects;
    try {
      rects = await frame.evaluate(() =>
        [...document.querySelectorAll('p[id]')].map((p) => {
          const r = p.getBoundingClientRect();
          return [p.id, r.top, r.bottom, window.innerHeight];
        }),
      );
    } catch {
      continue;
    }
    if (!rects.length) continue;
    const element = await frame.frameElement().catch(() => null);
    const box = element ? await element.boundingBox() : null;
    if (!box) continue;
    for (const [id, rTop, rBottom, innerHeight] of rects) {
      const insideFrame = rBottom > 0 && rTop < innerHeight;
      const onScreen = box.y + rBottom > top && box.y + rTop < viewportHeight - bottomMargin;
      if (insideFrame && onScreen) return id;
    }
  }
  return null;
}

/** True when the paragraph with this id is on screen in some book frame. */
export async function paragraphOnScreen(page, rt, id) {
  const viewportHeight = page.viewportSize().height;
  for (const frame of bookFrames(page, rt)) {
    let rect;
    try {
      rect = await frame.evaluate((pid) => {
        const p = document.getElementById(pid);
        if (!p) return null;
        const r = p.getBoundingClientRect();
        return [r.top, r.bottom, window.innerHeight];
      }, id);
    } catch {
      continue;
    }
    if (!rect) continue;
    const element = await frame.frameElement().catch(() => null);
    const box = element ? await element.boundingBox() : null;
    if (!box) continue;
    const [rTop, rBottom, innerHeight] = rect;
    if (rBottom > 0 && rTop < innerHeight && box.y + rBottom > 0 && box.y + rTop < viewportHeight) return true;
  }
  return false;
}

/** Scrolls the book by the mouse wheel over the middle of the content frame. */
export async function scrollBook(page, steps = 6, delta = 600) {
  const frame = page.locator('iframe[title="Book content"]');
  const box = await frame.boundingBox();
  assert.ok(box, 'the content frame is on screen');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(150);
  }
}

/** The computed `direction` of the body of every book frame that holds paragraphs. */
export async function bookDirections(page, rt) {
  const out = [];
  for (const frame of bookFrames(page, rt)) {
    try {
      const value = await frame.evaluate(() => (document.querySelector('p[id]') ? getComputedStyle(document.querySelector('p[id]')).direction : null));
      if (value) out.push(value);
    } catch {
      // a frame that went away while we looked
    }
  }
  return out;
}

/** Collects console text from every frame of the page. */
export function collectConsole(page) {
  const lines = [];
  page.on('console', (message) => lines.push(message.text()));
  return lines;
}

/** Asserts the app page does not scroll sideways. */
export async function assertNoHorizontalScroll(page, what) {
  const sizes = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  assert.ok(sizes[0] <= sizes[1] + 1, `${what}: the page does not scroll horizontally (${sizes[0]} > ${sizes[1]})`);
}

/**
 * Presses Tab until every wanted accessible name has had focus, or `limit` presses. Returns the names seen. A focused
 * control inside a radio group (role radiogroup or a fieldset) also adds `group:<group name>`.
 */
export async function tabThrough(page, wanted, limit = 40) {
  const seen = new Set();
  for (let i = 0; i < limit && !wanted.every((name) => seen.has(name)); i++) {
    await page.keyboard.press('Tab');
    const names = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return [];
      const nameOf = (node) => {
        const by = node.getAttribute('aria-labelledby');
        if (by) return by.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim();
        return (node.getAttribute('aria-label') || node.querySelector(':scope > legend')?.textContent || '').trim();
      };
      const group = el.closest('[role="radiogroup"], fieldset');
      const groupName = group ? nameOf(group) : '';
      const labelled = el.getAttribute('aria-labelledby');
      const fromLabel = labelled ? labelled.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
      const fromFor = el.labels && el.labels[0] ? el.labels[0].textContent : '';
      const own = (el.getAttribute('aria-label') || fromLabel || fromFor || el.textContent || el.getAttribute('title') || '').trim();
      return [own, groupName ? `group:${groupName}` : ''].filter(Boolean);
    });
    for (const name of names) seen.add(name);
  }
  return seen;
}

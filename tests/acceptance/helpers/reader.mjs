// Browser helpers for M-0003's journeys (D-033; docs/specs/DES-0003-bookmarks-notes-search.md, Behaviour 1 and 10):
// operating a named control by pointer or by keyboard alone, checking the visible focus ring, finding a reader panel
// and its box, and reading where the TXT reader is. They rely only on accessible names, roles and what is on screen.
//
// Names and roles these helpers and the M-0003 journeys rely on, beyond those in helpers/browser.mjs:
//   the TXT reader's text is an article named "Book text" whose paragraphs are elements on screen
//   reader toolbar buttons "Bookmark this place" and "Bookmarks" (DES-0003 Behaviour 1)
//   the Bookmarks panel is a complementary region, dialog or region named "Bookmarks" (as M-0002's panels are named
//     by their heading); each entry shows its label and offers buttons whose names start "Go to", "Rename", "Delete"
//   Rename puts keyboard focus in a text field holding the label; Enter saves it
//   the panel closes on Escape while it has focus, and has a button whose name starts "Close"
//   the empty panel says "No bookmarks yet."
//   Delete shows a button whose name starts "Undo" for 8 seconds
// For highlights and notes (DES-0003 Behaviour 2-4; AC-003-5):
//   a selection made with the mouse in the TXT text or in the book frame shows the highlight bar near the bottom of the
//     reader: buttons "Yellow", "Green", "Blue", "Add note" and "Cancel"
//   Add note opens a text area (a textarea element) for the note, saved by a button "Save" (or "Save note")
//   a highlight is drawn as a background in its DESIGN.md colour (yellow #FDE68A, green #BBF7D0, blue #BFDBFE, possibly
//     blended over the page), behind the passage's own text
//   reader toolbar button "Notes"; the Notes panel is named "Notes" (as the Bookmarks panel is), shows each entry's quoted
//     passage and note as text, an entry is selected by a click on its quoted text, and its filter is a search field (a
//     searchbox, or a text field named Search… or Filter…); an unresolved entry shows "Passage not found"
// For in-book search (DES-0003 Behaviour 6; AC-003-6):
//   reader toolbar button "Search" opens a search landmark or a panel named "Search" holding a search field (a searchbox,
//     or a text field whose name starts "Search"), the count ("11 matches", "1 match", "1,000+ matches"), the results
//     (each a clickable element whose text holds the match in its context), buttons "Previous" and "Next" (or
//     "Previous match"/"Next match", "Previous result"/"Next result") and a button whose name starts "Close"
//   Enter in the field runs the search; while it runs the UI shows a progress bar, aria-busy="true" or "Searching…"
//   a shown match is marked by a background behind its text, until the search closes
//   no results: "No matches for …"; an image-only PDF: "This PDF has no searchable text."
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { bookFrames } from './browser.mjs';
import { waitFor } from './runtime.mjs';

/** The accessible name of the focused element in the app document ('' for none), as a screen reader would read it. */
export function focusedName(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return '';
    const byIds = (ids) => ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    const labelled = el.getAttribute('aria-labelledby');
    const fromFor = el.labels && el.labels[0] ? el.labels[0].textContent : '';
    const name = el.getAttribute('aria-label') || (labelled ? byIds(labelled) : '') || fromFor || (el.tagName === 'IFRAME' ? el.title : el.textContent) || el.getAttribute('title') || '';
    return name.replace(/\s+/g, ' ').trim();
  });
}

function matches(name, wanted) {
  return typeof wanted === 'string' ? name === wanted : wanted.test(name);
}

/**
 * Moves keyboard focus to the control named `wanted` (a string for an exact name, or a RegExp) with Tab, or with
 * Shift+Tab when Tab does not reach it within `limit` presses, and asserts the focus ring is visible on it.
 */
export async function focusByKeyboard(page, wanted, { limit = 60, what = String(wanted) } = {}) {
  if (matches(await focusedName(page), wanted)) {
    await assertFocusVisible(page, what);
    return;
  }
  const seen = new Set();
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < limit; i++) {
      await page.keyboard.press(key);
      const name = await focusedName(page);
      seen.add(name);
      if (matches(name, wanted)) {
        await assertFocusVisible(page, what);
        return;
      }
    }
  }
  assert.fail(`${what} cannot be reached by Tab or Shift+Tab (focus visited: ${[...seen].filter(Boolean).slice(0, 40).join(' | ')})`);
}

/** Asserts the focused element is on screen and shows a focus ring (an outline or a box shadow, on it or its label). */
export async function assertFocusVisible(page, what) {
  const state = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const ringOn = (node) => {
      if (!node || node === document.body) return false;
      const style = getComputedStyle(node);
      return (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || (style.boxShadow && style.boxShadow !== 'none');
    };
    const r = el.getBoundingClientRect();
    return {
      ring: ringOn(el) || ringOn(el.parentElement) || ringOn(el.parentElement?.parentElement),
      onScreen: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth,
    };
  });
  assert.ok(state, `${what}: something has keyboard focus`);
  assert.ok(state.onScreen, `${what}: the focused control is on screen`);
  assert.ok(state.ring, `${what}: the focused control shows a visible focus ring`);
}

/**
 * Operates a control: by pointer, a click on the button named `wanted` (inside `within` when given); by keyboard,
 * Tab to it, check its focus ring, and Enter.
 */
export async function activate(page, by, wanted, { within = page, what = String(wanted), timeout = 10_000 } = {}) {
  if (by === 'keyboard') {
    await focusByKeyboard(page, wanted, { what });
    await page.keyboard.press('Enter');
    return;
  }
  const button = within.getByRole('button', typeof wanted === 'string' ? { name: wanted, exact: true } : { name: wanted }).first();
  await button.waitFor({ state: 'visible', timeout }).catch(() => assert.fail(`${what}: no visible button named ${wanted}`));
  await button.click();
}

/** A reader panel by its name: a complementary region, a dialog or a region (DESIGN.md: a side panel or a sheet). */
export function panel(page, name) {
  return page.getByRole('complementary', { name, exact: true }).or(page.getByRole('dialog', { name, exact: true })).or(page.getByRole('region', { name, exact: true })).first();
}

/**
 * Asserts the panel's shape at this width (DES-0003 Behaviour 1, DESIGN.md Reader): a 300 px side panel at 1024 px and
 * wider; a sheet across the window below that.
 */
export async function assertPanelShape(page, locator, what) {
  const box = await locator.boundingBox();
  assert.ok(box, `${what}: the panel is on screen`);
  const { width } = page.viewportSize();
  if (width >= 1024) {
    assert.ok(Math.abs(box.width - 300) <= 24, `${what}: a 300 px side panel at ${width} px (${Math.round(box.width)} px)`);
  } else {
    assert.ok(box.width >= width * 0.9, `${what}: a sheet across the window at ${width} px (${Math.round(box.width)} px wide)`);
    assert.ok(box.x >= -1 && box.x + box.width <= width + 1, `${what}: the sheet stays inside the window`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The TXT reader (DES-0001 Behaviour 5: paragraphs of text nodes in the app document)
// ---------------------------------------------------------------------------------------------------------------

export function txtArticle(page) {
  return page.getByRole('article', { name: 'Book text' });
}

/** Waits for the TXT reader to show its text. */
export async function awaitTxtText(page, startsWith) {
  await txtArticle(page).waitFor({ state: 'visible', timeout: 30_000 });
  await waitFor(async () => (await firstVisibleTxtParagraph(page)) !== null, { what: 'TXT text on screen', timeoutMs: 30_000 });
  if (startsWith) await page.getByText(startsWith).first().waitFor({ state: 'attached', timeout: 30_000 });
}

/**
 * The text of the first paragraph of the TXT reader that is on screen below the toolbar (`top`) and above the bottom
 * bar, or null.
 */
export function firstVisibleTxtParagraph(page, { top = 64, bottomMargin = 48 } = {}) {
  return page.evaluate(
    ([topEdge, margin]) => {
      const article = document.querySelector('article[aria-label="Book text"]');
      if (!article) return null;
      for (const p of article.querySelectorAll('p')) {
        const r = p.getBoundingClientRect();
        if (r.bottom > topEdge && r.top < window.innerHeight - margin && p.textContent.trim()) return p.textContent;
      }
      return null;
    },
    [top, bottomMargin],
  );
}

/** True when a paragraph of the TXT reader that starts with `startsWith` is on screen. */
export function txtParagraphOnScreen(page, startsWith) {
  return page.evaluate((prefix) => {
    const article = document.querySelector('article[aria-label="Book text"]');
    if (!article) return false;
    for (const p of article.querySelectorAll('p')) {
      if (!p.textContent.startsWith(prefix)) continue;
      const r = p.getBoundingClientRect();
      return r.bottom > 0 && r.top < window.innerHeight;
    }
    return false;
  }, startsWith);
}

/** Scrolls the TXT reader by the mouse wheel over its text. */
export async function scrollTxt(page, steps = 6, delta = 600) {
  const box = await txtArticle(page).boundingBox();
  assert.ok(box, 'the TXT text is on screen');
  const viewport = page.viewportSize();
  await page.mouse.move(box.x + box.width / 2, Math.min(viewport.height / 2, box.y + box.height / 2));
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(150);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Text on screen, in the app document (TXT) or in a book frame (EPUB, PDF), as page coordinates
// ---------------------------------------------------------------------------------------------------------------

/**
 * Runs in a document: finds the element `where` names ({ id } or { selector, startsWith } or { selector, contains }),
 * optionally scrolls it into view, and returns the client rects of `where.exact` inside its text (the whole element's
 * text when no `exact`), of its first and last character, and its direction. Text is read across child nodes, so text
 * the reader wrapped in marks is still found.
 */
function locateInDocument(where) {
  const pick = () => {
    if (where.id) return document.getElementById(where.id);
    for (const el of document.querySelectorAll(where.selector ?? 'p')) {
      const text = el.textContent ?? '';
      if (where.startsWith !== undefined ? text.startsWith(where.startsWith) : text.includes(where.contains)) return el;
    }
    return null;
  };
  const el = pick();
  if (!el) return null;
  if (where.scroll) {
    const r = el.getBoundingClientRect();
    if (r.top < 90 || r.bottom > window.innerHeight - 70) el.scrollIntoView({ block: 'center' });
  }
  const nodes = [];
  let text = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push([n, text.length]);
    text += n.data;
  }
  const from = where.exact === undefined ? 0 : text.indexOf(where.exact);
  if (from < 0 || !nodes.length) return { text, found: false };
  const to = where.exact === undefined ? text.length : from + where.exact.length;
  const point = (offset, atEnd) => {
    for (const [n, start] of nodes) {
      const end = start + n.data.length;
      if (atEnd ? offset <= end : offset < end) return [n, offset - start];
    }
    const [n] = nodes[nodes.length - 1];
    return [n, n.data.length];
  };
  const rectsOf = (a, b) => {
    const range = document.createRange();
    range.setStart(...point(a, false));
    range.setEnd(...point(b, true));
    return [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5).map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));
  };
  const charRect = (offset, step) => {
    for (let o = offset; o >= from && o < to; o += step) {
      const [r] = rectsOf(o, o + 1);
      if (r) return r;
    }
    return null;
  };
  return { text, found: true, rects: rectsOf(from, to), first: charRect(from, 1), last: charRect(to - 1, -1), direction: getComputedStyle(el).direction, innerHeight: window.innerHeight };
}

/**
 * Where `where` is on the page: the app document first, then every book frame (`rt` given). Returns null when it is
 * in no document; otherwise its rects in page coordinates (frame offsets added) that are inside the window below the
 * toolbar, with `onScreen` when there is one.
 */
export async function locateText(page, rt, where) {
  const viewport = page.viewportSize();
  for (const frame of [page.mainFrame(), ...(rt ? bookFrames(page, rt) : [])]) {
    let got;
    try {
      got = await frame.evaluate(locateInDocument, where);
    } catch {
      continue;
    }
    if (!got) continue;
    if (!got.found) return { ...got, onScreen: false };
    let dx = 0;
    let dy = 0;
    if (frame !== page.mainFrame()) {
      const element = await frame.frameElement().catch(() => null);
      const box = element ? await element.boundingBox() : null;
      if (!box) continue;
      dx = box.x;
      dy = box.y;
    }
    const move = (r) => (r ? { x: r.x + dx, y: r.y + dy, width: r.width, height: r.height } : null);
    const inside = (r) => r.y + r.height > 56 && r.y < viewport.height && r.x + r.width > 0 && r.x < viewport.width && r.y + r.height - dy > 0 && r.y - dy < got.innerHeight;
    const rects = got.rects.map(move).filter(inside);
    return { text: got.text, found: true, rects, first: move(got.first), last: move(got.last), direction: got.direction, onScreen: rects.length > 0 };
  }
  return null;
}

/** Selects `where.exact` with the mouse, pressing at its first character and releasing after its last. */
export async function selectWithMouse(page, rt, where) {
  const spot = await locateText(page, rt, { ...where, scroll: true });
  assert.ok(spot?.found, `the text to select is in the book: ${JSON.stringify(where.exact).slice(0, 60)}`);
  await page.waitForTimeout(400); // let a scroll into view settle
  const placed = await locateText(page, rt, where);
  assert.ok(placed?.onScreen && placed.first && placed.last, `the text to select is on screen: ${JSON.stringify(where.exact).slice(0, 60)}`);
  const rtl = placed.direction === 'rtl';
  const start = { x: rtl ? placed.first.x + placed.first.width - 1 : placed.first.x + 1, y: placed.first.y + placed.first.height / 2 };
  const end = { x: rtl ? placed.last.x + 1 : placed.last.x + placed.last.width - 1, y: placed.last.y + placed.last.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move((start.x + end.x) / 2, (start.y + end.y) / 2, { steps: 5 });
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
}

// ---------------------------------------------------------------------------------------------------------------
// Colours on screen (a highlight, a search mark), read from a screenshot
// ---------------------------------------------------------------------------------------------------------------

/** DESIGN.md Reading themes: the highlight colours. */
export const HIGHLIGHT_COLOURS = { yellow: [0xfd, 0xe6, 0x8a], green: [0xbb, 0xf7, 0xd0], blue: [0xbf, 0xdb, 0xfe] };

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG (as the browser's screenshots are) to { width, height, rgb(x, y) }. */
export function decodePng(buffer) {
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('latin1', at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'an 8-bit PNG');
      assert.equal(data[12], 0, 'a non-interlaced PNG');
      channels = { 2: 3, 6: 4 }[data[9]];
      assert.ok(channels, `an RGB or RGBA PNG (colour type ${data[9]})`);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[y * stride + i - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= channels ? out[(y - 1) * stride + i - channels] : 0;
      let value = line[i];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + i] = value & 0xff;
    }
  }
  return { width, height, rgb: (x, y) => [out[y * stride + x * channels], out[y * stride + x * channels + 1], out[y * stride + x * channels + 2]] };
}

export function colourDistance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** A screenshot of a page area, decoded, with the area's page offset: { x, y, width, height, rgb(x, y) }. */
export async function screenArea(page, rect) {
  const viewport = page.viewportSize();
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const clip = { x, y, width: Math.max(1, Math.min(viewport.width - x, Math.ceil(rect.width))), height: Math.max(1, Math.min(viewport.height - y, Math.ceil(rect.height))) };
  const image = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  return { ...image, x, y };
}

/** The most common colour in part of a decoded image (colours grouped 8 levels to a step, then averaged). */
export function dominantIn(image, x0 = 0, y0 = 0, width = image.width, height = image.height) {
  const buckets = new Map();
  for (let py = y0; py < Math.min(image.height, y0 + height); py++) {
    for (let px = x0; px < Math.min(image.width, x0 + width); px++) {
      const [r, g, b] = image.rgb(px, py);
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const entry = buckets.get(key) ?? [0, 0, 0, 0];
      entry[0] += r;
      entry[1] += g;
      entry[2] += b;
      entry[3] += 1;
      buckets.set(key, entry);
    }
  }
  let best = [255, 255, 255, 0];
  for (const entry of buckets.values()) if (entry[3] > best[3]) best = entry;
  return best[3] ? [best[0] / best[3], best[1] / best[3], best[2] / best[3]] : [255, 255, 255];
}

/** The most common colour in a page area: its background. */
export async function dominantColour(page, rect) {
  return dominantIn(await screenArea(page, rect));
}

/** Which highlight colour, drawn over `background` at some opacity, best explains `colour`: { name, residual }. */
export function nearestHighlight(colour, background) {
  let best = { name: null, residual: Infinity };
  for (const [name, swatch] of Object.entries(HIGHLIGHT_COLOURS)) {
    for (let alpha = 0.15; alpha <= 1.0001; alpha += 0.05) {
      const blend = swatch.map((v, i) => alpha * v + (1 - alpha) * background[i]);
      const residual = colourDistance(blend, colour);
      if (residual < best.residual) best = { name, residual };
    }
  }
  return best;
}

/**
 * The background behind `where.exact` and behind `reference.exact` (text of the same passage that nothing should mark),
 * read from the screen: { found, onScreen, colour, background, tinted, highlight }. `tinted` is true when the text's
 * background differs from the reference's; `highlight` is the nearest highlight colour.
 */
export async function backgroundBehind(page, rt, where, reference) {
  const spot = await locateText(page, rt, where);
  const ref = await locateText(page, rt, reference);
  if (!spot?.onScreen || !ref?.onScreen) return { found: Boolean(spot?.found), onScreen: false };
  const colour = await dominantColour(page, spot.rects[0]);
  const background = await dominantColour(page, ref.rects[0]);
  return { found: true, onScreen: true, colour, background, tinted: colourDistance(colour, background) > 12, highlight: nearestHighlight(colour, background) };
}

function describeColour(c) {
  return c ? `rgb(${c.map((v) => Math.round(v)).join(', ')})` : 'none';
}

function describeSeen(seen) {
  return `seen ${describeColour(seen?.colour)} over ${describeColour(seen?.background)}, nearest ${seen?.highlight?.name} at ${Math.round(seen?.highlight?.residual ?? 0)}, on screen ${Boolean(seen?.onScreen)}`;
}

/**
 * Waits until `where.exact` is drawn on screen with the `colour` highlight behind it (scrolling it into view when it is
 * off screen), with `reference` (other text of the same passage) undrawn.
 */
export async function awaitHighlightDrawn(page, rt, where, reference, colour, what, { timeoutMs = 15_000 } = {}) {
  let seen;
  try {
    await waitFor(
      async () => {
        await locateText(page, rt, { ...where, scroll: true });
        seen = await backgroundBehind(page, rt, where, reference);
        return seen.onScreen && seen.tinted && seen.highlight.name === colour && seen.highlight.residual < 30;
      },
      { what, timeoutMs, intervalMs: 400 },
    );
  } catch {
    assert.fail(`${what}: a ${colour} highlight is drawn behind the passage (${describeSeen(seen)})`);
  }
}

/** Waits until `where.exact` is on screen with a mark (any background unlike `reference`'s) behind it. */
export async function awaitMarked(page, rt, where, reference, what, { timeoutMs = 10_000 } = {}) {
  let seen;
  try {
    await waitFor(
      async () => {
        seen = await backgroundBehind(page, rt, where, reference);
        return seen.onScreen && seen.tinted;
      },
      { what, timeoutMs, intervalMs: 300 },
    );
  } catch {
    assert.fail(`${what}: the text is on screen and marked (${describeSeen(seen)})`);
  }
}

/** Asserts `where.exact` is on screen with nothing drawn behind it (its background is the reference's). */
export async function assertNotDrawn(page, rt, where, reference, what) {
  const seen = await backgroundBehind(page, rt, where, reference);
  assert.ok(seen.onScreen, `${what}: the passage is on screen`);
  assert.ok(!seen.tinted, `${what}: nothing is drawn behind the passage (${describeSeen(seen)})`);
}

/**
 * Page areas inside `rect` (tiles of `tile` px, page coordinates) whose background is a light tint unlike `background`:
 * where something is drawn behind text. Text itself is dark, so its tiles do not count.
 */
export async function tintedTiles(page, rect, background, tile = 16) {
  const image = await screenArea(page, rect);
  const out = [];
  for (let y = 0; y + tile <= image.height; y += tile) {
    for (let x = 0; x + tile <= image.width; x += tile) {
      const colour = dominantIn(image, x, y, tile, tile);
      const light = (colour[0] + colour[1] + colour[2]) / 3 > 120;
      if (light && colourDistance(colour, background) > 12) out.push({ x: image.x + x, y: image.y + y, width: tile, height: tile, colour });
    }
  }
  return out;
}

/** The union of rects (page coordinates). */
export function unionRect(rects) {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return { x, y, width: Math.max(...rects.map((r) => r.x + r.width)) - x, height: Math.max(...rects.map((r) => r.y + r.height)) - y };
}

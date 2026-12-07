// The PDF reader's pure parts (DES-0002, Behaviour 5 and 7; Locators): zoom steps within 50-400 % and the fits, the place a
// scroll position is on and the scroll position a place needs, the pages kept rendered (at most 8), the outline as the Contents
// panel lists it, where a PDF opens, the page field, the PDF messages of the frame protocol, and the PDF locator a save sends.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { PdfLocatorV1 } from '../src/lib/contracts.ts';
import {
  AUTO_MAX,
  destinationOffset,
  fitZoom,
  flattenOutline,
  MAX_RENDERED,
  pagesToRender,
  placeAt,
  scrollTopFor,
  visiblePages,
  zoomFor,
  zoomIn,
  zoomOut,
  type PageBox,
} from '../src/features/reader/adapters/pdf-model.ts';
import { readAppMessage, readFrameMessage } from '../src/features/reader/frame-protocol.ts';
import { pageEntry, pdfPercent, pdfStartOf, shownPosition } from '../src/features/reader/pdf-position.ts';
import { locatorOf, pendingKey, readPending } from '../src/features/reader/save-controller.ts';
import { initialState, pdfOrdinal, start, step } from '../src/features/reader/save-machine.ts';

const HASH = 'c'.repeat(64);

/** Three pages 1000 px tall with 16 px around and between them. */
const BOXES: PageBox[] = [
  { top: 16, height: 1000 },
  { top: 1032, height: 1000 },
  { top: 2048, height: 1000 },
];

test('Zoom in and Zoom out step through 50-400 % and stop at the ends; a fit below 50 % does not shrink further', () => {
  assert.equal(zoomIn(100), 110);
  assert.equal(zoomIn(137.5), 150);
  assert.equal(zoomIn(400), 400);
  assert.equal(zoomOut(100), 90);
  assert.equal(zoomOut(137.5), 125);
  assert.equal(zoomOut(50), 50);
  assert.equal(zoomOut(42), 42);
  assert.equal(zoomIn(42), 50);
  assert.deepEqual(zoomFor('in', 125), { mode: 'step', zoom: 150 });
  assert.deepEqual(zoomFor('out', 125), { mode: 'step', zoom: 110 });
  assert.deepEqual(zoomFor('fit-width', 125), { mode: 'fit-width', zoom: null });
  assert.deepEqual(zoomFor('fit-page', 125), { mode: 'fit-page', zoom: null });
});

test('fit width fills the width, fit page shows the whole page, and the default fits the width up to 125 %', () => {
  const page = { width: 816, height: 1056 };
  assert.equal(fitZoom('fit-width', page, { width: 1224, height: 600 }), 150);
  assert.equal(fitZoom('fit-page', page, { width: 1224, height: 528 }), 50);
  assert.equal(fitZoom('fit-page', page, { width: 408, height: 5000 }), 50);
  assert.equal(fitZoom('auto', page, { width: 1224, height: 600 }), AUTO_MAX);
  assert.equal(fitZoom('auto', page, { width: 408, height: 600 }), 50);
  assert.equal(fitZoom('fit-width', page, { width: 1, height: 1 }), 10, 'a fit never goes below 10 %');
  assert.equal(fitZoom('fit-width', page, { width: 100_000, height: 1 }), 400, 'nor above 400 %');
  assert.equal(fitZoom('fit-width', { width: 0, height: 0 }, { width: 500, height: 500 }), 100);
});

test('the place is the page under the reading line and how far down it; the gap after a page is its end', () => {
  assert.deepEqual(placeAt(BOXES, 16, false), { page: 1, offset_y: 0 });
  assert.deepEqual(placeAt(BOXES, 516, false), { page: 1, offset_y: 0.5 });
  assert.deepEqual(placeAt(BOXES, 1024, false), { page: 1, offset_y: 1 });
  assert.deepEqual(placeAt(BOXES, 1032 + 250, false), { page: 2, offset_y: 0.25 });
  assert.deepEqual(placeAt(BOXES, 0, false), { page: 1, offset_y: 0 });
  assert.deepEqual(placeAt(BOXES, 9999, false), { page: 3, offset_y: 1 });
  assert.deepEqual(placeAt([], 100, false), { page: 1, offset_y: 0 });
});

test('at the end of the view a last page the line cannot reach is the place, from its top', () => {
  assert.deepEqual(placeAt(BOXES, 1600, true), { page: 3, offset_y: 0 });
  assert.deepEqual(placeAt(BOXES, 2548, true), { page: 3, offset_y: 0.5 }, 'once the line reaches it, the measured place stands');
});

test('the scroll position for a place puts it on the reading line, and reading it back gives the same place', () => {
  assert.equal(scrollTopFor(BOXES, { page: 2, offset_y: 0.4 }, 16), 1032 + 400 - 16);
  assert.equal(scrollTopFor(BOXES, { page: 1, offset_y: 0 }, 16), 0);
  assert.equal(scrollTopFor(BOXES, { page: 9, offset_y: 0 }, 16), 2048 - 16, 'a page past the end goes to the last');
  assert.equal(scrollTopFor([], { page: 1, offset_y: 0 }, 16), 0);
  for (const place of [{ page: 1, offset_y: 0.3 }, { page: 2, offset_y: 0.55 }, { page: 3, offset_y: 0.9 }]) {
    assert.deepEqual(placeAt(BOXES, scrollTopFor(BOXES, place, 16) + 16, false), place);
  }
});

test('the pages on screen are drawn first, then their neighbours, never more than 8', () => {
  assert.deepEqual(visiblePages(BOXES, 0, 800), [1]);
  assert.deepEqual(visiblePages(BOXES, 900, 1700), [1, 2]);
  assert.deepEqual(visiblePages(BOXES, 1020, 1030), [], 'a view on the gap between pages shows none');
  assert.deepEqual(pagesToRender([1], 3), [1, 2, 3]);
  assert.deepEqual(pagesToRender([5, 6], 100), [5, 6, 7, 4, 8, 3, 9, 2]);
  assert.equal(pagesToRender([50], 100).length, MAX_RENDERED);
  assert.deepEqual(pagesToRender([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 20), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(pagesToRender([], 3), []);
});

test('the outline is flattened in order; entries with no title or no page are left out, their children kept', () => {
  const { contents, places } = flattenOutline([
    { title: ' Chapter 1.\n The reeds ', page: 1, offsetY: 0, items: [{ title: 'A part', page: 1, offsetY: 0.5, items: [] }] },
    { title: 'A web link', page: null, offsetY: 0, items: [{ title: 'Chapter 2', page: 2, offsetY: 2, items: [] }] },
    { title: '', page: 3, offsetY: 0, items: [] },
  ]);
  assert.deepEqual(contents, [
    { id: 'o0', title: 'Chapter 1. The reeds', depth: 0 },
    { id: 'o1', title: 'A part', depth: 1 },
    { id: 'o2', title: 'Chapter 2', depth: 0 },
  ]);
  assert.deepEqual(places.get('o1'), { page: 1, offset_y: 0.5 });
  assert.deepEqual(places.get('o2'), { page: 2, offset_y: 1 }, 'an offset out of range is kept within the page');
  const long = flattenOutline([{ title: 'x'.repeat(900), page: 1, offsetY: 0, items: [] }]);
  assert.equal(long.contents[0].title.length, 500);
});

test('an outline destination points at the top of its page unless it names a place down it', () => {
  const letter = [0, 0, 612, 792];
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'XYZ' }, 0, 792, 0], letter), 0);
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'XYZ' }, 0, 396, 0], letter), 0.5);
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'FitH' }, 198], letter), 0.75);
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'XYZ' }, 0, null, 0], letter), 0);
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'Fit' }], letter), 0);
  assert.equal(destinationOffset([0], letter), 0);
  assert.equal(destinationOffset([{ num: 9, gen: 0 }, { name: 'XYZ' }, 0, 396, 0], [0, 0, 0, 0]), 0, 'a page with no height');
});

test("an outline destination is measured on its own page: that page's height, and a box whose bottom is not at 0 (R1/N2)", () => {
  // An A4 page (842 high) in a PDF whose first page is A5 (595 high): halfway down is 421, not 595's half.
  assert.equal(destinationOffset([{ num: 5, gen: 0 }, { name: 'XYZ' }, 0, 421, 0], [0, 0, 595, 842]), 0.5);
  // A MediaBox from y = 100 to 892: its top is 892, halfway is 496.
  assert.equal(destinationOffset([{ num: 5, gen: 0 }, { name: 'XYZ' }, 0, 892, 0], [0, 100, 612, 892]), 0);
  assert.equal(destinationOffset([{ num: 5, gen: 0 }, { name: 'XYZ' }, 0, 496, 0], [0, 100, 612, 892]), 0.5);
  assert.equal(destinationOffset([{ num: 5, gen: 0 }, { name: 'FitBH' }, 100], [0, 100, 612, 892]), 1);
});

test('a PDF opens at the unacknowledged save, else the saved PDF locator of this version, else the first page', () => {
  const saved: PdfLocatorV1 = { format: 'pdf', schema_version: 1, content_version: HASH, position: { page: 2, offset_y: 0.4 } };
  assert.deepEqual(pdfStartOf(HASH, saved, null), { page: 2, offset_y: 0.4 });
  assert.deepEqual(pdfStartOf(HASH, saved, { pdf: { page: 3, offset_y: 0.1 } }), { page: 3, offset_y: 0.1 });
  assert.equal(pdfStartOf('d'.repeat(64), saved, null), null, 'a locator of another version is not used');
  assert.equal(pdfStartOf(HASH, { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 4 } }, null), null);
  assert.equal(pdfStartOf(HASH, null, null), null);
});

test('the page field takes a whole number and keeps it within the PDF; anything else is nothing', () => {
  assert.equal(pageEntry('3', 12), 3);
  assert.equal(pageEntry(' 12 ', 12), 12);
  assert.equal(pageEntry('40', 12), 12);
  assert.equal(pageEntry('0', 12), 1);
  for (const bad of ['', 'two', '2.5', '-1', '1e3', '9999999999']) assert.equal(pageEntry(bad, 12), null, bad);
  assert.equal(pageEntry('1', 0), null);
  assert.equal(pdfPercent(1, 3), 33);
  assert.equal(pdfPercent(3, 3), 100);
  assert.equal(pdfPercent(5, 3), 100);
  assert.equal(pdfPercent(1, 0), 0);
});

test('the frame protocol carries PDF places, zoom actions and page jumps, and refuses anything out of range', () => {
  const position = { page: 2, offset_y: 0.25, page_count: 3, zoom: 125 };
  assert.deepEqual(readFrameMessage({ type: 'pdf-position', position, moved: true }), { type: 'pdf-position', position, moved: true });
  assert.deepEqual(readAppMessage({ type: 'open-pdf', start: null }), { type: 'open-pdf', start: null });
  assert.deepEqual(readAppMessage({ type: 'open-pdf', start: { page: 2, offset_y: 0.5, extra: 1 } }), { type: 'open-pdf', start: { page: 2, offset_y: 0.5 } });
  assert.deepEqual(readAppMessage({ type: 'go-page', page: 3 }), { type: 'go-page', page: 3 });
  assert.deepEqual(readAppMessage({ type: 'zoom', action: 'fit-page' }), { type: 'zoom', action: 'fit-page' });
  for (const bad of [
    { type: 'pdf-position', position: { ...position, page: 4 }, moved: true },
    { type: 'pdf-position', position: { ...position, page: 0 }, moved: true },
    { type: 'pdf-position', position: { ...position, offset_y: 1.5 }, moved: true },
    { type: 'pdf-position', position: { ...position, zoom: 0 }, moved: true },
    { type: 'pdf-position', position, moved: 1 },
  ]) {
    assert.equal(readFrameMessage(bad), null, JSON.stringify(bad));
  }
  for (const bad of [
    { type: 'open-pdf', start: { page: 1.5, offset_y: 0 } },
    { type: 'open-pdf' },
    { type: 'go-page', page: 0 },
    { type: 'go-page', page: '3' },
    { type: 'zoom', action: 'huge' },
  ]) {
    assert.equal(readAppMessage(bad), null, JSON.stringify(bad));
  }
});

test('a PDF save sends a PDF locator with no quote, and an unacknowledged one is read back for the same version', () => {
  const pending = { operation_id: 'op-pdf-0001', expected_revision: 2, offset: pdfOrdinal(2, 0.25), pdf: { page: 2, offset_y: 0.25 } };
  assert.deepEqual(locatorOf({ ...pending, quote: 'ignored' }, HASH), { format: 'pdf', schema_version: 1, content_version: HASH, position: { page: 2, offset_y: 0.25 } });
  const store = new Map<string, string>([[pendingKey('book-1'), JSON.stringify({ ...pending, content_version: HASH })]]);
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: () => undefined, removeItem: () => undefined };
  assert.deepEqual(readPending(storage, 'book-1', HASH), pending);
  store.set(pendingKey('book-1'), JSON.stringify({ ...pending, pdf: { page: 0, offset_y: 0.25 }, content_version: HASH }));
  assert.equal(readPending(storage, 'book-1', HASH), null, 'a damaged place is not trusted');
  assert.ok(pdfOrdinal(2, 0) > pdfOrdinal(1, 1), 'places order by page, then down the page');
});

test('the save machine carries the PDF place of the latest position into the save it sends', () => {
  const deps = { newOperationId: () => 'op-pdf-0002' };
  const begun = start(initialState({ revision: 0, savedOffset: null, pending: null }), 0, deps);
  const moved = step(begun.state, { type: 'position', position: { offset: pdfOrdinal(3, 0.5), pdf: { page: 3, offset_y: 0.5 } }, at: 10 }, deps);
  const send = moved.effects.find((effect) => effect.type === 'send');
  assert.ok(send && send.type === 'send');
  assert.deepEqual(send.save.pdf, { page: 3, offset_y: 0.5 });
});

test('a shown search result puts its page in the position, keeps the rest, and leaves other results and an unknown position alone', () => {
  const position = { page: 2, offset_y: 0.4, page_count: 9, zoom: 150 };
  assert.deepEqual(shownPosition(position, { place: { page: 3, offset_y: 0.125 } }), { page: 3, offset_y: 0.125, page_count: 9, zoom: 150 });
  assert.equal(shownPosition(position, { place: { page: 30, offset_y: 2 } })?.page, 9, 'within the document');
  assert.equal(shownPosition(position, { place: { href: 'ch3.xhtml', progression: 0.5 } }), position, 'an EPUB place is not a page');
  assert.equal(shownPosition(position, undefined), position);
  assert.equal(shownPosition(null, { place: { page: 3, offset_y: 0 } }), null);
});

test('in the PDF reader each toolbar panel button closes the other panels, so that two never open together (DES-0003, Behaviour 1; F9)', () => {
  // The component needs a browser to render; this reads its source, and a browser trial of the same steps stands behind it.
  const source = readFileSync(new URL('../src/features/reader/pdf-reader.tsx', import.meta.url), 'utf8');
  const setters = ['setContentsOpen', 'setBookmarksOpen', 'setNotesOpen', 'setSearchOpen'];
  for (const [label, own] of [['Contents', 'setContentsOpen'], ['Bookmarks', 'setBookmarksOpen'], ['Notes', 'setNotesOpen']] as const) {
    const start = source.indexOf(`label="${label}"`);
    assert.ok(start >= 0, `the ${label} button is there`);
    const click = source.slice(start, source.indexOf('</div>', start));
    for (const other of setters.filter((name) => name !== own)) assert.ok(click.includes(`${other}(false)`), `${label} closes the panel of ${other}`);
  }
});

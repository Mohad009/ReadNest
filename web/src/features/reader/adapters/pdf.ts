// The PDF adapter (DES-0002, Behaviour 5, 7 and 8; Reader adapters): PDF.js 6.4.299 inside the content frame. The pages stack
// in one scrolling view and are rendered lazily, at most 8 at once (pdf-model.ts), each with a text layer when it has text.
//
// - Loading: the original is read once through the frame's grant (`book.pdf`); a 404 means the grant no longer serves. PDF.js
//   parses it in its own worker, a build asset on the content origin. It fetches nothing itself: a font the PDF does not embed
//   is drawn with a font of this PC where one matches (PDF.js's default in a browser, which also serves Arabic and other
//   scripts), and otherwise with PDF.js's standard fonts, which come from this build (`/_next/static/`) through the
//   BinaryDataFactory below. WebAssembly is off (the content origin's CSP allows no wasm compilation): the JBIG2, CCITT and
//   JPEG 2000 images of scanned pages are decoded by PDF.js's plain-JavaScript decoders, which the build serves
//   (pdf-decoders.ts).
// - Position: the page under the top of the view and how far down it (PdfPlace). It is `moved` only after the reader scrolled,
//   pressed a key, entered a page or chose an outline entry; a zoom, a fit, a resize or the restore on opening report
//   `moved: false`, which the app does not save.
// - A place the view cannot scroll to (the last page of a short document) is still the place reported after going there, until
//   the reader scrolls.
import type { PdfFramePosition, PdfPlace, PdfZoomAction, ReaderCapability, ReaderContentsEntry, SearchDone, SearchProgress } from '../../../lib/contracts.ts';
import { indexText, rangeOver } from '../../annotations/dom-text.ts';
import { clearSearchMark, paintSearchMark } from '../../annotations/highlight-paint.ts';
import { decoderFolder, decoderModuleSource, decoderUrls, documentOptions } from './pdf-decoders.ts';
import { destinationOffset, fitZoom, flattenOutline, pagesToRender, placeAt, scrollTopFor, visiblePages, zoomFor, type PageBox, type ResolvedOutline, type ZoomMode } from './pdf-model.ts';
import { createPdfSearch } from './pdf-search.ts';
import { pageTextOf, type PageText, type PdfTextItem } from './pdf-text.ts';
import { AdapterFailure } from './types.ts';

type Pdfjs = typeof import('pdfjs-dist');
type PdfDocument = Awaited<ReturnType<Pdfjs['getDocument']>['promise']>;
type PdfPage = Awaited<ReturnType<PdfDocument['getPage']>>;
type RenderTask = ReturnType<PdfPage['render']>;
type OutlineItem = Awaited<ReturnType<PdfDocument['getOutline']>>[number];

/** CSS pixels per PDF unit at 100 % (PDF.js's PixelsPerInch.PDF_TO_CSS_UNITS). */
const CSS_UNITS = 96 / 72;

/** The largest canvas a page gets, in device pixels; a larger page is drawn at a lower resolution. */
const MAX_CANVAS_PIXELS = 16_777_216;

/** Keys that scroll the PDF (DES-0002, Behaviour 8), and how far: a line, or most of the view. */
const SCROLL_KEYS: Record<string, (height: number) => number> = {
  ArrowDown: () => 48,
  ArrowUp: () => -48,
  PageDown: (h) => h * 0.9,
  PageUp: (h) => -h * 0.9,
  ' ': (h) => h * 0.9,
};

/**
 * PDF.js's standard fonts (the 14 base fonts a PDF may use without embedding them), copied into the build as assets so the
 * frame loads them from its own origin (THIRD-PARTY-NOTICES.md). `new URL(..., import.meta.url)` makes the bundler copy each.
 */
function standardFontUrl(filename: string): URL | null {
  switch (filename) {
    case 'FoxitDingbats.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitDingbats.pfb', import.meta.url);
    case 'FoxitFixed.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitFixed.pfb', import.meta.url);
    case 'FoxitFixedBold.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitFixedBold.pfb', import.meta.url);
    case 'FoxitFixedBoldItalic.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitFixedBoldItalic.pfb', import.meta.url);
    case 'FoxitFixedItalic.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitFixedItalic.pfb', import.meta.url);
    case 'FoxitSerif.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitSerif.pfb', import.meta.url);
    case 'FoxitSerifBold.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitSerifBold.pfb', import.meta.url);
    case 'FoxitSerifBoldItalic.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitSerifBoldItalic.pfb', import.meta.url);
    case 'FoxitSerifItalic.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitSerifItalic.pfb', import.meta.url);
    case 'FoxitSymbol.pfb':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/FoxitSymbol.pfb', import.meta.url);
    case 'LiberationSans-Bold.ttf':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf', import.meta.url);
    case 'LiberationSans-BoldItalic.ttf':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-BoldItalic.ttf', import.meta.url);
    case 'LiberationSans-Italic.ttf':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Italic.ttf', import.meta.url);
    case 'LiberationSans-Regular.ttf':
      return new URL('../../../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf', import.meta.url);
    default:
      return null;
  }
}

/** What PDF.js asks the page for when its worker does not fetch (`useWorkerFetch: false`): only the bundled standard fonts. */
class BundledDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = kind === 'standardFontDataUrl' ? standardFontUrl(filename) : null;
    if (url === null) throw new Error(`Readnest does not bundle ${kind} data.`);
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) throw new Error('A standard font could not be loaded.');
    return new Uint8Array(await response.arrayBuffer());
  }
}

export type PdfAdapterEvents = {
  position(position: PdfFramePosition, moved: boolean): void;
  searchProgress(progress: SearchProgress): void;
  searchDone(done: SearchDone): void;
};

/**
 * The PDF form of the reader adapter contract (types.ts): open, contents, navigate, current locator, dispose and capabilities;
 * zoom takes the place of the appearance preferences, which a PDF does not have (READ-05).
 */
export interface PdfReaderAdapter {
  readonly capabilities: readonly ReaderCapability[];
  /** Loads the PDF and shows it at `start` (the first page when null). Rejects with an AdapterFailure. */
  open(start: PdfPlace | null): Promise<{ contents: ReaderContentsEntry[] }>;
  contents(): ReaderContentsEntry[];
  navigate(target: { kind: 'contents'; id: string } | { kind: 'page'; page: number } | { kind: 'place'; page: number; offset_y: number }): Promise<void>;
  zoom(action: PdfZoomAction): Promise<void>;
  currentLocator(): PdfFramePosition | null;
  /** In-book search (DES-0003, Behaviour 6): searches the pages' text, reports through the events, marks a result in the text layer. */
  search(id: number, query: string): void;
  cancelSearch(id: number): void;
  markSearch(id: number, index: number): Promise<void>;
  dispose(): Promise<void>;
}

type Slot = {
  number: number;
  div: HTMLDivElement;
  /** The page's size at 100 %, in CSS pixels: page 1's until the page itself is loaded. */
  width: number;
  height: number;
  sized: boolean;
  proxy: PdfPage | null;
  canvas: HTMLCanvasElement | null;
  text: HTMLDivElement | null;
  /** True once the text layer holds the page's text (it is drawn after the canvas). */
  textReady: boolean;
  /** The zoom the canvas was drawn at, or null when nothing is drawn. */
  drawnAt: number | null;
  task: RenderTask | null;
};

export function createPdfAdapter({ container, baseUrl, events }: { container: HTMLElement; baseUrl: string; events: PdfAdapterEvents }): PdfReaderAdapter {
  const doc = container.ownerDocument;
  const win = doc.defaultView as Window;
  const scroller = doc.createElement('div');
  scroller.className = 'pdf-scroller';
  const pagesEl = doc.createElement('div');
  pagesEl.className = 'pdf-pages';
  scroller.append(pagesEl);

  let pdfjs: Pdfjs | null = null;
  let pdf: PdfDocument | null = null;
  let loading: ReturnType<Pdfjs['getDocument']> | null = null;
  let workerPort: Worker | null = null;
  /** The blob module that hands PDF.js its image decoders (pdf-decoders.ts), revoked on dispose. */
  let decoders: string | null = null;
  let slots: Slot[] = [];
  let boxes: PageBox[] = [];
  let contents: ReaderContentsEntry[] = [];
  let places = new Map<string, PdfPlace>();
  let zoom = 100;
  let mode: ZoomMode = 'auto';
  let padding = 16;
  /** The place last gone to on purpose, reported until the reader scrolls (a place the view cannot reach stays the place). */
  let pinned: PdfPlace | null = null;
  /** The scroll position this adapter last set; a scroll event that lands there is not the reader's move. */
  let expectedTop: number | null = null;
  let lastReport = '';
  let renderQueued = 0;
  let pass = 0;
  let disposed = false;
  let resizeObserver: ResizeObserver | null = null;
  const rendered = new Set<Slot>();
  /** The pages the latest pass keeps; a drawing for any other page stops before it starts. */
  let wanted = new Set<Slot>();
  /** The search result marked: its page and its offsets in that page's text layer (search.ts). A page drawn again gets the mark again. */
  let mark: { page: number; start: number; end: number } | null = null;
  let markGeneration = 0;

  /** The space between pages and around them: less at narrow widths, where every pixel of the page counts. */
  const paddingFor = (width: number): number => (width < 640 ? 8 : 16);

  const room = (): { width: number; height: number } => ({
    width: Math.max(1, scroller.clientWidth - 2 * padding),
    height: Math.max(1, scroller.clientHeight - 2 * padding),
  });

  /** Lays the pages out at the current zoom and recomputes their boxes. */
  function layout(): void {
    const factor = zoom / 100;
    let top = padding;
    boxes = slots.map((slot) => {
      const width = slot.width * factor;
      const height = slot.height * factor;
      slot.div.style.width = `${width}px`;
      slot.div.style.height = `${height}px`;
      slot.div.style.setProperty('--total-scale-factor', String(factor * CSS_UNITS));
      const box = { top, height };
      top += height + padding;
      return box;
    });
    pagesEl.style.padding = `${padding}px`;
    pagesEl.style.gap = `${padding}px`;
  }

  function measuredPlace(): PdfPlace {
    const max = scroller.scrollHeight - scroller.clientHeight;
    return placeAt(boxes, scroller.scrollTop + padding, max > 0 && scroller.scrollTop >= max - 1);
  }

  const currentPlace = (): PdfPlace => pinned ?? measuredPlace();

  function locator(): PdfFramePosition {
    const place = currentPlace();
    return { page: place.page, offset_y: Math.round(place.offset_y * 10_000) / 10_000, page_count: slots.length, zoom: Math.round(zoom * 100) / 100 };
  }

  function report(moved: boolean): void {
    if (disposed || slots.length === 0) return;
    const position = locator();
    const key = JSON.stringify([position, moved]);
    if (key === lastReport) return;
    lastReport = key;
    events.position(position, moved);
  }

  /** Scrolls so `place` is at the top of the view, and holds it as the place until the reader scrolls. */
  function goTo(place: PdfPlace): void {
    scroller.scrollTop = scrollTopFor(boxes, place, padding);
    expectedTop = scroller.scrollTop;
    pinned = place;
  }

  /** Changes the layout (a zoom, a fit, a resize, a page's real size) and keeps the same place at the top of the view. */
  function relayout(change: () => void): void {
    const anchor = currentPlace();
    change();
    layout();
    goTo(anchor);
    scheduleRender();
  }

  function applyFit(): void {
    if (mode === 'step' || slots.length === 0) return;
    const first = slots[0];
    zoom = fitZoom(mode, { width: first.width, height: first.height }, room());
  }

  function clear(slot: Slot): void {
    slot.task?.cancel();
    slot.task = null;
    slot.canvas?.remove();
    slot.canvas = null;
    slot.text?.remove();
    slot.text = null;
    slot.textReady = false;
    slot.drawnAt = null;
    if (mark !== null && mark.page === slot.number) clearSearchMark(doc);
    slot.proxy?.cleanup();
    rendered.delete(slot);
  }

  async function draw(slot: Slot): Promise<void> {
    if (pdf === null || pdfjs === null) return;
    const at = zoom;
    if (slot.proxy === null) slot.proxy = await pdf.getPage(slot.number);
    const page = slot.proxy;
    if (!slot.sized) {
      const natural = page.getViewport({ scale: CSS_UNITS });
      slot.sized = true;
      if (Math.abs(natural.width - slot.width) > 0.5 || Math.abs(natural.height - slot.height) > 0.5) {
        relayout(() => {
          slot.width = natural.width;
          slot.height = natural.height;
          if (slot.number === 1) applyFit();
        });
        return;
      }
    }
    if (disposed || at !== zoom || !wanted.has(slot)) return;
    const viewport = page.getViewport({ scale: (at / 100) * CSS_UNITS });
    const ratio = Math.min(win.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height)));
    const canvas = doc.createElement('canvas');
    canvas.className = 'pdf-canvas';
    canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
    slot.task?.cancel();
    const task = page.render({ canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
    slot.task = task;
    try {
      await task.promise;
    } catch {
      // Cancelled by a newer drawing or a clear, or a page PDF.js cannot draw: the page stays as it was.
      return;
    }
    if (slot.task !== task || disposed) return;
    slot.task = null;
    if (!wanted.has(slot)) {
      // A newer pass no longer keeps this page (the reader scrolled on while it was drawn): the drawing is dropped, so no more
      // than the kept pages hold a canvas.
      clear(slot);
      return;
    }
    slot.canvas?.remove();
    slot.div.prepend(canvas);
    slot.canvas = canvas;
    slot.drawnAt = at;
    rendered.add(slot);

    slot.text?.remove();
    slot.textReady = false;
    const text = doc.createElement('div');
    text.className = 'textLayer';
    slot.div.append(text);
    slot.text = text;
    try {
      await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport }).render();
    } catch {
      // A page whose text cannot be read keeps its picture; it is simply not selectable.
    }
    if (slot.text === text) {
      slot.textReady = true;
      if (mark !== null && mark.page === slot.number) paintMark(slot);
    }
  }

  /** Draws the pages on screen and their neighbours (at most 8 kept), the visible ones first, and drops the rest. */
  async function renderPass(): Promise<void> {
    const mine = ++pass;
    const top = scroller.scrollTop;
    const order = pagesToRender(visiblePages(boxes, top, top + scroller.clientHeight), slots.length).map((n) => slots[n - 1]);
    wanted = new Set(order);
    for (const slot of [...rendered]) if (!wanted.has(slot)) clear(slot);
    for (const slot of order) {
      if (mine !== pass || disposed) return;
      if (slot.drawnAt === zoom && slot.sized) continue;
      await draw(slot).catch(() => undefined);
    }
  }

  function scheduleRender(): void {
    if (renderQueued !== 0 || disposed) return;
    renderQueued = win.requestAnimationFrame(() => {
      renderQueued = 0;
      void renderPass();
    });
  }

  const onScroll = (): void => {
    if (expectedTop !== null && Math.abs(scroller.scrollTop - expectedTop) < 1) {
      scheduleRender();
      return;
    }
    expectedTop = null;
    pinned = null;
    report(true);
    scheduleRender();
  };

  /** Arrow keys, Page Up/Down and Space scroll the pages wherever focus is in the frame (a click leaves it on the body). */
  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const delta = SCROLL_KEYS[event.key];
    if (delta === undefined || event.target === scroller) return;
    event.preventDefault();
    scroller.scrollBy({ top: (event.shiftKey && event.key === ' ' ? -1 : 1) * delta(scroller.clientHeight) });
  };

  async function resolveOutline(document: PdfDocument): Promise<ResolvedOutline[]> {
    const items = (await document.getOutline()) ?? [];
    /** Each target page's own box (its height and where its bottom is), asked for once per page. */
    const views = new Map<number, Promise<number[]>>();
    const viewOf = (index: number): Promise<number[]> => {
      let view = views.get(index);
      if (view === undefined) {
        view = document.getPage(index + 1).then((page) => page.view);
        views.set(index, view);
      }
      return view;
    };
    let budget = 5000;
    const resolve = async (item: OutlineItem): Promise<ResolvedOutline> => {
      budget -= 1;
      let page: number | null = null;
      let offsetY = 0;
      try {
        const destination = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest;
        if (Array.isArray(destination) && destination.length > 0) {
          const target = destination[0] as unknown;
          const index =
            typeof target === 'object' && target !== null
              ? await document.getPageIndex(target as { num: number; gen: number })
              : typeof target === 'number' && Number.isInteger(target)
                ? target
                : -1;
          if (index >= 0 && index < slots.length) {
            page = index + 1;
            offsetY = destinationOffset(destination, await viewOf(index));
          }
        }
      } catch {
        // A destination PDF.js cannot resolve leaves the entry with no page; it is not listed.
      }
      const children = budget > 0 ? await Promise.all(item.items.slice(0, Math.max(0, budget)).map(resolve)) : [];
      return { title: typeof item.title === 'string' ? item.title : '', page, offsetY, items: children };
    };
    return Promise.all(items.slice(0, budget).map(resolve));
  }

  /** Marks the marked result on its page's text layer; the range it marks, or null when the layer is not there or holds no such text. */
  function paintMark(slot: Slot): Range | null {
    if (mark === null || mark.page !== slot.number || slot.text === null || !slot.textReady) return null;
    const range = rangeOver(doc, indexText(slot.text), mark.start, mark.end);
    if (range !== null) paintSearchMark(doc, range);
    return range;
  }

  function clearMark(): void {
    markGeneration += 1;
    mark = null;
    clearSearchMark(doc);
  }

  /** The text of a page as search reads it, or null when PDF.js cannot give it. */
  async function pageTextOfPage(number: number): Promise<PageText | null> {
    if (pdf === null || number < 1 || number > slots.length) return null;
    try {
      const proxy = await pdf.getPage(number);
      const content = await proxy.getTextContent();
      return pageTextOf(content.items as unknown as PdfTextItem[], proxy.view);
    } catch {
      return null;
    }
  }

  /**
   * Goes to a search result and marks it: to its page, not as the reader's own move (the place is reported as not moved, so nothing is
   * saved, I20), then, once the page's text layer is drawn, the match is scrolled to the middle of the view and marked.
   */
  async function showMatch(place: PdfPlace, start: number, end: number): Promise<void> {
    clearMark();
    const mine = markGeneration;
    mark = { page: place.page, start, end };
    goTo({ page: place.page, offset_y: Math.max(0, place.offset_y - 0.02) });
    report(false);
    scheduleRender();
    const slot = slots[place.page - 1];
    for (let waited = 0; slot !== undefined && waited < 8000 && mine === markGeneration && !disposed; waited += 100) {
      const range = paintMark(slot);
      if (range !== null) {
        const rect = range.getBoundingClientRect();
        const delta = rect.top + rect.height / 2 - (scroller.getBoundingClientRect().top + scroller.clientHeight / 2);
        if (Math.abs(delta) >= 2) {
          scroller.scrollTop += delta;
          expectedTop = scroller.scrollTop;
        }
        pinned = place;
        report(false);
        scheduleRender();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const search = createPdfSearch({
    pageCount: () => slots.length,
    pageText: pageTextOfPage,
    show: showMatch,
    clearMark,
    events: { progress: events.searchProgress, done: events.searchDone },
  });

  return {
    capabilities: ['zoom', 'page_entry', 'outline'],

    async open(start) {
      const response = await fetch(`${baseUrl}book.pdf`, { credentials: 'omit', cache: 'no-store' }).catch(() => null);
      if (response === null) throw new AdapterFailure('failed');
      if (response.status === 404) throw new AdapterFailure('unavailable');
      if (!response.ok) throw new AdapterFailure('failed');
      let data: Uint8Array;
      try {
        data = new Uint8Array(await response.arrayBuffer());
        pdfjs = await import('pdfjs-dist');
        workerPort = new Worker(new URL('../../../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' });
        const worker = new pdfjs.PDFWorker({ port: workerPort as unknown as null });
        decoders = URL.createObjectURL(new Blob([decoderModuleSource(decoderUrls(), win.location.href)], { type: 'text/javascript' }));
        loading = pdfjs.getDocument({
          data,
          worker,
          BinaryDataFactory: BundledDataFactory,
          ...documentOptions(decoderFolder(decoders)),
          verbosity: pdfjs.VerbosityLevel.ERRORS,
        } as Parameters<Pdfjs['getDocument']>[0]);
        pdf = await loading.promise;
        if (disposed) throw new AdapterFailure('failed');
        const first = (await pdf.getPage(1)).getViewport({ scale: CSS_UNITS });
        container.append(scroller);
        padding = paddingFor(scroller.clientWidth);
        slots = Array.from({ length: pdf.numPages }, (_, i) => {
          const div = doc.createElement('div');
          div.className = 'pdf-page';
          div.dataset.page = String(i + 1);
          pagesEl.append(div);
          return { number: i + 1, div, width: first.width, height: first.height, sized: false, proxy: null, canvas: null, text: null, textReady: false, drawnAt: null, task: null };
        });
        applyFit();
        layout();
        ({ contents, places } = flattenOutline(await resolveOutline(pdf).catch(() => [])));
      } catch (error) {
        throw error instanceof AdapterFailure ? error : new AdapterFailure('failed');
      }

      goTo(start !== null && start.page >= 1 && start.page <= slots.length ? start : { page: 1, offset_y: 0 });
      scroller.addEventListener('scroll', onScroll, { passive: true });
      win.addEventListener('keydown', onKey);
      resizeObserver = new ResizeObserver(() => {
        const next = paddingFor(scroller.clientWidth);
        relayout(() => {
          padding = next;
          applyFit();
        });
        report(false);
      });
      resizeObserver.observe(scroller);
      report(false);
      scheduleRender();
      return { contents };
    },

    contents: () => contents,

    async navigate(target) {
      const place =
        target.kind === 'page'
          ? { page: Math.min(Math.max(1, target.page), slots.length), offset_y: 0 }
          : target.kind === 'place'
            ? { page: Math.min(Math.max(1, target.page), slots.length), offset_y: Math.min(1, Math.max(0, target.offset_y)) }
            : places.get(target.id);
      if (place === undefined || slots.length === 0) return;
      goTo(place);
      report(true);
      scheduleRender();
    },

    async zoom(action) {
      if (slots.length === 0) return;
      const next = zoomFor(action, zoom);
      relayout(() => {
        mode = next.mode;
        if (next.zoom !== null) zoom = next.zoom;
        else applyFit();
      });
      report(false);
    },

    currentLocator: () => (slots.length === 0 ? null : locator()),

    search: (id, query) => search.start(id, query),
    cancelSearch: (id) => search.cancel(id),
    markSearch: (id, index) => search.mark(id, index),

    async dispose() {
      disposed = true;
      search.dispose();
      resizeObserver?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      win.removeEventListener('keydown', onKey);
      if (renderQueued !== 0) win.cancelAnimationFrame(renderQueued);
      for (const slot of slots) clear(slot);
      await loading?.destroy().catch(() => undefined);
      workerPort?.terminate();
      if (decoders !== null) URL.revokeObjectURL(decoders);
      scroller.remove();
    },
  };
}

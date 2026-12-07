// Pure parts of the PDF adapter (pdf.ts), kept apart so web/test/ runs them: the zoom steps and fits, which page a scroll
// position is on, which pages stay rendered, and the outline as the Contents panel lists it. No DOM or PDF.js imports.
import { PDF_ZOOM_RANGE, type PdfPlace, type PdfZoomAction, type ReaderContentsEntry } from '../../../lib/contracts.ts';

/** The zoom steps Zoom In and Zoom Out move through, in percent (DES-0002, Behaviour 5: 50-400 %). */
export const ZOOM_STEPS = [50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400] as const;

/** The smallest zoom a fit may choose, for a frame far narrower than the page. */
export const FIT_MIN = 10;

/** The widest the page opens at by default (`auto`): a fit to the width, but no larger than this. */
export const AUTO_MAX = 125;

/** The most pages kept rendered at once (DES-0002, Behaviour 5). */
export const MAX_RENDERED = 8;

/** How the zoom was chosen: a fit follows the frame's size; a step stays. */
export type ZoomMode = 'auto' | 'fit-width' | 'fit-page' | 'step';

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The next step above `zoom` (Zoom In), at most 400. */
export function zoomIn(zoom: number): number {
  return ZOOM_STEPS.find((step) => step > zoom + 0.5) ?? PDF_ZOOM_RANGE.max;
}

/** The next step below `zoom` (Zoom Out), at least 50; a fit already below 50 stays where it is. */
export function zoomOut(zoom: number): number {
  const below = [...ZOOM_STEPS].reverse().find((step) => step < zoom - 0.5);
  return below ?? Math.min(zoom, PDF_ZOOM_RANGE.min);
}

/**
 * The zoom in percent for a fit: `page` is the page's size at 100 %, `room` the space the frame leaves for one page. Fit
 * width matches the width; fit page shows the whole page; auto fits the width up to 125 %.
 */
export function fitZoom(mode: Exclude<ZoomMode, 'step'>, page: { width: number; height: number }, room: { width: number; height: number }): number {
  if (page.width <= 0 || page.height <= 0) return 100;
  const width = (room.width / page.width) * 100;
  const height = (room.height / page.height) * 100;
  const zoom = mode === 'fit-page' ? Math.min(width, height) : mode === 'auto' ? Math.min(width, AUTO_MAX) : width;
  return clamp(Math.floor(zoom * 100) / 100, FIT_MIN, PDF_ZOOM_RANGE.max);
}

/** The zoom an action leads to, and the mode it leaves the reader in. */
export function zoomFor(action: PdfZoomAction, zoom: number): { mode: ZoomMode; zoom: number | null } {
  switch (action) {
    case 'in':
      return { mode: 'step', zoom: zoomIn(zoom) };
    case 'out':
      return { mode: 'step', zoom: zoomOut(zoom) };
    case 'fit-width':
      return { mode: 'fit-width', zoom: null };
    case 'fit-page':
      return { mode: 'fit-page', zoom: null };
  }
}

/** A page's box in the scrolling view: its top and height in CSS pixels. */
export type PageBox = { top: number; height: number };

/**
 * Which page the reading line `line` (the top of the view, below the padding) is on, and how far down it: the last page whose
 * top is at or above the line. In the gap after a page the place is that page's end. At the very end of the view (`atEnd`),
 * where a short last page can never reach the line, the last page is the place, from its top.
 */
export function placeAt(boxes: readonly PageBox[], line: number, atEnd: boolean): PdfPlace {
  if (boxes.length === 0) return { page: 1, offset_y: 0 };
  const last = boxes.length - 1;
  if (atEnd && boxes[last].top > line) return { page: last + 1, offset_y: 0 };
  let low = 0;
  let high = last;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (boxes[middle].top <= line) low = middle;
    else high = middle - 1;
  }
  const box = boxes[low];
  const offset = box.height > 0 ? (line - box.top) / box.height : 0;
  return { page: low + 1, offset_y: clamp(offset, 0, 1) };
}

/** The scroll position that puts `place` on the reading line, `padding` below the top of the view. */
export function scrollTopFor(boxes: readonly PageBox[], place: PdfPlace, padding: number): number {
  const box = boxes[clamp(place.page, 1, Math.max(1, boxes.length)) - 1];
  if (box === undefined) return 0;
  return Math.max(0, box.top + clamp(place.offset_y, 0, 1) * box.height - padding);
}

/** The pages (1-based) that cross the view from `top` to `bottom`. */
export function visiblePages(boxes: readonly PageBox[], top: number, bottom: number): number[] {
  const pages: number[] = [];
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    if (box.top >= bottom) break;
    if (box.top + box.height > top) pages.push(i + 1);
  }
  return pages;
}

/**
 * The pages to keep rendered: those on screen, then their neighbours, nearest first, at most `max`. Any other rendered page is
 * dropped, farthest first.
 */
export function pagesToRender(visible: readonly number[], pageCount: number, max = MAX_RENDERED): number[] {
  if (visible.length === 0 || pageCount <= 0) return [];
  const wanted = visible.slice(0, max);
  const first = visible[0];
  const last = visible[visible.length - 1];
  for (let step = 1; wanted.length < max && (first - step >= 1 || last + step <= pageCount); step++) {
    if (last + step <= pageCount) wanted.push(last + step);
    if (wanted.length < max && first - step >= 1) wanted.push(first - step);
  }
  return wanted;
}

/** An outline item once its destination is resolved to a page (null when it points nowhere in the document). */
export type ResolvedOutline = { title: string; page: number | null; offsetY: number; items: ResolvedOutline[] };

/** The most entries, levels and title length the Contents panel takes (frame-protocol.ts refuses more). */
const OUTLINE_MAX = 5000;
const DEPTH_MAX = 16;
const TITLE_MAX = 500;

/**
 * The outline flattened in reading order for the Contents panel, each entry keyed `o<n>`, with the place each one goes to.
 * Entries with no title or no page in the document are left out; their children stay, one level up.
 */
export function flattenOutline(items: readonly ResolvedOutline[]): { contents: ReaderContentsEntry[]; places: Map<string, PdfPlace> } {
  const contents: ReaderContentsEntry[] = [];
  const places = new Map<string, PdfPlace>();
  const walk = (list: readonly ResolvedOutline[], depth: number): void => {
    for (const item of list) {
      if (contents.length >= OUTLINE_MAX) return;
      const title = item.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
      const shown = title !== '' && item.page !== null;
      if (shown) {
        const id = `o${contents.length}`;
        contents.push({ id, title, depth: Math.min(depth, DEPTH_MAX) });
        places.set(id, { page: item.page as number, offset_y: clamp(item.offsetY, 0, 1) });
      }
      walk(item.items, shown ? depth + 1 : depth);
    }
  };
  walk(items, 0);
  return { contents, places };
}

/**
 * How far down its page an explicit destination points: an `/XYZ` or `/FitH`/`/FitBH` destination names the top of the view
 * in the page's PDF units, measured up from the bottom of its own box; anything else is the top of the page. `view` is that
 * page's box as PDF.js gives it (`[x0, y0, x1, y1]`), whose bottom need not be at 0 and whose height is the page's own.
 */
export function destinationOffset(destination: readonly unknown[], view: readonly number[]): number {
  const kind = (destination[1] as { name?: unknown } | null | undefined)?.name;
  const top = kind === 'XYZ' ? destination[3] : kind === 'FitH' || kind === 'FitBH' ? destination[2] : null;
  const [bottom, pageTop] = [view[1], view[3]];
  if (typeof top !== 'number' || !Number.isFinite(top) || !Number.isFinite(bottom) || !Number.isFinite(pageTop) || pageTop <= bottom) return 0;
  return clamp((pageTop - top) / (pageTop - bottom), 0, 1);
}

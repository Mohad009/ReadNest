// The app <-> frame message protocol (DES-0002, rule 7): origins, and a strict reading of each message. Both sides use it: the
// app (epub-reader.tsx and pdf-reader.tsx, through frame-proxy.ts) and the frame (frame/frame-app.tsx). A message that is not exactly one of the
// types in contracts.ts, with fields of the right kind and size, reads as null and is ignored. No DOM or Node imports.
import {
  ANNOTATION_COLORS,
  ANNOTATION_RANGE_MAX,
  APP_TO_FRAME_TYPES,
  FRAME_HIGHLIGHTS_MAX,
  QUOTE_CONTEXT_MAX,
  FONT_FAMILY_PREFERENCES,
  FOOTNOTE_MAX,
  FONT_SIZE_RANGE,
  FRAME_TO_APP_TYPES,
  LINE_HEIGHT_RANGE,
  PAGE_WIDTH_PREFERENCES,
  PDF_PAGES_MAX,
  PDF_ZOOM_ACTIONS,
  SEARCH_CONTEXT_MAX,
  SEARCH_LABEL_MAX,
  SEARCH_MATCH_MAX,
  SEARCH_QUERY_MAX,
  SEARCH_RESULTS_MAX,
  type AppToFrameMessage,
  type DirectionSetting,
  type FrameAppearance,
  type FrameHighlight,
  type FrameHighlightRange,
  type FrameSearchResult,
  type FramePosition,
  type FrameSelection,
  type FrameStart,
  type FrameToAppMessage,
  type PdfFramePosition,
  type PdfPlace,
  type ReaderContentsEntry,
  type SearchDone,
  type SearchProgress,
} from '../../lib/contracts.ts';

/** The app origin and the content origin of a runtime on `port` (DES-0002, rules 1 and 2). */
export const appOrigin = (port: string): string => `http://127.0.0.1:${port}`;
export const contentOrigin = (port: string): string => `http://localhost:${port}`;

/** The longest href, title, quote and URL a message may carry; longer ones make the message invalid. */
const HREF_MAX = 1024;
const TITLE_MAX = 500;
const QUOTE_MAX = 200;
const URL_MAX = 2048;
const CONTENTS_MAX = 5000;

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const isUnit = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const isIndex = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isColour = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
const isDirection = (value: unknown): value is DirectionSetting => value === 'book' || value === 'ltr' || value === 'rtl';
const isPage = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= PDF_PAGES_MAX;
const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && (list as readonly string[]).includes(value);

export function readStart(value: unknown): FrameStart | null {
  if (!isRecord(value) || !isText(value.href, HREF_MAX) || !isUnit(value.progression)) return null;
  return { href: value.href, progression: value.progression };
}

export function readAppearance(value: unknown): FrameAppearance | null {
  if (!isRecord(value) || !isRecord(value.colours)) return null;
  const { font_size, font_family, line_height, page_width, colours } = value;
  if (typeof font_size !== 'number' || !Number.isInteger(font_size) || font_size < FONT_SIZE_RANGE.min || font_size > FONT_SIZE_RANGE.max) return null;
  if (typeof line_height !== 'number' || !Number.isFinite(line_height) || line_height < LINE_HEIGHT_RANGE.min || line_height > LINE_HEIGHT_RANGE.max) return null;
  if (!oneOf(FONT_FAMILY_PREFERENCES, font_family) || !oneOf(PAGE_WIDTH_PREFERENCES, page_width)) return null;
  if (!isColour(colours.canvas) || !isColour(colours.text) || !isColour(colours.link)) return null;
  return { font_size, font_family, line_height, page_width, colours: { canvas: colours.canvas, text: colours.text, link: colours.link } };
}

export function readPosition(value: unknown): FramePosition | null {
  if (!isRecord(value)) return null;
  const { href, progression, total_progression, chapter_index, chapter_count, quote, chapter_title } = value;
  if (!isText(href, HREF_MAX) || !isUnit(progression) || !isUnit(total_progression)) return null;
  if (!isIndex(chapter_index) || !isIndex(chapter_count) || chapter_index >= chapter_count) return null;
  if (quote !== undefined && (typeof quote !== 'string' || quote.length > QUOTE_MAX)) return null;
  if (chapter_title !== undefined && (typeof chapter_title !== 'string' || chapter_title.length > TITLE_MAX)) return null;
  const position: FramePosition = { href, progression, total_progression, chapter_index, chapter_count };
  if (typeof quote === 'string' && quote !== '') position.quote = quote;
  if (typeof chapter_title === 'string' && chapter_title !== '') position.chapter_title = chapter_title;
  return position;
}

/** A PDF place: a page in range and a fraction down it. */
export function readPdfPlace(value: unknown): PdfPlace | null {
  if (!isRecord(value) || !isPage(value.page) || !isUnit(value.offset_y)) return null;
  return { page: value.page, offset_y: value.offset_y };
}

export function readPdfPosition(value: unknown): PdfFramePosition | null {
  const place = readPdfPlace(value);
  if (place === null || !isRecord(value)) return null;
  const { page_count, zoom } = value;
  if (!isPage(page_count) || place.page > page_count) return null;
  if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0 || zoom > 1000) return null;
  return { ...place, page_count, zoom };
}

/** An annotation id the app sent: the characters of a derived id, never markup. */
const isId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const isOffset = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * A highlight's place as a message carries it: the resource's href, how far into it the passage starts, the offsets of the passage in
 * the resource's text (1 to 4,000 characters) and its quote (DES-0003, Data: ranges). Nothing else is kept.
 */
export function readHighlightRange(value: unknown): FrameHighlightRange | null {
  if (!isRecord(value) || !isText(value.href, HREF_MAX) || !isUnit(value.progression) || !isRecord(value.range) || !isRecord(value.quote)) return null;
  const { start, end } = value.range;
  if (!isOffset(start) || !isOffset(end) || end <= start || end - start > ANNOTATION_RANGE_MAX) return null;
  const { exact, prefix, suffix } = value.quote;
  if (!isText(exact, ANNOTATION_RANGE_MAX)) return null;
  if (typeof prefix !== 'string' || prefix.length > QUOTE_CONTEXT_MAX || typeof suffix !== 'string' || suffix.length > QUOTE_CONTEXT_MAX) return null;
  return { href: value.href, progression: value.progression, range: { start, end }, quote: { exact, prefix, suffix } };
}

function readHighlights(value: unknown): FrameHighlight[] | null {
  if (!Array.isArray(value) || value.length > FRAME_HIGHLIGHTS_MAX) return null;
  const list: FrameHighlight[] = [];
  for (const item of value) {
    const place = readHighlightRange(item);
    if (place === null || !isRecord(item) || !isId(item.id) || !oneOf(ANNOTATION_COLORS, item.color)) return null;
    list.push({ id: item.id, color: item.color, ...place });
  }
  return list;
}

/** A search's id: a whole number from 1 that the app counts up. */
const isSearchId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** A search query as the app sends it (DES-0003, Behaviour 6): 1 to 200 characters after trimming; the trimmed query is what is read. */
function readQuery(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2 * SEARCH_QUERY_MAX) return null;
  const query = value.trim();
  return query.length >= 1 && query.length <= SEARCH_QUERY_MAX ? query : null;
}

/** A search result from the frame: its place (an EPUB resource and progression, or a PDF page and offset), the match and 60 characters of context either side, and a label. */
function readSearchResult(value: unknown): FrameSearchResult | null {
  if (!isRecord(value)) return null;
  const { before, match, after, label, place } = value;
  if (typeof before !== 'string' || before.length > SEARCH_CONTEXT_MAX || typeof after !== 'string' || after.length > SEARCH_CONTEXT_MAX) return null;
  if (!isText(match, SEARCH_MATCH_MAX) || typeof label !== 'string' || label.length > SEARCH_LABEL_MAX) return null;
  const at: FrameStart | PdfPlace | null = isRecord(place) && 'page' in place ? readPdfPlace(place) : readStart(place);
  return at === null ? null : { before, match, after, label, place: at };
}

/** The part of a search-progress or search-done message the two share: its id, the count so far, whether it is capped, and the new results. */
function readSearchProgress(data: Record_): SearchProgress | null {
  const { id, count, capped, results } = data;
  if (!isSearchId(id) || !isIndex(count) || count > SEARCH_RESULTS_MAX || typeof capped !== 'boolean') return null;
  if (!Array.isArray(results) || results.length > SEARCH_RESULTS_MAX || results.length > count) return null;
  const list: FrameSearchResult[] = [];
  for (const item of results) {
    const result = readSearchResult(item);
    if (result === null) return null;
    list.push(result);
  }
  return { id, count, capped, results: list };
}

function readContents(value: unknown): ReaderContentsEntry[] | null {
  if (!Array.isArray(value) || value.length > CONTENTS_MAX) return null;
  const entries: ReaderContentsEntry[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isText(item.id, 64) || !isText(item.title, TITLE_MAX) || !isIndex(item.depth) || item.depth > 16) return null;
    entries.push({ id: item.id, title: item.title, depth: item.depth });
  }
  return entries;
}

/** Only links to another site travel as `external-link`; anything else (a script URL, a file) is dropped. */
export function isExternalUrl(value: unknown): value is string {
  if (!isText(value, URL_MAX)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** A message from the frame, as the app reads it; null for anything not on the list or not well formed. */
export function readFrameMessage(data: unknown): FrameToAppMessage | null {
  if (!isRecord(data) || !oneOf(FRAME_TO_APP_TYPES, data.type)) return null;
  switch (data.type) {
    case 'frame-ready':
      return { type: 'frame-ready' };
    case 'opened': {
      const contents = readContents(data.contents);
      if (contents === null || (data.book_direction !== 'ltr' && data.book_direction !== 'rtl')) return null;
      return { type: 'opened', contents, book_direction: data.book_direction };
    }
    case 'position': {
      const position = readPosition(data.position);
      if (position === null || typeof data.moved !== 'boolean') return null;
      return { type: 'position', position, moved: data.moved };
    }
    case 'pdf-position': {
      const position = readPdfPosition(data.position);
      if (position === null || typeof data.moved !== 'boolean') return null;
      return { type: 'pdf-position', position, moved: data.moved };
    }
    case 'failed':
      return data.reason === 'unavailable' || data.reason === 'failed' ? { type: 'failed', reason: data.reason } : null;
    case 'external-link':
      return isExternalUrl(data.url) ? { type: 'external-link', url: data.url } : null;
    case 'selection': {
      if (data.selection === null) return { type: 'selection', selection: null };
      const selection: FrameSelection | null = readHighlightRange(data.selection);
      return selection === null ? null : { type: 'selection', selection };
    }
    case 'highlight-activated':
      return isId(data.id) ? { type: 'highlight-activated', id: data.id } : null;
    case 'decorations-status': {
      if (!Array.isArray(data.unresolved) || data.unresolved.length > FRAME_HIGHLIGHTS_MAX || !data.unresolved.every(isId)) return null;
      return { type: 'decorations-status', unresolved: [...data.unresolved] };
    }
    case 'search-progress': {
      const progress = readSearchProgress(data);
      return progress === null ? null : { type: 'search-progress', ...progress };
    }
    case 'search-done': {
      const progress = readSearchProgress(data);
      if (progress === null || typeof data.failed !== 'boolean') return null;
      const done: SearchDone = { ...progress, failed: data.failed };
      return { type: 'search-done', ...done };
    }
    case 'footnote':
      // The note is untrusted text: 1 to 4,000 characters with something in it, which the app only ever shows as a text node.
      return isText(data.text, FOOTNOTE_MAX) && data.text.trim() !== '' ? { type: 'footnote', text: data.text } : null;
    case 'internal-link': {
      const from = readStart(data.from);
      return from === null ? null : { type: 'internal-link', from };
    }
  }
  return null;
}

/** A message from the app, as the frame reads it; null for anything not on the list or not well formed. */
export function readAppMessage(data: unknown): AppToFrameMessage | null {
  if (!isRecord(data) || !oneOf(APP_TO_FRAME_TYPES, data.type)) return null;
  switch (data.type) {
    case 'open': {
      const start = data.start === null ? null : readStart(data.start);
      const appearance = readAppearance(data.appearance);
      if ((data.start !== null && start === null) || appearance === null || !isDirection(data.direction)) return null;
      return { type: 'open', start, appearance, direction: data.direction };
    }
    case 'open-pdf': {
      const start = data.start === null ? null : readPdfPlace(data.start);
      if (data.start !== null && start === null) return null;
      return { type: 'open-pdf', start };
    }
    case 'go-contents':
      return isText(data.id, 64) ? { type: 'go-contents', id: data.id } : null;
    case 'go-page':
      return isPage(data.page) ? { type: 'go-page', page: data.page } : null;
    case 'go-start': {
      const start = readStart(data.start);
      return start === null ? null : { type: 'go-start', start };
    }
    case 'go-place': {
      const place = readPdfPlace(data.place);
      return place === null ? null : { type: 'go-place', place };
    }
    case 'zoom':
      return oneOf(PDF_ZOOM_ACTIONS, data.action) ? { type: 'zoom', action: data.action } : null;
    case 'go-chapter':
      return data.step === 1 || data.step === -1 ? { type: 'go-chapter', step: data.step } : null;
    case 'appearance': {
      const appearance = readAppearance(data.appearance);
      return appearance === null ? null : { type: 'appearance', appearance };
    }
    case 'direction':
      return isDirection(data.direction) ? { type: 'direction', direction: data.direction } : null;
    case 'decorations': {
      const highlights = readHighlights(data.highlights);
      return highlights === null ? null : { type: 'decorations', highlights };
    }
    case 'go-range': {
      const target = readHighlightRange(data.target);
      return target === null ? null : { type: 'go-range', target };
    }
    case 'clear-selection':
      return { type: 'clear-selection' };
    case 'search': {
      const query = readQuery(data.query);
      return isSearchId(data.id) && query !== null ? { type: 'search', id: data.id, query } : null;
    }
    case 'search-cancel':
      return isSearchId(data.id) ? { type: 'search-cancel', id: data.id } : null;
    case 'search-mark':
      return isSearchId(data.id) && isIndex(data.index) && data.index < SEARCH_RESULTS_MAX ? { type: 'search-mark', id: data.id, index: data.index } : null;
    case 'restore-focus':
      return { type: 'restore-focus' };
  }
  return null;
}

/**
 * Whether a `message` event comes from where it must (rule 7): its origin is exactly `origin` and its source is `source` (the
 * frame's window for the app, `window.parent` for the frame).
 */
export function isFromPeer(event: { origin: string; source: unknown }, origin: string, source: unknown): boolean {
  return source !== null && source !== undefined && event.origin === origin && event.source === source;
}

// Drawing highlights behind their passages (DES-0003, Behaviour 2; DESIGN.md, Reading themes): the CSS Custom Highlight API paints a
// DOM range's background in the page's own document, behind the text, in the exact highlight colour, and keeps it on the passage
// as the text reflows (a font or width change, a resize). In the dark reading theme the passage takes #1D2922 text so it stays
// readable. The TXT reader paints in the app document and the EPUB adapter in each content document of the frame. Nothing is
// drawn for a range that is not given: an unresolved highlight has none (I19).
import type { AnnotationColor } from '../../lib/contracts.ts';

/** DESIGN.md, Reading themes: the highlight colours, and the text colour on them in the dark theme. */
export const HIGHLIGHT_BACKGROUNDS: Record<AnnotationColor, string> = { yellow: '#FDE68A', green: '#BBF7D0', blue: '#BFDBFE' };
export const HIGHLIGHT_DARK_TEXT = '#1D2922';
const COLOURS = Object.keys(HIGHLIGHT_BACKGROUNDS) as AnnotationColor[];

/** The name a colour's highlight is registered under in the page. */
export const highlightName = (colour: AnnotationColor): string => `readnest-${colour}`;

export function highlightCss(dark: boolean): string {
  return COLOURS.map((colour) => `::highlight(${highlightName(colour)}) { background-color: ${HIGHLIGHT_BACKGROUNDS[colour]};${dark ? ` color: ${HIGHLIGHT_DARK_TEXT};` : ''} }`).join('\n');
}

type Registry = { set(name: string, highlight: unknown): void; delete(name: string): void };
type HighlightWindow = Window & { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: Registry } };

type Styled = { sheet: CSSStyleSheet } | { style: HTMLStyleElement };
const styled = new WeakMap<Document, Styled & { dark: boolean }>();

/** Gives the document the highlight styles for the theme; true when the browser can paint highlights at all. */
function ensureStyle(doc: Document, dark: boolean): boolean {
  const win = doc.defaultView as HighlightWindow | null;
  if (win === null || typeof win.Highlight !== 'function' || win.CSS?.highlights === undefined) return false;
  const css = highlightCss(dark);
  const have = styled.get(doc);
  if (have !== undefined) {
    if ('sheet' in have && doc.adoptedStyleSheets.includes(have.sheet)) {
      if (have.dark !== dark) have.sheet.replaceSync(css);
      styled.set(doc, { sheet: have.sheet, dark });
      return true;
    }
    if ('style' in have && have.style.isConnected) {
      if (have.dark !== dark) have.style.textContent = css;
      styled.set(doc, { style: have.style, dark });
      return true;
    }
  }
  try {
    // A constructed sheet is not an inline style, so the page's style policy does not refuse it.
    const sheet = new (win as unknown as { CSSStyleSheet: new () => CSSStyleSheet }).CSSStyleSheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    styled.set(doc, { sheet, dark });
  } catch {
    const style = doc.createElement('style');
    style.setAttribute('data-readnest', 'highlights');
    style.textContent = css;
    doc.head.append(style);
    styled.set(doc, { style, dark });
  }
  return true;
}

/**
 * Draws `ranges` (by colour) in `doc`, replacing what was drawn there before. A colour with no ranges is cleared. Returns false when
 * the browser has no highlight painting (the Notes panel still lists the highlights).
 */
export function paintHighlights(doc: Document, ranges: Partial<Record<AnnotationColor, Range[]>>, dark: boolean): boolean {
  if (!ensureStyle(doc, dark)) return false;
  const win = doc.defaultView as HighlightWindow;
  const registry = win.CSS!.highlights!;
  for (const colour of COLOURS) {
    const list = ranges[colour] ?? [];
    if (list.length === 0) registry.delete(highlightName(colour));
    else registry.set(highlightName(colour), new win.Highlight!(...list));
  }
  return true;
}

/** Stops drawing in `doc` (the frame is going, or the book changed). */
export function clearHighlights(doc: Document): void {
  const registry = (doc.defaultView as HighlightWindow | null)?.CSS?.highlights;
  if (registry === undefined) return;
  for (const colour of COLOURS) registry.delete(highlightName(colour));
}

/** A drawn highlight: its id and the range it is drawn over. */
export type DrawnHighlight = { id: string; range: Range };

type CaretDocument = Omit<Document, 'caretPositionFromPoint'> & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** The id of the drawn highlight under a click at (x, y) in `doc` (client coordinates), or null. The point must be on its own lines. */
export function highlightAt(doc: Document, drawn: readonly DrawnHighlight[], x: number, y: number): string | null {
  if (drawn.length === 0) return null;
  const at = doc as unknown as CaretDocument;
  let caret = at.caretPositionFromPoint?.(x, y) ?? null;
  if (caret === null) {
    const range = at.caretRangeFromPoint?.(x, y);
    if (range !== null && range !== undefined) caret = { offsetNode: range.startContainer, offset: range.startOffset };
  }
  if (caret === null) return null;
  for (const { id, range } of drawn) {
    if (!range.isPointInRange(caret.offsetNode, caret.offset)) continue;
    // The caret snaps to the nearest text, so the click must also be on the passage's own lines.
    if ([...range.getClientRects()].some((r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1)) return id;
  }
  return null;
}

/**
 * Outlines a passage for a moment (DES-0003, Behaviour 4: selecting a Notes entry moves the reader there and briefly outlines it).
 * The outline is a child of the document's root, not of its body, so the text (and every offset in it) is untouched.
 */
export function outlineRange(doc: Document, range: Range, colour: string, ms = 1600): void {
  const win = doc.defaultView;
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (win === null || rects.length === 0) return;
  const box = doc.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  for (const r of rects) {
    const part = doc.createElement('div');
    part.style.cssText = `position:absolute;pointer-events:none;box-sizing:border-box;border:2px solid ${colour};border-radius:4px;transition:opacity .4s;z-index:2147483000;`;
    part.style.left = `${r.left + win.scrollX - 2}px`;
    part.style.top = `${r.top + win.scrollY - 2}px`;
    part.style.width = `${r.width + 4}px`;
    part.style.height = `${r.height + 4}px`;
    box.append(part);
  }
  doc.documentElement.append(box);
  win.setTimeout(() => {
    box.style.opacity = '0';
  }, Math.max(0, ms - 400));
  win.setTimeout(() => box.remove(), ms);
}

// ---- the mark of a search result (DES-0003, Behaviour 6) -----------------------------------------------------------------------

/** The search mark: one passage in the document, in an orange no highlight colour is, with dark text so it reads on every page colour. */
export const SEARCH_MARK_BACKGROUND = '#FDBA74';
export const SEARCH_MARK_TEXT = '#1D2922';
const SEARCH_MARK_NAME = 'readnest-search';
const searchStyled = new WeakMap<Document, Styled>();

function ensureSearchStyle(doc: Document): boolean {
  const win = doc.defaultView as HighlightWindow | null;
  if (win === null || typeof win.Highlight !== 'function' || win.CSS?.highlights === undefined) return false;
  const have = searchStyled.get(doc);
  if (have !== undefined && ('sheet' in have ? doc.adoptedStyleSheets.includes(have.sheet) : have.style.isConnected)) return true;
  const css = `::highlight(${SEARCH_MARK_NAME}) { background-color: ${SEARCH_MARK_BACKGROUND}; color: ${SEARCH_MARK_TEXT}; }`;
  try {
    const sheet = new (win as unknown as { CSSStyleSheet: new () => CSSStyleSheet }).CSSStyleSheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    searchStyled.set(doc, { sheet });
  } catch {
    const style = doc.createElement('style');
    style.setAttribute('data-readnest', 'search-mark');
    style.textContent = css;
    doc.head.append(style);
    searchStyled.set(doc, { style });
  }
  return true;
}

/** Marks `range` as the search result shown (the mark it replaces is taken off). False when the browser has no highlight painting. */
export function paintSearchMark(doc: Document, range: Range): boolean {
  if (!ensureSearchStyle(doc)) return false;
  const win = doc.defaultView as HighlightWindow;
  const mark = new win.Highlight!(range) as { priority?: number };
  mark.priority = 1; // above a highlight under it
  win.CSS!.highlights!.set(SEARCH_MARK_NAME, mark);
  return true;
}

/** Takes the search mark off `doc`. */
export function clearSearchMark(doc: Document): void {
  (doc.defaultView as HighlightWindow | null)?.CSS?.highlights?.delete(SEARCH_MARK_NAME);
}

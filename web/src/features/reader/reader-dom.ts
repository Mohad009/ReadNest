// The DOM half of position measuring and restoring: it reads rectangles and caret offsets from the rendered paragraphs and hands
// them to the pure functions in offsets.ts. `root` holds one element per paragraph, in order, each with one text node.
import { locateOffset, measureOffset, type Paragraph } from './offsets.ts';

type CaretPosition = { offsetNode: Node; offset: number };
type CaretApi = {
  caretPositionFromPoint?: (x: number, y: number) => CaretPosition | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/** The offset in `node` nearest the point, or null if the browser puts the caret in another node. */
function caretOffsetAt(node: Node, x: number, y: number): number | null {
  const doc = document as unknown as CaretApi;
  if (typeof doc.caretPositionFromPoint === 'function') {
    const position = doc.caretPositionFromPoint(x, y);
    if (position !== null && position.offsetNode === node) return position.offset;
    return null;
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range !== null && range.startContainer === node) return range.startOffset;
  }
  return null;
}

/** The text offset of the first line at or below `lineY` (viewport coordinates). */
export function measureReadingOffset(root: HTMLElement, paragraphs: readonly Paragraph[], lineY: number, textLength: number): number {
  return measureOffset({
    paragraphs,
    textLength,
    lineY,
    rectOf: (index) => root.children[index].getBoundingClientRect(),
    caretOffsetIn: (index) => {
      const element = root.children[index];
      const node = element.firstChild;
      if (node === null) return null;
      const rect = element.getBoundingClientRect();
      return caretOffsetAt(node, rect.left + rect.width / 2, lineY);
    },
  });
}

/** The y of the character at `offset` (viewport coordinates), or null when there is no text. */
function topOfOffset(root: HTMLElement, paragraphs: readonly Paragraph[], offset: number): number | null {
  const location = locateOffset(paragraphs, offset);
  if (location === null) return null;
  const element = root.children[location.index];
  const node = element.firstChild;
  if (node === null || node.nodeType !== Node.TEXT_NODE) return element.getBoundingClientRect().top;
  const length = (node as Text).length;
  const start = Math.min(location.inner, length);
  // An offset at the very end of the paragraph: its last line.
  if (start >= length) return element.getBoundingClientRect().bottom - lineHeightOf(element);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + 1);
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  return rect.height === 0 && rect.top === 0 ? element.getBoundingClientRect().top : rect.top;
}

function lineHeightOf(element: Element): number {
  const value = parseFloat(getComputedStyle(element).lineHeight);
  return Number.isFinite(value) ? value : 0;
}

/** Scrolls so that the line holding `offset` sits at `lineY`. Returns the scroll position it set, or null if there is nothing to show. */
export function scrollToOffset(root: HTMLElement, paragraphs: readonly Paragraph[], offset: number, lineY: number): number | null {
  const top = topOfOffset(root, paragraphs, offset);
  if (top === null) return null;
  const target = Math.max(0, window.scrollY + top - lineY);
  window.scrollTo(0, target);
  return window.scrollY;
}

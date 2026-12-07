// Offsets in the normalised text (txt-norm-v1: UTF-16 code units, DES-0001 Interfaces) and the paragraphs that show it.
//
// The reader renders each paragraph as one element holding one text node, whose content is exactly
// `text.slice(paragraph.start, paragraph.end)`. An offset inside a paragraph's text node is therefore
// `paragraph.start + <offset in the node>`, with no adjustment. This file is DOM-free: it measures from rectangles and caret
// offsets the caller reads, and maps a saved offset back to a paragraph and an offset in its node. A position has a
// `quote` (at most LOCATOR_QUOTE_MAX characters from the offset) so that a position can be re-anchored.
import { LOCATOR_QUOTE_MAX } from '../../lib/contracts.ts';

export type Paragraph = { start: number; end: number };

/** A line of only spaces counts as blank (it separates paragraphs). */
function isSpace(code: number): boolean {
  return (
    code <= 0x20 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
  );
}

function isBlankRange(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) if (!isSpace(text.charCodeAt(i))) return false;
  return true;
}

/**
 * Paragraphs are the runs of lines that are not blank (the text has `\n` line ends only). A paragraph starts at its first
 * line's start and ends where its last line ends, so single line breaks stay inside it (hard-wrapped text flows).
 */
export function splitParagraphs(text: string): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let start = -1;
  let end = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    if (isBlankRange(text, lineStart, lineEnd)) {
      if (start >= 0) {
        paragraphs.push({ start, end });
        start = -1;
      }
    } else {
      if (start < 0) start = lineStart;
      end = lineEnd;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (start >= 0) paragraphs.push({ start, end });
  return paragraphs;
}

/** Where an offset falls: a paragraph and an offset in that paragraph's text node. */
export type Location = { index: number; inner: number };

/**
 * The restore mapping: the paragraph that holds `offset` and the offset inside its text node. An offset in the gap between two
 * paragraphs (a blank line) maps to the start of the next one; one past the end maps to the end of the last. `null` when there
 * is no paragraph. The offset is clamped into the text.
 */
export function locateOffset(paragraphs: readonly Paragraph[], offset: number): Location | null {
  if (paragraphs.length === 0) return null;
  const wanted = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  let low = 0;
  let high = paragraphs.length - 1;
  // The first paragraph whose end is at or after the offset.
  while (low < high) {
    const middle = (low + high) >> 1;
    if (paragraphs[middle].end >= wanted) high = middle;
    else low = middle + 1;
  }
  const paragraph = paragraphs[low];
  if (wanted >= paragraph.end) return { index: low, inner: paragraph.end - paragraph.start };
  return { index: low, inner: Math.max(0, wanted - paragraph.start) };
}

/** The absolute offset of a position inside a paragraph's text node. */
export function absoluteOffset(paragraph: Paragraph, inner: number): number {
  return paragraph.start + Math.min(Math.max(0, inner), paragraph.end - paragraph.start);
}

export type Rect = { top: number; bottom: number };

export type Measurement = {
  paragraphs: readonly Paragraph[];
  /** The rectangle of paragraph `index`, in viewport coordinates. */
  rectOf: (index: number) => Rect;
  /** The y (viewport coordinates) of the reading line: the first text at or below it is the position. */
  lineY: number;
  /** The offset in paragraph `index`'s text node nearest the reading line, or null when the browser cannot tell. */
  caretOffsetIn: (index: number) => number | null;
  /** Characters in the whole text, the offset when the reader is below all of it. */
  textLength: number;
};

/**
 * The offset of the first text on or below the reading line. The first paragraph whose bottom is below the line is found by
 * binary search over the paragraphs (they are in order). If the line crosses it, the browser's caret offset at the line is
 * used (the paragraph's start when it cannot tell); if the line is above it, in the space before it, its start. Below every
 * paragraph the answer is the end of the text.
 */
export function measureOffset(input: Measurement): number {
  const { paragraphs, rectOf, lineY } = input;
  if (paragraphs.length === 0) return 0;
  let low = 0;
  let high = paragraphs.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rectOf(middle).bottom > lineY) high = middle;
    else low = middle + 1;
  }
  if (low === paragraphs.length) return input.textLength;
  const paragraph = paragraphs[low];
  if (rectOf(low).top >= lineY) return paragraph.start;
  const caret = input.caretOffsetIn(low);
  return caret === null ? paragraph.start : absoluteOffset(paragraph, caret);
}

/** An offset never splits a surrogate pair: one that falls between the halves moves back to the pair's start. */
export function snapOffset(text: string, offset: number): number {
  const clamped = Math.min(Math.max(0, Math.floor(offset)), text.length);
  if (clamped > 0 && clamped < text.length) {
    const before = text.charCodeAt(clamped - 1);
    const at = text.charCodeAt(clamped);
    if (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) return clamped - 1;
  }
  return clamped;
}

/** Up to LOCATOR_QUOTE_MAX characters of text from `offset`, never ending in half a surrogate pair. Empty at the end of the text. */
export function quoteAt(text: string, offset: number): string {
  const from = snapOffset(text, offset);
  let quote = text.slice(from, from + LOCATOR_QUOTE_MAX);
  const last = quote.charCodeAt(quote.length - 1);
  if (quote.length === LOCATOR_QUOTE_MAX && last >= 0xd800 && last <= 0xdbff) quote = quote.slice(0, -1);
  return quote;
}

/**
 * The offset to restore to. The text of a stored book never changes, so the offset is normally right as saved; if a quote is
 * given and the text at the offset is not that quote, the nearest place the quote occurs wins, and the clamped offset is the
 * answer when it occurs nowhere.
 */
export function anchorOffset(text: string, offset: number, quote?: string): number {
  const snapped = snapOffset(text, offset);
  if (quote === undefined || quote === '' || text.startsWith(quote, snapped)) return snapped;
  const after = text.indexOf(quote, snapped);
  const before = snapped === 0 ? -1 : text.lastIndexOf(quote, snapped);
  if (after === -1 && before === -1) return snapped;
  if (after === -1) return before;
  if (before === -1) return after;
  return snapped - before <= after - snapped ? before : after;
}

/** The share of the book before `offset`, as a whole percentage (100 only when the reader is at the end). */
export function percentRead(offset: number, textLength: number, atEnd = false): number {
  if (atEnd) return 100;
  if (textLength <= 0) return 0;
  const share = Math.floor((Math.min(Math.max(0, offset), textLength) / textLength) * 100);
  return Math.min(share, 99);
}

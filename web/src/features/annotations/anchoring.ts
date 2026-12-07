// How a highlight finds its passage again (DES-0003, Data: ranges and re-anchoring, I19). A highlight is stored by text position and
// quote, never by screen position. Pure functions over the text of a TXT book or of one EPUB resource (the `textContent` of its
// prepared `body`), shared by the app (TXT) and the frame (EPUB). No DOM, no React.
import { ANNOTATION_RANGE_MAX, QUOTE_CONTEXT_MAX, type TextQuote } from '../../lib/contracts.ts';

const isWhite = (char: string): boolean => /\s/u.test(char);
const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * The part of a selection that is a passage: white space at either end is left out, and a selection over 4,000 characters keeps its
 * first 4,000 (never ending in half a surrogate pair). Null when nothing but white space is selected.
 */
export function trimSelection(text: string, start: number, end: number): { start: number; end: number } | null {
  let from = Math.max(0, Math.min(text.length, Math.floor(start)));
  let to = Math.max(0, Math.min(text.length, Math.floor(end)));
  while (from < to && isWhite(text[from])) from += 1;
  while (to > from && isWhite(text[to - 1])) to -= 1;
  if (to - from > ANNOTATION_RANGE_MAX) {
    to = from + ANNOTATION_RANGE_MAX;
    if (to < text.length && isHigh(text.charCodeAt(to - 1)) && isLow(text.charCodeAt(to))) to -= 1;
    while (to > from && isWhite(text[to - 1])) to -= 1;
  }
  if (from > 0 && from < text.length && isLow(text.charCodeAt(from)) && isHigh(text.charCodeAt(from - 1))) from -= 1;
  return to > from ? { start: from, end: to } : null;
}

/**
 * How close to the 4,000-character limit a selection's range must come for the bar to say that a highlight is limited. The app gets
 * only the range that was kept (trimSelection above cut it already, in the frame for an EPUB), and a cut can leave it a little short
 * of 4,000: half a surrogate pair is left out, and so is white space at the cut. So the bar speaks from this close on, and its words
 * are true whether or not more was selected.
 */
export const LIMIT_NOTICE_FROM = ANNOTATION_RANGE_MAX - 100;

/** What the highlight bar says before the reader chooses, when the passage is at the limit (mayBeCutAtLimit): true whether or not more was selected. */
export const LIMIT_NOTICE = 'Highlights are limited to 4,000 characters. If you selected more, only the first 4,000 are highlighted.';

/** Whether the passage may have been cut at the limit of 4,000 characters, so that the bar should say so before the reader chooses. */
export const mayBeCutAtLimit = (range: { start: number; end: number }): boolean => range.end - range.start >= LIMIT_NOTICE_FROM;

// The C0 controls the server refuses in a quote (records.ts, plainText): all but tab and line feed. A form feed ends each page of a
// TXT made from a PDF; the characters around the passage stop there, so that a passage next to a page break can be saved.
const REFUSED_CONTROL = /[\u0000-\u0008\u000b-\u001f]/;
const isRefused = (code: number): boolean => code <= 0x08 || (code >= 0x0b && code <= 0x1f);

/**
 * The quote of text[start, end): the passage and up to 64 characters either side, never starting or ending in half a pair, and
 * cut at a control character the server refuses (the passage itself is not: `txtSelection` offers none that holds one).
 */
export function quoteFor(text: string, start: number, end: number): TextQuote {
  let prefix = text.slice(Math.max(0, start - QUOTE_CONTEXT_MAX), start);
  for (let at = prefix.length - 1; at >= 0; at -= 1) {
    if (!isRefused(prefix.charCodeAt(at))) continue;
    prefix = prefix.slice(at + 1);
    break;
  }
  if (prefix.length > 0 && isLow(prefix.charCodeAt(0))) prefix = prefix.slice(1);
  let suffix = text.slice(end, end + QUOTE_CONTEXT_MAX);
  const firstBreak = suffix.search(REFUSED_CONTROL);
  if (firstBreak >= 0) suffix = suffix.slice(0, firstBreak);
  if (suffix.length > 0 && isHigh(suffix.charCodeAt(suffix.length - 1))) suffix = suffix.slice(0, -1);
  return { exact: text.slice(start, end).normalize('NFC'), prefix: prefix.normalize('NFC'), suffix: suffix.normalize('NFC') };
}

/** What the highlight bar's place says when a TXT selection holds a control character the server refuses (R-0009/F2). */
export const PAGE_BREAK_NOTICE = 'Select text on one side of the page break.';

/**
 * A TXT selection as a highlight: the range (white space at its ends left out) and its quote, `'page-break'` when the passage itself
 * holds a control character the server refuses, or null when there is no passage to highlight.
 */
export function txtSelection(text: string, from: number, to: number): { range: { start: number; end: number }; quote: TextQuote } | 'page-break' | null {
  const placed = trimSelection(text, from, to);
  if (placed === null) return null;
  if (REFUSED_CONTROL.test(text.slice(placed.start, placed.end))) return 'page-break';
  const quote = quoteFor(text, placed.start, placed.end);
  // The server holds a TXT highlight's quote to be the text at its offsets; a text that is not in NFC cannot be.
  if (quote.exact.length !== placed.end - placed.start) return null;
  return { range: placed, quote };
}

/** Whether two passages are the same text (the server stores a quote in NFC, a book's own text may not be). */
const sameText = (found: string, exact: string): boolean => found === exact || found.normalize('NFC') === exact;

function commonSuffix(before: string, prefix: string): number {
  let n = 0;
  while (n < before.length && n < prefix.length && before[before.length - 1 - n] === prefix[prefix.length - 1 - n]) n += 1;
  return n;
}

function commonPrefix(after: string, suffix: string): number {
  let n = 0;
  while (n < after.length && n < suffix.length && after[n] === suffix[n]) n += 1;
  return n;
}

/** Where a highlight is drawn, and by which step it was found (1: the stored range; 2: its quote elsewhere in the same text). */
export type Anchored = { start: number; end: number; step: 1 | 2 };

/**
 * Re-anchoring, in this order (DES-0003): (1) the text at `range` is the quote's `exact`: there. (2) Otherwise the occurrence of
 * `exact` in the same text whose surrounding text best matches `prefix` and `suffix`, and only one where at least one of the two
 * matches exactly (a quote with no context at all is taken at its nearest occurrence). (3) Otherwise null: the highlight is
 * unresolved, drawn nowhere and listed as not found (I19). The stored range is never rewritten.
 */
export function resolveRange(text: string, range: { start: number; end: number }, quote: TextQuote): Anchored | null {
  const { exact, prefix, suffix } = quote;
  if (exact === '') return null;
  if (range.start >= 0 && range.end <= text.length && range.end > range.start && sameText(text.slice(range.start, range.end), exact)) {
    return { start: range.start, end: range.end, step: 1 };
  }
  const noContext = prefix === '' && suffix === '';
  let best: { start: number; end: number; score: number; distance: number } | null = null;
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) {
    const end = at + exact.length;
    const before = commonSuffix(text.slice(Math.max(0, at - prefix.length), at), prefix);
    const after = commonPrefix(text.slice(end, end + suffix.length), suffix);
    const exactContext = (prefix !== '' && before === prefix.length) || (suffix !== '' && after === suffix.length);
    if (!exactContext && !noContext) continue;
    const score = before + after;
    const distance = Math.abs(at - range.start);
    if (best === null || score > best.score || (score === best.score && distance < best.distance)) best = { start: at, end, score, distance };
  }
  return best === null ? null : { start: best.start, end: best.end, step: 2 };
}

// The one place that decides what "the same text" means for searching (DES-0003, Behaviour 4 and 6): the Notes panel's filter uses it
// now and in-book search (T-0019) uses it for TXT, EPUB and PDF text, so the two always agree. Matching ignores case, treats a run
// of white space as one space, compares in Unicode NFC, and ignores Arabic diacritics (U+064B to U+065F, U+0670) and tatweel
// (U+0640) in both the text and the query, so a query `كتاب` finds `كِتَاب`. Folding keeps, for every character of the folded text, the
// range of the original text it came from, so a match maps back to offsets in the text that was searched. No DOM, no React.

import { SEARCH_CONTEXT_MAX, SEARCH_MATCH_MAX } from '../../lib/contracts.ts';

/** Arabic diacritics U+064B to U+065F and U+0670, and tatweel U+0640: dropped from both sides of a comparison. */
const IGNORED = /[ً-ٰٟـ]/gu;

/** A base character with the combining marks that follow it, or marks on their own (at the start of a text). */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

/** The folded text; `starts[i]` and `ends[i]` are the range of the original text that folded character `i` stands for. */
export type Folded = { text: string; starts: number[]; ends: number[] };

/**
 * Folds `source` onto the end of `into`; `base` is where `source` starts in the whole text, so a text folded in pieces gives what folding
 * the whole gives. A run of white space is one space: it extends the last space of `into` rather than adding another, also when the run
 * is cut between two pieces. A cluster that is white space once its ignored marks are dropped (a space with a fatha on it) is white space.
 */
function foldInto(into: Folded, source: string, base: number): void {
  for (const cluster of source.matchAll(CLUSTER)) {
    const from = base + cluster.index;
    const to = from + cluster[0].length;
    const kept = cluster[0].normalize('NFC').replace(IGNORED, '');
    if (kept !== '' && /^\s+$/u.test(kept)) {
      if (into.text.endsWith(' ')) into.ends[into.ends.length - 1] = to;
      else {
        into.text += ' ';
        into.starts.push(from);
        into.ends.push(to);
      }
      continue;
    }
    const folded = kept.toLowerCase();
    for (let i = 0; i < folded.length; i += 1) {
      into.starts.push(from);
      into.ends.push(to);
    }
    into.text += folded;
  }
}

/** Folds `source` for comparison, remembering where each folded character came from. */
export function fold(source: string): Folded {
  const folded: Folded = { text: '', starts: [], ends: [] };
  foldInto(folded, source, 0);
  return folded;
}

/**
 * A query folded for comparison: trimmed first, as the search field takes it, and again after folding (a query that ends in tatweel
 * or a diacritic after a space has its white space at the end once those are dropped).
 */
export function foldQuery(query: string): string {
  return fold(query.trim()).text.trim();
}

/** Whether `source` holds the (already folded) query. An empty query is held by everything. */
export function includesQuery(source: string, foldedQuery: string): boolean {
  return foldedQuery === '' || fold(source).text.includes(foldedQuery);
}

/** Whether any of `sources` holds the query as typed: the Notes panel's filter (quoted text and note text). */
export function matchesAny(sources: readonly string[], query: string): boolean {
  const wanted = foldQuery(query);
  return sources.some((source) => includesQuery(source, wanted));
}

/**
 * The matches of the (already folded) query in folded text, as ranges of the original text, in order and not overlapping, at most
 * `limit` of them. A match that starts or ends inside a character the folding merged covers the whole original character.
 */
export function findMatches(folded: Folded, foldedQuery: string, limit = 1000): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  if (foldedQuery === '') return found;
  for (let at = folded.text.indexOf(foldedQuery); at >= 0 && found.length < limit; at = folded.text.indexOf(foldedQuery, at + foldedQuery.length)) {
    found.push({ start: folded.starts[at], end: folded.ends[at + foldedQuery.length - 1] });
  }
  return found;
}

// ---- searching a book (DES-0003, Behaviour 6) ---------------------------------------------------------------------------------

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
const collapse = (text: string): string => text.replace(/\s+/gu, ' ');

/**
 * A match with its surroundings as plain text for a result: at most 60 characters either side and at most 400 of the match, each with
 * runs of white space as one space, never starting or ending in half a surrogate pair. `start` and `end` are offsets into `text`.
 */
export function contextOf(text: string, start: number, end: number): { before: string; match: string; after: string } {
  let before = text.slice(Math.max(0, start - SEARCH_CONTEXT_MAX), start);
  if (before.length > 0 && isLow(before.charCodeAt(0))) before = before.slice(1);
  let after = text.slice(end, end + SEARCH_CONTEXT_MAX);
  if (after.length > 0 && isHigh(after.charCodeAt(after.length - 1))) after = after.slice(0, -1);
  let match = text.slice(start, Math.min(end, start + SEARCH_MATCH_MAX));
  if (match.length > 0 && isHigh(match.charCodeAt(match.length - 1))) match = match.slice(0, -1);
  return { before: collapse(before).trimStart(), match: collapse(match), after: collapse(after).trimEnd() };
}

/**
 * The nearest position at or after `index` where `text` can be cut without splitting a surrogate pair or a base character from the
 * combining marks after it, so that folding the pieces one after another gives what folding the whole text gives.
 */
export function safeCut(text: string, index: number): number {
  let at = Math.min(Math.max(0, index), text.length);
  if (at === 0 || at >= text.length) return at;
  if (isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1))) at += 1;
  while (at < text.length) {
    const point = text.codePointAt(at) as number;
    if (!/^\p{M}$/u.test(String.fromCodePoint(point))) break;
    at += point > 0xffff ? 2 : 1;
  }
  return at;
}

export type Scanner = {
  /** Folds the next piece of the text (`base` is where it starts in the whole text) and finds the matches it completes. */
  push(piece: string, base: number): void;
  /** The matches found so far as ranges of the whole text, in order and not overlapping. */
  readonly matches: { start: number; end: number }[];
};

/**
 * A search over a text that arrives in pieces, so that a long text can be searched in steps. Only the end of the folded text is
 * kept between pieces (enough for a match that crosses the cut), so memory does not grow with the text; the matches are the ones
 * `findMatches(fold(whole), query)` finds. Pieces must be cut with `safeCut`. It stops after `limit` matches.
 */
export function createScanner(foldedQuery: string, limit: number): Scanner {
  const matches: { start: number; end: number }[] = [];
  const buffer: Folded = { text: '', starts: [], ends: [] };
  let searchFrom = 0;
  const keep = Math.max(foldedQuery.length - 1, 1);
  return {
    matches,
    push(piece, base) {
      if (foldedQuery === '' || matches.length >= limit) return;
      foldInto(buffer, piece, base);
      for (let at = buffer.text.indexOf(foldedQuery, searchFrom); at >= 0 && matches.length < limit; at = buffer.text.indexOf(foldedQuery, searchFrom)) {
        matches.push({ start: buffer.starts[at], end: buffer.ends[at + foldedQuery.length - 1] });
        searchFrom = at + foldedQuery.length;
      }
      const drop = buffer.text.length - keep;
      if (drop > 0) {
        buffer.text = buffer.text.slice(drop);
        buffer.starts = buffer.starts.slice(drop);
        buffer.ends = buffer.ends.slice(drop);
        searchFrom = Math.max(0, searchFrom - drop);
      }
    },
  };
}

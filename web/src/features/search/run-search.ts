// The search itself, for every format (DES-0003, Behaviour 6): a book is a list of units (the whole text for a TXT book, a resource of the
// reading order for an EPUB, a page for a PDF) that are loaded one at a time and searched in steps that give the page back between them,
// so scrolling and the other controls keep working while it runs. It matches with ./match.ts (the Notes panel's filter uses the same
// matching), stops at 1,000 matches (`capped`), reports what it finds in batches, and stops at once when it is cancelled. No DOM and no
// timers of its own: the caller gives it the clock and the yield, so a test can run it step by step.
import { contextOf, createScanner, foldQuery, safeCut } from './match.ts';
import type { SearchEntry } from '../../lib/contracts.ts';

/** A part of the book that is searched on its own: a match never crosses from one unit to the next. */
export type SearchUnit<P> = {
  text: string;
  /** The chapter title or page number shown with each result found here (at most 200 characters). */
  label: string;
  /** Where in the book a match that starts at `start` of `text` is: for Go to and for the result. */
  place(start: number): P;
};

export type SearchSource<P> = {
  count: number;
  /** The unit at `index`; null, or a rejection, when it cannot be read: the search then ends as failed. */
  load(index: number): Promise<SearchUnit<P> | null>;
};

/** A match: the unit and offsets it is at, the passage as the book writes it, and what the result list shows. */
export type Found<P> = { entry: SearchEntry; place: P; unit: number; start: number; end: number; exact: string };

export type SearchRun<P> = {
  query: string;
  source: SearchSource<P>;
  /** The most matches kept; one more found makes the search `capped`. */
  limit: number;
  cancelled(): boolean;
  /** Gives the page a turn (the caller decides how: a timer, the scheduler). */
  yieldToPage(): Promise<void>;
  now(): number;
  /** How long the search may run before it yields, and how long it may hold results before it reports them. */
  budgetMs: number;
  flushMs: number;
  /** A text is folded in pieces of this many characters. */
  chunk: number;
  /** Matches found since the last report, with how many there are so far. */
  progress(batch: Found<P>[], count: number, capped: boolean): void;
};

export type SearchOutcome<P> = { status: 'done' | 'failed' | 'canceled'; batch: Found<P>[]; count: number; capped: boolean };

/** The most matches a search keeps (DES-0003, Behaviour 6: `1,000+ matches` past 1,000). */
export const SEARCH_LIMIT = 1000;
export const SEARCH_BUDGET_MS = 8;
export const SEARCH_FLUSH_MS = 120;
export const SEARCH_CHUNK = 65_536;

/** Runs the search. The last batch of matches is in the outcome, not reported; nothing is reported after a cancel. */
export async function runSearch<P>(run: SearchRun<P>): Promise<SearchOutcome<P>> {
  const wanted = foldQuery(run.query);
  let pending: Found<P>[] = [];
  let count = 0;
  let capped = false;
  let lastFlush = run.now();
  let sliceStart = run.now();
  const outcome = (status: SearchOutcome<P>['status']): SearchOutcome<P> => {
    const batch = pending;
    pending = [];
    return { status, batch, count, capped };
  };
  const flush = (): void => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    run.progress(batch, count, capped);
    lastFlush = run.now();
  };
  const pause = async (): Promise<void> => {
    await run.yieldToPage();
    sliceStart = run.now();
  };
  if (wanted === '') return outcome('done');
  try {
    for (let index = 0; index < run.source.count; index += 1) {
      if (run.cancelled()) return outcome('canceled');
      const unit = await run.source.load(index);
      if (run.cancelled()) return outcome('canceled');
      if (unit === null) return outcome('failed');
      const scanner = createScanner(wanted, run.limit - count + 1);
      let taken = 0;
      /** Turns the matches the scanner has found since the last call into results; true when there is one more than the limit. */
      const drain = (): boolean => {
        while (taken < scanner.matches.length) {
          const match = scanner.matches[taken];
          taken += 1;
          if (count >= run.limit) {
            capped = true;
            return true;
          }
          const around = contextOf(unit.text, match.start, match.end);
          pending.push({
            entry: { before: around.before, match: around.match, after: around.after, label: unit.label.slice(0, 200) },
            place: unit.place(match.start),
            unit: index,
            start: match.start,
            end: match.end,
            exact: unit.text.slice(match.start, match.end),
          });
          count += 1;
        }
        return false;
      };
      for (let at = 0; at < unit.text.length; ) {
        const end = safeCut(unit.text, at + run.chunk);
        scanner.push(unit.text.slice(at, end), at);
        at = end;
        if (drain()) return outcome('done');
        if (at < unit.text.length && run.now() - sliceStart >= run.budgetMs) {
          if (run.now() - lastFlush >= run.flushMs) flush();
          await pause();
          if (run.cancelled()) return outcome('canceled');
        }
      }
      if (run.now() - lastFlush >= run.flushMs) flush();
      if (run.now() - sliceStart >= run.budgetMs) {
        await pause();
        if (run.cancelled()) return outcome('canceled');
      }
    }
  } catch {
    return outcome(run.cancelled() ? 'canceled' : 'failed');
  }
  return outcome(run.cancelled() ? 'canceled' : 'done');
}

/** Gives the page a turn: the next task of the event loop. */
export const yieldToPage = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

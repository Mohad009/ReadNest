// In-book search for a TXT book (DES-0003, Behaviour 6): the text is in the app document, so it is searched here, in steps that give the
// page back (run-search.ts). A result is a range of the text; showing one moves the reader to it and marks it (the reader does that, in
// `host`), without saving a position (I20). A new search, a cancel or leaving ends the running one, and its results are never reported.
import { SEARCH_LIMIT, SEARCH_BUDGET_MS, SEARCH_CHUNK, SEARCH_FLUSH_MS, runSearch, yieldToPage, type Found } from './run-search.ts';
import type { SearchBackend } from './use-search.ts';

export type TxtSearchHost = {
  text: string;
  /** Moves the reader to text[start, end) and marks it; the move is not the reader's own (nothing is saved for it). */
  show(start: number, end: number): void;
  /** Takes the mark off the text. */
  clearMark(): void;
  /** The clock and the yield; the page's own unless a test gives its own. */
  now?: () => number;
  yieldToPage?: () => Promise<void>;
  /** Overrides for a test. */
  budgetMs?: number;
  chunk?: number;
};

export function createTxtSearch(host: TxtSearchHost): SearchBackend {
  let active: { id: number; hits: Found<number>[]; canceled: boolean } | null = null;
  const now = host.now ?? ((): number => performance.now());
  return {
    start(id, query, sink) {
      if (active !== null) active.canceled = true;
      host.clearMark();
      const mine = { id, hits: [] as Found<number>[], canceled: false };
      active = mine;
      void runSearch<number>({
        query,
        source: { count: 1, load: async () => ({ text: host.text, label: '', place: (start: number) => start }) },
        limit: SEARCH_LIMIT,
        cancelled: () => mine.canceled,
        yieldToPage: host.yieldToPage ?? yieldToPage,
        now,
        budgetMs: host.budgetMs ?? SEARCH_BUDGET_MS,
        flushMs: SEARCH_FLUSH_MS,
        chunk: host.chunk ?? SEARCH_CHUNK,
        progress: (batch, count, capped) => {
          if (mine.canceled) return;
          mine.hits.push(...batch);
          sink.progress(id, count, capped, batch.map((found) => found.entry));
        },
      }).then((outcome) => {
        if (mine.canceled || outcome.status === 'canceled') return;
        mine.hits.push(...outcome.batch);
        sink.done(id, outcome.count, outcome.capped, outcome.batch.map((found) => found.entry), outcome.status === 'failed');
      });
    },

    cancel() {
      if (active !== null) active.canceled = true;
      active = null;
      host.clearMark();
    },

    mark(id, index) {
      const hit = active !== null && active.id === id ? active.hits[index] : undefined;
      if (hit !== undefined) host.show(hit.start, hit.end);
    },
  };
}

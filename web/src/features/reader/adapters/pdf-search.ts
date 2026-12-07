// In-book search in the PDF frame (DES-0003, Behaviour 6, Business rules: frame messages, I20; FORMATS.md). The pages are searched one at
// a time, in order, with the text PDF.js gives for each (pdf-text.ts) and the shared matching (../../search/match.ts), in steps that give
// the page back (../../search/run-search.ts). A result's label is `Page N` and its place the page and how far down it the match is.
// `search-mark` goes to the page without the reader having moved, and marks the match in the page's text layer (the PDF adapter does that,
// in `host.show`). A new search, a cancel or leaving ends the running one, and a cancelled search reports nothing more.
import type { PdfPlace, SearchDone, SearchProgress } from '../../../lib/contracts.ts';
import { SEARCH_BUDGET_MS, SEARCH_CHUNK, SEARCH_FLUSH_MS, SEARCH_LIMIT, runSearch, yieldToPage, type Found } from '../../search/run-search.ts';
import type { PageText } from './pdf-text.ts';

export type PdfSearchHost = {
  pageCount(): number;
  /** The text of page `page` (1-based), or null when PDF.js cannot give it (the search then ends as failed). */
  pageText(page: number): Promise<PageText | null>;
  /** Moves to the page and marks text-layer text [start, end) there; the move is not the reader's own (nothing is saved for it). */
  show(place: PdfPlace, start: number, end: number): Promise<void>;
  clearMark(): void;
  events: { progress(progress: SearchProgress): void; done(done: SearchDone): void };
};

export interface PdfSearch {
  start(id: number, query: string): void;
  cancel(id: number): void;
  mark(id: number, index: number): Promise<void>;
  dispose(): void;
}

export function createPdfSearch(host: PdfSearchHost): PdfSearch {
  let session: { id: number; hits: Found<PdfPlace>[]; canceled: boolean } | null = null;
  let disposed = false;
  /** Counts the marks asked for: one that is no longer the latest when its page text arrives shows nothing (a newer result is already shown). */
  let lastMark = 0;

  function stop(): void {
    if (session !== null) session.canceled = true;
    session = null;
    host.clearMark();
  }

  return {
    start(id, query) {
      stop();
      if (disposed) return;
      const mine: NonNullable<typeof session> = { id, hits: [], canceled: false };
      session = mine;
      void runSearch<PdfPlace>({
        query,
        source: {
          count: host.pageCount(),
          async load(index) {
            const page = index + 1;
            const read = await host.pageText(page);
            if (read === null) return null;
            return { text: read.text, label: `Page ${page}`, place: (start) => ({ page, offset_y: Math.round(read.offsetY(start) * 10_000) / 10_000 }) };
          },
        },
        limit: SEARCH_LIMIT,
        cancelled: () => mine.canceled || disposed,
        yieldToPage,
        now: () => performance.now(),
        budgetMs: SEARCH_BUDGET_MS,
        flushMs: SEARCH_FLUSH_MS,
        chunk: SEARCH_CHUNK,
        progress: (batch, count, capped) => {
          if (mine.canceled) return;
          mine.hits.push(...batch);
          host.events.progress({ id, count, capped, results: batch.map((found) => ({ ...found.entry, place: found.place })) });
        },
      }).then((outcome) => {
        if (mine.canceled || disposed || outcome.status === 'canceled') return;
        mine.hits.push(...outcome.batch);
        host.events.done({ id, count: outcome.count, capped: outcome.capped, results: outcome.batch.map((found) => ({ ...found.entry, place: found.place })), failed: outcome.status === 'failed' });
      });
    },

    cancel(id) {
      if (session !== null && session.id === id) stop();
      else host.clearMark();
    },

    async mark(id, index) {
      const hit = session !== null && session.id === id ? session.hits[index] : undefined;
      lastMark += 1;
      const mine = lastMark;
      host.clearMark();
      if (hit === undefined || disposed) return;
      const read = await host.pageText(hit.place.page);
      if (read === null || disposed || mine !== lastMark || session === null || session.id !== id) return;
      await host.show(hit.place, read.domOffset(hit.start), read.domOffset(hit.end));
    },

    dispose() {
      disposed = true;
      stop();
    },
  };
}

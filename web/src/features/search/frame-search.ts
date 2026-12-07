// In-book search for an EPUB or a PDF (DES-0003, Behaviour 6 and Business rules: frame messages): the text is in the content frame, so the
// search runs there. The app sends `search` (an id and the query), `search-cancel` and `search-mark` (which result to show and mark); the
// frame answers with `search-progress` and `search-done`, which the reader hands to `BookSearch.receive`. The query is what the reader
// typed for this book; nothing else (no session, token or path) goes to the frame.
import type { AppToFrameMessage } from '../../lib/contracts.ts';
import type { SearchBackend } from './use-search.ts';

/**
 * `onMark` is told which result is being shown, just before the message that shows it goes out. The frame reports where it went only
 * after it has already moved the view, and that report takes a moment to arrive, so a reader showing a place (the PDF's page field) takes the
 * result's own place from `onMark` and does not trail what is on screen. The frame's report follows and says the same thing.
 */
export function createFrameSearch(send: (message: AppToFrameMessage) => void, onMark?: (id: number, index: number) => void): SearchBackend {
  return {
    start: (id, query) => send({ type: 'search', id, query }),
    cancel: (id) => {
      if (id >= 1) send({ type: 'search-cancel', id });
    },
    mark: (id, index) => {
      onMark?.(id, index);
      send({ type: 'search-mark', id, index });
    },
  };
}

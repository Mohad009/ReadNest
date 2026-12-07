// What the search field and its results show (DES-0003, Interfaces: UI states; DESIGN.md, Components): idle, running with its count so
// far, done, no results, canceled and failed with Retry. A pure reducer, so the states and their changes are tested without a page.
// Messages and results of a search that was replaced or canceled are ignored: the latest run's id is the only one that counts.
import { SEARCH_QUERY_MAX, SEARCH_RESULTS_MAX, type SearchEntry } from '../../lib/contracts.ts';

export type SearchPhase = 'idle' | 'running' | 'done' | 'canceled' | 'failed';

export type SearchState = {
  /** What the field holds. */
  draft: string;
  /** The id of the latest search, 0 before the first. */
  run: number;
  /** The query that search runs (trimmed). */
  query: string;
  phase: SearchPhase;
  count: number;
  capped: boolean;
  results: SearchEntry[];
  /** The result shown and marked in the book, if any. */
  current: number | null;
};

export const initialSearch: SearchState = { draft: '', run: 0, query: '', phase: 'idle', count: 0, capped: false, results: [], current: null };

export type SearchAction =
  | { type: 'draft'; text: string }
  | { type: 'start'; id: number; query: string }
  | { type: 'progress'; id: number; count: number; capped: boolean; results: SearchEntry[] }
  | { type: 'done'; id: number; count: number; capped: boolean; results: SearchEntry[]; failed: boolean }
  | { type: 'cancel' }
  | { type: 'mark'; index: number | null }
  | { type: 'reset' };

/** A query as the search takes it: trimmed, 1 to 200 characters; null when it is empty or too long. */
export function searchQuery(text: string): string | null {
  const query = text.trim();
  return query.length >= 1 && query.length <= SEARCH_QUERY_MAX ? query : null;
}

function add(state: SearchState, count: number, capped: boolean, results: SearchEntry[]): Pick<SearchState, 'results' | 'count' | 'capped'> {
  const room = Math.max(0, SEARCH_RESULTS_MAX - state.results.length);
  const merged = results.length === 0 ? state.results : [...state.results, ...results.slice(0, room)];
  return { results: merged, count: Math.min(Math.max(count, merged.length), SEARCH_RESULTS_MAX), capped };
}

/** A search that was stopped before it ended shows nothing of what it had found: those results are no longer shown or marked. */
function canceled(state: SearchState): SearchState {
  return { ...state, phase: 'canceled', count: 0, capped: false, results: [], current: null };
}

export function searchReducer(state: SearchState, action: SearchAction): SearchState {
  switch (action.type) {
    case 'draft': {
      // Typing cancels a search that is running; emptying the field clears the search altogether.
      if (action.text.trim() === '') return { ...initialSearch, run: state.run, draft: action.text };
      return state.phase === 'running' ? { ...canceled(state), draft: action.text } : { ...state, draft: action.text };
    }
    case 'start':
      return { ...state, run: action.id, query: action.query, phase: 'running', count: 0, capped: false, results: [], current: null };
    case 'progress':
      if (action.id !== state.run || state.phase !== 'running') return state;
      return { ...state, ...add(state, action.count, action.capped, action.results) };
    case 'done':
      if (action.id !== state.run || state.phase !== 'running') return state;
      return { ...state, ...add(state, action.count, action.capped, action.results), phase: action.failed ? 'failed' : 'done' };
    case 'cancel':
      return state.phase === 'running' ? canceled(state) : state;
    case 'mark':
      return action.index === null || (action.index >= 0 && action.index < state.results.length) ? { ...state, current: action.index } : state;
    case 'reset':
      return { ...initialSearch, run: state.run };
  }
}

/** The result `step` away from `current`, wrapping round at either end; the first (Next) or last (Previous) when none is shown. */
export function stepResult(current: number | null, total: number, step: 1 | -1): number | null {
  if (total === 0) return null;
  if (current === null) return step === 1 ? 0 : total - 1;
  return (current + step + total) % total;
}

/** The count line: `12 matches`, `1 match`, `1,000+ matches` past the limit. */
export function countLabel(count: number, capped: boolean): string {
  return `${count.toLocaleString('en-US')}${capped ? '+' : ''} match${count === 1 && !capped ? '' : 'es'}`;
}

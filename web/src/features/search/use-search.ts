'use client';
// The reader's search (DES-0003, Behaviour 6): the state the search panel shows, and what happens when the reader types, searches,
// chooses a result, steps with Previous and Next, or closes it. The format decides where the search runs, through a backend: the TXT
// reader searches its own text in this document (txt-search.ts), an EPUB or a PDF is searched in the content frame by messages
// (frame-search.ts). Typing a new query or closing the search cancels the running one; showing a result never saves a position (I20).
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import type { FrameToAppMessage, SearchEntry } from '../../lib/contracts.ts';
import { initialSearch, searchQuery, searchReducer, stepResult, type SearchState } from './search-model.ts';

/** Where a running search reports to: the matches found since the last report, and the end. */
export type SearchSink = {
  progress(id: number, count: number, capped: boolean, results: SearchEntry[]): void;
  done(id: number, count: number, capped: boolean, results: SearchEntry[], failed: boolean): void;
};

export type SearchBackend = {
  /** Starts search `id` for `query` (trimmed, 1 to 200 characters). A format that searches elsewhere reports through `receive` instead of `sink`. */
  start(id: number, query: string, sink: SearchSink): void;
  /** Stops search `id` if it runs, takes its mark off the book and lets go of its results. */
  cancel(id: number): void;
  /** Moves the reader to result `index` of search `id` and marks it. The reading position is not saved for it. */
  mark(id: number, index: number): void;
};

export type BookSearch = {
  state: SearchState;
  setDraft(text: string): void;
  /** Searches for what the field holds (Enter). */
  submit(): void;
  /** Searches again for the last query (Retry after a failure). */
  retry(): void;
  /** Stops the running search; what it found is no longer shown. */
  cancel(): void;
  /** Shows and marks result `index`. */
  choose(index: number): void;
  /** The next or previous result, wrapping round at either end. */
  step(direction: 1 | -1): void;
  /** Ends the search: cancels it, takes its mark off the book and clears the field and the results. */
  close(): void;
  /** A search message from the frame (EPUB and PDF); other messages are ignored. */
  receive(message: FrameToAppMessage): void;
};

export function useSearch(backend: SearchBackend): BookSearch {
  const [state, dispatch] = useReducer(searchReducer, initialSearch);
  const stateRef = useRef(state);
  const backendRef = useRef(backend);
  const lastId = useRef(0);
  useLayoutEffect(() => {
    stateRef.current = state;
    backendRef.current = backend;
  });

  const sink = useMemo<SearchSink>(
    () => ({
      progress: (id, count, capped, results) => dispatch({ type: 'progress', id, count, capped, results }),
      done: (id, count, capped, results, failed) => dispatch({ type: 'done', id, count, capped, results, failed }),
    }),
    [],
  );

  const start = useCallback(
    (query: string): void => {
      const running = stateRef.current;
      if (running.phase === 'running') backendRef.current.cancel(running.run);
      lastId.current += 1;
      const id = lastId.current;
      dispatch({ type: 'start', id, query });
      backendRef.current.start(id, query, sink);
    },
    [sink],
  );

  const setDraft = useCallback((text: string): void => {
    const now = stateRef.current;
    if (now.phase === 'running' || text.trim() === '') backendRef.current.cancel(now.run);
    dispatch({ type: 'draft', text });
  }, []);

  const submit = useCallback((): void => {
    const query = searchQuery(stateRef.current.draft);
    if (query !== null) start(query);
  }, [start]);

  const retry = useCallback((): void => {
    if (stateRef.current.query !== '') start(stateRef.current.query);
  }, [start]);

  const cancel = useCallback((): void => {
    backendRef.current.cancel(stateRef.current.run);
    dispatch({ type: 'cancel' });
  }, []);

  const choose = useCallback((index: number): void => {
    const now = stateRef.current;
    if (index < 0 || index >= now.results.length) return;
    dispatch({ type: 'mark', index });
    backendRef.current.mark(now.run, index);
  }, []);

  const step = useCallback(
    (direction: 1 | -1): void => {
      const now = stateRef.current;
      const next = stepResult(now.current, now.results.length, direction);
      if (next !== null) choose(next);
    },
    [choose],
  );

  const close = useCallback((): void => {
    backendRef.current.cancel(stateRef.current.run);
    dispatch({ type: 'reset' });
  }, []);

  const receive = useCallback((message: FrameToAppMessage): void => {
    if (message.type === 'search-progress') dispatch({ type: 'progress', id: message.id, count: message.count, capped: message.capped, results: message.results });
    else if (message.type === 'search-done') dispatch({ type: 'done', id: message.id, count: message.count, capped: message.capped, results: message.results, failed: message.failed });
  }, []);

  // Leaving the reader ends the search.
  useEffect(
    () => () => {
      backendRef.current.cancel(stateRef.current.run);
    },
    [],
  );

  return { state, setDraft, submit, retry, cancel, choose, step, close, receive };
}

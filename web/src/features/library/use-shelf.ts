'use client';
// A list of the library as GET /api/books gives it (DES-0004, Interfaces): the first page of a query, more pages on request, and a
// quiet reload when something changed (an import finished, another tab edited or deleted a book). A reload shows as many books as
// the shelf showed, so "Show more books" is not undone; a book a later page lists once more is shown once (R-0012/3).
// While a new search, filter or sort loads the books of the last one stay, dimmed; a new view or collection shows nothing of the
// old one, since its books are not this view's.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, toFailure, type BookListQuery } from '../api/client.ts';
import { failureMessage } from '../api/messages.ts';
import type { LibraryBook } from './format.ts';
import { appendPage, type ShelfPage } from './shelf-pages.ts';

/** Pages fetched at most to bring a reload back to the number of books it showed. */
const MAX_REFILL_PAGES = 10;

type Held = ShelfPage & {
  /** The query these books answer, and the view or collection they belong to. */
  key: string;
  scope: string;
  loaded: boolean;
  failure: string | null;
};

const EMPTY: Held = { books: [], nextCursor: null, key: '', scope: '', loaded: false, failure: null };

export type Shelf = {
  books: LibraryBook[];
  nextCursor: string | null;
  /** True once this view's first page has come. */
  loaded: boolean;
  /** The words of the failure to load, or null. */
  failure: string | null;
  /** A new query is loading and the books shown are those of the last one. */
  busy: boolean;
  loadingMore: boolean;
  loadMore(): void;
  reload(): void;
};

async function firstPages(query: BookListQuery, atLeast: number): Promise<ShelfPage> {
  let shown: ShelfPage = await api.listBooks(null, query);
  for (let pages = 1; shown.nextCursor !== null && shown.books.length < atLeast && pages < MAX_REFILL_PAGES; pages += 1) {
    shown = appendPage(shown, await api.listBooks(shown.nextCursor, query));
  }
  return shown;
}

/** `query` null shows nothing and asks for nothing. `scope` names the view and collection the query belongs to. */
export function useShelf(query: BookListQuery | null, scope: string): Shelf {
  const [held, setHeld] = useState<Held>(EMPTY);
  const [tick, setTick] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  // Set when Show more found its cursor no longer valid (a restart of the runtime, or the list changed too much): the reload that
  // follows also brings the page that was asked for.
  const onePageMore = useRef(false);
  const heldRef = useRef(held);
  const queryRef = useRef(query);
  const key = query === null ? '' : JSON.stringify(query);

  useEffect(() => {
    heldRef.current = held;
    queryRef.current = query;
  });

  useEffect(() => {
    const query = queryRef.current;
    if (query === null) return;
    generation.current += 1;
    const mine = generation.current;
    // The same query again (a reload) shows what it showed; another one starts from the first page.
    const more = onePageMore.current ? 1 : 0;
    onePageMore.current = false;
    const atLeast = heldRef.current.key === key ? heldRef.current.books.length + more : 0;
    firstPages(query, atLeast).then(
      (page) => {
        if (generation.current === mine) setHeld({ ...page, key, scope, loaded: true, failure: null });
      },
      (error: unknown) => {
        if (generation.current !== mine) return;
        const failure = failureMessage(toFailure(error));
        // A reload that fails leaves the books shown; a new query has none to show.
        setHeld((now) => (now.key === key && now.scope === scope ? { ...now, failure } : { books: [], nextCursor: null, key, scope, loaded: true, failure }));
      },
    );
    return () => {
      generation.current += 1;
    };
  }, [key, scope, tick]);

  const loadMore = useCallback((): void => {
    const current = heldRef.current;
    const query = queryRef.current;
    if (query === null || current.nextCursor === null) return;
    const mine = generation.current;
    setLoadingMore(true);
    api.listBooks(current.nextCursor, query).then(
      (page) => {
        if (generation.current === mine) setHeld((now) => ({ ...now, ...appendPage(now, page) }));
      },
      (error: unknown) => {
        if (generation.current !== mine) return;
        const failure = toFailure(error);
        // A cursor the runtime no longer continues (DES-0004; library-changes.ts) is not a fault: the list starts again, as far as it went and one page more.
        if (failure.code === 'invalid_cursor') {
          onePageMore.current = true;
          setTick((now) => now + 1);
          return;
        }
        setHeld((now) => ({ ...now, failure: failureMessage(failure) }));
      },
    ).finally(() => setLoadingMore(false));
  }, []);

  const reload = useCallback((): void => setTick((now) => now + 1), []);

  const sameScope = held.scope === scope && query !== null;
  return {
    books: sameScope ? held.books : [],
    nextCursor: sameScope ? held.nextCursor : null,
    loaded: sameScope && held.loaded,
    failure: sameScope ? held.failure : null,
    busy: query !== null && (held.key !== key || held.scope !== scope),
    loadingMore,
    loadMore,
    reload,
  };
}

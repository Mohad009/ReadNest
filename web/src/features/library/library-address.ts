// What the library screen shows and how the address holds it (DES-0004, Behaviour 1 and 3): the view and its filters are in the
// address, so Back and a reload keep them. `/?view=favorites`, `/?view=collection&id=<id>`, and `q`, `format` and `status` for the
// search and the filters. The sort and the grid or list are not here: they are preferences saved to this PC. Pure: no React.
import { LIBRARY_SEARCH_MAX, READING_STATUSES, type BookFormat, type LibrarySort, type ReadingStatus } from '../../lib/contracts.ts';
import type { BookListQuery } from '../api/client.ts';

/** The six fixed views and a collection. The three statuses are views of the sidebar and a filter of GET /api/books. */
export const SIDEBAR_VIEWS = ['continue', 'all', 'favorites', 'to_read', 'reading', 'finished'] as const;
export type ScreenView = (typeof SIDEBAR_VIEWS)[number] | 'collection';

export type LibraryScreen = {
  view: ScreenView;
  /** The collection of the `collection` view, else null. */
  collectionId: string | null;
  /** What the search field holds (not trimmed: the field shows what was typed). */
  search: string;
  format: BookFormat | null;
  status: ReadingStatus | null;
};

export const DEFAULT_SCREEN: LibraryScreen = { view: 'all', collectionId: null, search: '', format: null, status: null };

export const FORMATS: readonly BookFormat[] = ['txt', 'epub', 'pdf'];

const STATUS_VIEWS: readonly ScreenView[] = ['to_read', 'reading', 'finished'];

/** Whether the view is itself a status, so that the Status filter has nothing left to add. */
export const isStatusView = (view: ScreenView): boolean => STATUS_VIEWS.includes(view);

type Params = { get(name: string): string | null };

const oneOf = <T extends string>(allowed: readonly T[], value: string | null): T | null => (value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : null);

/** The screen an address names; a value that means nothing falls back to the default, never to an error page. */
export function parseAddress(params: Params): LibraryScreen {
  const named = params.get('view');
  const id = params.get('id');
  let view: ScreenView = oneOf(SIDEBAR_VIEWS, named) ?? 'all';
  let collectionId: string | null = null;
  if (named === 'collection') {
    if (id !== null && id !== '') {
      view = 'collection';
      collectionId = id;
    }
  }
  const search = [...(params.get('q') ?? '')].slice(0, LIBRARY_SEARCH_MAX).join('');
  const status = isStatusView(view) ? null : oneOf(READING_STATUSES, params.get('status'));
  return { view, collectionId, search, format: oneOf(FORMATS, params.get('format')), status };
}

/** The address of a screen: `/` for All Books with nothing set. */
export function addressOf(screen: LibraryScreen): string {
  const parts: string[] = [];
  if (screen.view === 'collection' && screen.collectionId !== null) {
    parts.push('view=collection', `id=${encodeURIComponent(screen.collectionId)}`);
  } else if (screen.view !== 'all') {
    parts.push(`view=${screen.view}`);
  }
  if (screen.search.trim() !== '') parts.push(`q=${encodeURIComponent(screen.search)}`);
  if (screen.format !== null) parts.push(`format=${screen.format}`);
  if (screen.status !== null && !isStatusView(screen.view)) parts.push(`status=${screen.status}`);
  return parts.length === 0 ? '/' : `/?${parts.join('&')}`;
}

/** The address of a view with nothing filtered: what a link in the sidebar goes to. */
export const viewAddress = (view: ScreenView, collectionId: string | null = null): string => addressOf({ ...DEFAULT_SCREEN, view, collectionId });

/** Whether the search or a filter narrows the view. */
export const filtersActive = (screen: LibraryScreen): boolean => screen.search.trim() !== '' || screen.format !== null || screen.status !== null;

/** Clear filters: the view stays, the search and the filters go. */
export const clearFilters = (screen: LibraryScreen): LibraryScreen => ({ ...screen, search: '', format: null, status: null });

/**
 * The request of a screen. Continue Reading is always most recently opened first, so it sends no sort; a status view is All Books
 * with that status; a collection is All Books limited to the collection.
 */
export function listQueryOf(screen: LibraryScreen, sort: LibrarySort): BookListQuery {
  const query: BookListQuery = {};
  if (screen.view === 'continue') query.view = 'continue';
  else query.sort = sort;
  if (screen.view === 'favorites') query.view = 'favorites';
  if (screen.view === 'collection' && screen.collectionId !== null) query.collection = screen.collectionId;
  const search = screen.search.trim();
  if (search !== '') query.q = search;
  if (screen.format !== null) query.format = screen.format;
  const status = isStatusView(screen.view) ? (screen.view as ReadingStatus) : screen.status;
  if (status !== null) query.status = status;
  return query;
}

/** The six or fewer Continue Reading books above the shelf of All Books (DES-0004, Behaviour 1). */
export const CONTINUE_ROW: BookListQuery = { view: 'continue', limit: 6 };

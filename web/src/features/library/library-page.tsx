'use client';
// The library (DES-0001, Behaviour 4 and UI states; DES-0002, Behaviour 1 and 2; DES-0004, Behaviour 1, 2, 3 and 5 and Interfaces;
// DESIGN.md, Responsive layout, Screen composition and Components and behavior): the sidebar of views and collections (a drawer
// below 1024 px), Continue Reading above All Books, the shelf as a grid or a list, search, the Format and Status filters and Sort,
// Import (file picker, several files at once, or drag and drop anywhere on the page) with per-file rows, and the empty library,
// empty view, no-results and error states. The view and its filters are in the address; the grid or list and the sort are
// preferences saved to this PC. A tab reads its list again when another tab edits or deletes a book (the `readnest-library`
// channel). The format and size limits are shown before anything is imported (LOC-07). Each card and row has a menu for Details, the status, the favourite
// mark and the collections (DES-0004, Behaviour 4 to 6); the Details view is book-details-page.tsx.
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { BookOpenIcon, MenuIcon, PlusIcon, RefreshIcon, UploadIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import type { BookFormat, ReadingStatus } from '../../lib/contracts.ts';
import { changeFailureMessage } from './book-changes.ts';
import { BookCard, BookRow, ContinueCard } from './book-card.tsx';
import { CollectionNameDialog, DeleteCollectionDialog } from './collection-dialogs.tsx';
import { clearDeleted, deletedStatus, peekDeleted } from './delete-book.ts';
import { ImportPanel } from './import-panel.tsx';
import { IMPORT_ACCEPT, importLimitsText } from './import-rows.ts';
import { CONTINUE_ROW, addressOf, clearFilters, filtersActive, listQueryOf, parseAddress, viewAddress, type LibraryScreen } from './library-address.ts';
import { committed, followAddress, followedViewLink, startSearchSync } from './search-sync.ts';
import { LibrarySidebar } from './library-sidebar.tsx';
import { createLibrarySync } from './library-sync.ts';
import { LibraryToolbar } from './library-toolbar.tsx';
import { useBookActions } from './use-book-actions.ts';
import { useBookDownload, type BookDownload } from './use-book-download.ts';
import type { Want } from './downloads.ts';
import type { LibraryBook } from './format.ts';
import { useCollections } from './use-collections.ts';
import { useDeletions } from './use-deletions.ts';
import { useImports } from './use-imports.ts';
import { useDemo } from '../demo/demo-mode.tsx';
import { useLibraryPreferences, type SaveState } from './use-library-preferences.ts';
import type { SaverView } from './book-changes.ts';
import { useShelf, type Shelf } from './use-shelf.ts';
import { isLeaving, leavingBy, scopeOf, type Leaving } from './view-leaving.ts';

const IMPORT_LIMITS = importLimitsText();
const IMPORT_HELP = `Add books from this PC: ${IMPORT_LIMITS} You can also drop files anywhere on this page. Books stay on this computer.`;

/** How long after the typing stops the shelf follows the search (DES-0004, Behaviour 3). */
const SEARCH_DELAY_MS = 250;

/** How long a click on a view's link keeps the shelf empty if the address never follows it (the router fell back to a page load, or was stopped). */
const LEAVING_MAX_MS = 5000;

/** How long the message that a book was deleted stays on the library. */
const DELETED_SHOWN_MS = 8000;

function BrandMark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="flex items-center gap-3">
      <span className="flex size-8 items-center justify-center rounded-lg bg-accent text-on-accent">
        <BookOpenIcon className="size-5" />
      </span>
      <span className={`font-serif text-xl font-semibold ${compact ? 'hidden sm:inline' : ''}`}>Readnest</span>
    </span>
  );
}

/** Files dragged over the page: the drop is taken by the page, never by the browser (which would open the file and leave). */
function useFileDrop(onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const enter = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      setDragging(true);
    };
    const over = (event: DragEvent): void => {
      if (hasFiles(event)) event.preventDefault();
    };
    const leave = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length > 0) onFiles(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [onFiles]);
  return dragging;
}


const VIEW_TITLES = { continue: 'Continue Reading', all: 'All Books', favorites: 'Favorites', to_read: 'To Read', reading: 'Reading', finished: 'Finished' } as const;

const EMPTY_VIEWS: Record<string, string> = {
  continue: 'Nothing to continue yet. Books you have opened and not finished appear here.',
  favorites: 'No favourites yet.',
  to_read: 'No books are marked To Read yet.',
  reading: 'No books are marked Reading yet.',
  finished: 'No books are marked Finished yet.',
  collection: 'No books in this collection yet.',
};

function ShelfSkeleton() {
  return (
    <div className="mt-4">
      <p role="status" className="sr-only">
        Loading your books…
      </p>
      <div aria-hidden="true" className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-x-4 gap-y-6">
        {[0, 1, 2, 3, 4, 5].map((n) => (
          <div key={n}>
            <div className="aspect-[2/3] animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" />
            <div className="mt-2 h-4 w-3/4 animate-pulse rounded bg-surface-muted motion-reduce:animate-none" />
            <div className="mt-1 h-3 w-1/2 animate-pulse rounded bg-surface-muted motion-reduce:animate-none" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Saving…, Saved to this PC, or Needs attention with Retry (DESIGN.md, Components and behavior). */
function SaveStatus({ state, retry }: { state: SaveState; retry: () => void }) {
  // The demo refuses every save, and the layout still changes on the page: there is nothing to report or retry.
  if (useDemo()) return null;
  return (
    <p role="status" className="text-sm text-text-muted">
      {state === 'saving' ? 'Saving…' : null}
      {state === 'saved' ? 'Saved to this PC' : null}
      {state === 'attention' ? (
        <>
          <span className="font-semibold text-danger">Needs attention.</span> The layout or sort was not saved.{' '}
          <button type="button" className="font-semibold text-accent underline" onClick={retry}>
            Retry
          </button>
        </>
      ) : null}
    </p>
  );
}

/** The same states for a change made in a book's menu (status, favourite, collection). */
function BookChangeStatus({ view, retry }: { view: SaverView; retry: () => void }) {
  return (
    <p role="status" className="text-sm text-text-muted">
      {view.state === 'saving' ? 'Saving…' : null}
      {view.state === 'saved' ? 'Saved to this PC' : null}
      {view.state === 'attention' && view.failure !== null ? (
        <>
          <span className="font-semibold text-danger">Needs attention.</span> {changeFailureMessage(view.failure)}{' '}
          {view.retryable ? (
            <button type="button" className="font-semibold text-accent underline" onClick={retry}>
              Retry
            </button>
          ) : null}
        </>
      ) : null}
    </p>
  );
}

/**
 * A download from a book's menu (DES-0005, UI states): Preparing download… only if slow, a failure as Needs attention with Retry, and
 * "A download is already in progress." for one asked for while another runs, which is not run (T-0057).
 */
function DownloadStatus({ download }: { download: BookDownload }) {
  const { slow, problem, notice, retry } = download;
  return (
    <p role="status" className="text-sm text-text-muted">
      {slow ? 'Preparing download…' : null}
      {slow && notice !== null ? ' ' : null}
      {notice}
      {problem === null ? null : (
        <>
          <span className="font-semibold text-danger">Needs attention.</span> <span dir="auto">{problem.target.title}</span>: {problem.message}{' '}
          <button type="button" className="font-semibold text-accent underline" onClick={retry}>
            Retry
          </button>
        </>
      )}
    </p>
  );
}

export function LibraryPage() {
  const params = useSearchParams();
  const text = params.toString();
  const screen = useMemo(() => parseAddress(new URLSearchParams(text)), [text]);
  const prefs = useLibraryPreferences();
  const collections = useCollections();
  const deletions = useDeletions();
  const [drawer, setDrawer] = useState(false);
  const [dialog, setDialog] = useState<'new' | 'rename' | 'delete' | null>(null);
  const [flash, setFlash] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const collection = screen.view === 'collection' ? (collections.list?.find((c) => c.id === screen.collectionId) ?? null) : null;
  const collectionGone = screen.view === 'collection' && collections.list !== null && collection === null;

  const query = useMemo(() => (prefs.loaded && !collectionGone ? listQueryOf(screen, prefs.preferences.library_sort) : null), [prefs.loaded, prefs.preferences.library_sort, screen, collectionGone]);
  const scope = scopeOf(screen.view, screen.collectionId);
  const shelf = useShelf(query, scope);
  const showContinue = screen.view === 'all' && !filtersActive(screen);
  const row = useShelf(prefs.loaded && showContinue ? CONTINUE_ROW : null, 'continue-row');
  const { reload: reloadShelf } = shelf;
  const { reload: reloadRow } = row;
  const { reload: reloadCollections } = collections;
  const { reload: reloadDeletions } = deletions;

  // A view's link was clicked and the address has not caught up: the shelf shows nothing of the view it leaves (view-leaving.ts).
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  if (leaving !== null && leaving.from !== scope) setLeaving(null);
  const going = isLeaving(leaving, scope);
  useEffect(() => {
    if (!going) return;
    const timer = window.setTimeout(() => setLeaving(null), LEAVING_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [going]);
  const shown: Shelf = going ? { ...shelf, books: [], nextCursor: null, loaded: false, failure: null, busy: true } : shelf;

  const reloadAll = useCallback((): void => {
    reloadShelf();
    reloadRow();
    reloadCollections();
  }, [reloadShelf, reloadRow, reloadCollections]);

  // Everything is read again, the deleted books still being removed included (Retry on a library that could not load, another tab's change).
  const reloadEverything = useCallback((): void => {
    reloadAll();
    reloadDeletions();
  }, [reloadAll, reloadDeletions]);

  // Another tab edited or deleted a book, or replaced the library from a backup: the list is read again.
  useEffect(() => createLibrarySync().subscribe(reloadEverything), [reloadEverything]);

  const imports = useImports(reloadAll);
  const bookChanges = useBookActions(reloadAll);
  const download = useBookDownload();
  const runDownload = download.run;
  const bookActions = useMemo(
    () => ({ ...bookChanges.actions, download: (book: LibraryBook, want: Want) => runDownload({ id: book.id, format: book.format, title: book.title }, want) }),
    [bookChanges.actions, runDownload],
  );

  // The sidebar is always open at 1024 px and wider: a drawer left open is closed when the window grows to that width.
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1024px)');
    const close = (): void => {
      if (wide.matches) setDrawer(false);
    };
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, []);

  // The book the reader just deleted from its Details: the status message names it for a few seconds (DES-0004, Behaviour 7).
  const [justDeleted, setJustDeleted] = useState<string | null>(() => peekDeleted());
  useEffect(() => {
    if (justDeleted === null) return;
    clearDeleted();
    const timer = window.setTimeout(() => setJustDeleted(null), DELETED_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [justDeleted]);

  const flashSaved = useCallback((): void => setFlash(true), []);
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(false), 4000);
    return () => window.clearTimeout(timer);
  }, [flash]);

  // The address: a filter replaces the entry (typing is not a page to go Back to); a view is a link, so it is an entry.
  const replaceScreen = useCallback((next: LibraryScreen): void => {
    window.history.replaceState(null, '', addressOf(next));
  }, []);

  const [searchText, setSearchText] = useState(screen.search);
  const [sync, setSync] = useState(() => startSearchSync(screen.search));
  const typed = useRef<number | null>(null);
  const lastSearch = useRef(screen.search);
  const latest = useRef(screen);
  useEffect(() => {
    latest.current = screen;
    // The address changed under the field (Back, a view, Clear filters): the field follows it.
    if (screen.search !== lastSearch.current) {
      lastSearch.current = screen.search;
      if (typed.current !== null) window.clearTimeout(typed.current);
      typed.current = null;
    }
  }, [screen]);
  // The field takes the address's search text only when the address changes to something the field did not commit itself (R-0016/1).
  const follow = followAddress(sync, screen.search);
  if (follow.state !== sync) {
    setSync(follow.state);
    if (follow.field !== null && follow.field !== searchText) setSearchText(follow.field);
  }
  useEffect(
    () => () => {
      if (typed.current !== null) window.clearTimeout(typed.current);
    },
    [],
  );

  const onSearchText = (value: string): void => {
    setSearchText(value);
    if (typed.current !== null) window.clearTimeout(typed.current);
    typed.current = window.setTimeout(() => {
      typed.current = null;
      lastSearch.current = value;
      setSync((was) => committed(was, value));
      replaceScreen({ ...latest.current, search: value });
    }, SEARCH_DELAY_MS);
  };

  const onClearFilters = (): void => {
    if (typed.current !== null) window.clearTimeout(typed.current);
    typed.current = null;
    lastSearch.current = '';
    setSearchText('');
    setSync((was) => committed(was, ''));
    replaceScreen(clearFilters(screen));
  };

  // The drawer closes; a keyboard user gets Menu back under the focus ring, where they were (a pointer user has no focus to keep).
  const closeDrawer = useCallback((byKeyboard: boolean): void => {
    setDrawer(false);
    if (byKeyboard) window.requestAnimationFrame(() => menu.current?.focus());
  }, []);

  // Files dragged over the page.
  const demo = useDemo();
  const dragged = useFileDrop(demo ? () => undefined : imports.add) && !demo;

  const onPicked = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length > 0) imports.add(files);
  };

  const books = shown.books;
  const filtered = filtersActive(screen);
  const addBooks = (
    <button type="button" data-write className={buttonClass.primary} aria-describedby="import-limits" onClick={() => picker.current?.click()}>
      <PlusIcon />
      Add books
    </button>
  );
  const title = screen.view === 'collection' ? (collection?.name ?? 'Collection') : VIEW_TITLES[screen.view];
  const waiting = !shown.loaded || (shown.busy && books.length === 0);
  const emptyLibrary = shown.loaded && !shown.busy && shown.failure === null && books.length === 0 && screen.view === 'all' && !filtered;
  const saveState: SaveState = prefs.saveState === 'idle' && flash ? 'saved' : prefs.saveState;

  const noResults = (
    <div className="mt-6 flex flex-col items-center rounded-xl border border-dashed border-control-border px-6 py-10 text-center">
      <h3 className="font-serif text-xl font-semibold">No books match</h3>
      <p dir="auto" className="mt-2 max-w-md break-words text-base text-text-muted">
        {screen.search.trim() === '' ? 'No book in this view matches the filters.' : <>Nothing in this view matches &quot;{screen.search.trim()}&quot; with the filters you chose.</>}
      </p>
      <button type="button" className={`${buttonClass.secondary} mt-4`} onClick={onClearFilters}>
        Clear filters
      </button>
    </div>
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[15rem_1fr]">
      <LibrarySidebar
        brand={<BrandMark />}
        screen={screen}
        collections={collections}
        deletions={deletions}
        open={drawer}
        onClose={closeDrawer}
        onNavigate={(byKeyboard, to) => {
          closeDrawer(byKeyboard);
          // The view's link drops a search still waiting to be applied (T-0053): applied while the router is still on its way to the
          // view, it would write the old view's address over the link's, and Next's router would give up the view for it. The view
          // opens without a search, so the field is emptied too (T-0055), and so is what it committed and the page has not shown yet
          // (T-0062): a search applied just before the click can reach the router with the view and never be shown, so the address
          // the field last saw ("") and the view's ("") would look like no change, and the field would keep the search.
          if (to !== null) {
            if (typed.current !== null) window.clearTimeout(typed.current);
            typed.current = null;
            lastSearch.current = '';
            setSearchText('');
            setSync(followedViewLink);
          }
          const next = leavingBy(scope, to);
          if (next !== null) setLeaving(next);
        }}
        onNewCollection={() => setDialog('new')}
      />

      <div className="min-w-0">
        <header className="flex items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3 sm:px-8">
          <div className="flex min-w-0 items-center gap-2 lg:hidden">
            <button ref={menu} type="button" aria-expanded={drawer} aria-controls="library-navigation" className={`${buttonClass.secondary} px-3`} onClick={() => setDrawer((now) => !now)}>
              <MenuIcon />
              Menu
            </button>
            <BrandMark compact />
          </div>
          <p className="hidden text-base font-medium text-text-muted lg:block">A quieter place to read</p>
          {addBooks}
          <input ref={picker} data-write type="file" multiple accept={IMPORT_ACCEPT} className="sr-only" tabIndex={-1} aria-label="Choose books to add" onChange={onPicked} />
        </header>

        <main className="mx-auto max-w-6xl px-4 pb-16 pt-8 sm:px-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 ref={heading} tabIndex={-1} dir="auto" className="min-w-0 break-words font-serif text-[1.75rem] font-semibold leading-tight outline-none">
              {title}
            </h1>
            {screen.view === 'collection' && collection !== null ? (
              <div data-write className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass.secondary} onClick={() => setDialog('rename')}>
                  Rename collection
                </button>
                <button type="button" className={buttonClass.secondary} onClick={() => setDialog('delete')}>
                  Delete collection
                </button>
              </div>
            ) : null}
          </div>
          {/* Not true of the hosted demo, whose banner says what it is (owner, 7 December 2026: "4 fix"). */}
          {demo ? null : <p className="mt-1 text-base text-text-muted">Saved on this PC. No account, no ads, no fuss.</p>}
          {justDeleted === null ? null : (
            <p role="status" dir="auto" className="mt-2 break-words text-base font-medium">
              {deletedStatus(justDeleted)}
            </p>
          )}
          <p id="import-limits" data-write className="mt-1 text-sm text-text-muted">
            Import limits: {IMPORT_LIMITS}
          </p>

          {shown.failure === null ? null : (
            <div className="mt-6">
              <Notice
                title="Your library could not be loaded"
                actions={
                  <button type="button" className={buttonClass.secondary} onClick={reloadEverything}>
                    <RefreshIcon />
                    Retry
                  </button>
                }
              >
                {shown.failure}
              </Notice>
            </div>
          )}

          {imports.runtimeProblem !== null && shown.failure === null ? (
            <div className="mt-6">
              <Notice title="Imports are waiting">{imports.runtimeProblem}</Notice>
            </div>
          ) : null}

          <ImportPanel
            rows={imports.rows}
            onCancel={imports.cancel}
            onRetry={imports.retry}
            onDiscard={imports.discard}
            onResend={imports.resend}
            onClear={imports.clearSettled}
          />

          {showContinue && !going && row.books.length > 0 ? (
            <section aria-labelledby="continue-heading" className="mt-8">
              <div className="flex items-baseline justify-between gap-3">
                <h2 id="continue-heading" className="font-serif text-xl font-semibold leading-snug">
                  Continue Reading
                </h2>
                <Link href={viewAddress('continue')} className="text-base font-medium text-accent underline">
                  See all
                </Link>
              </div>
              <ul aria-label="Continue Reading" className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {row.books.map((book) => (
                  <ContinueCard key={book.id} book={book} collections={collections.list} actions={bookActions} />
                ))}
              </ul>
            </section>
          ) : null}

          <section aria-labelledby="shelf-heading" className="mt-8">
            <h2 id="shelf-heading" className="sr-only">
              {title}: books
            </h2>
            {emptyLibrary ? null : (
              <LibraryToolbar
                screen={screen}
                searchText={searchText}
                onSearchText={onSearchText}
                onFormat={(format: BookFormat | null) => replaceScreen({ ...screen, format })}
                onStatus={(status: ReadingStatus | null) => replaceScreen({ ...screen, status })}
                sort={prefs.preferences.library_sort}
                onSort={(sort) => prefs.change({ library_sort: sort })}
                layout={prefs.preferences.library_view}
                onLayout={(layout) => prefs.change({ library_view: layout })}
              />
            )}
            <div className="mt-3 flex min-h-6 flex-wrap items-center justify-between gap-2">
              <p role="status" className="text-base text-text-muted">
                {shown.loaded && shown.failure === null ? (books.length === 1 ? '1 book' : `${books.length}${shown.nextCursor === null ? '' : '+'} books`) : ''}
              </p>
              <div className="flex flex-wrap items-center gap-x-4">
                <BookChangeStatus view={bookChanges.view} retry={bookChanges.retry} />
                <DownloadStatus download={download} />
                <SaveStatus state={saveState} retry={prefs.retry} />
              </div>
            </div>

            {collectionGone ? (
              <div className="mt-4 rounded-xl border border-dashed border-control-border px-6 py-10 text-center">
                <h3 className="font-serif text-xl font-semibold">This collection is gone</h3>
                <p className="mt-2 text-base text-text-muted">It was deleted. Its books are still in your library.</p>
                <Link href={viewAddress('all')} className={`${buttonClass.secondary} mt-4`}>
                  Go to All Books
                </Link>
              </div>
            ) : waiting && shown.failure === null ? (
              <ShelfSkeleton />
            ) : emptyLibrary ? (
              <div className="mt-4 flex flex-col items-center rounded-xl border border-dashed border-control-border px-6 py-12 text-center">
                <span className="flex size-12 items-center justify-center rounded-full bg-surface-muted text-accent">
                  <UploadIcon className="size-6" />
                </span>
                <h3 className="mt-4 font-serif text-xl font-semibold">Your library is empty</h3>
                <p className="mt-2 max-w-md text-base text-text-muted">{IMPORT_HELP}</p>
                <div className="mt-5">{addBooks}</div>
              </div>
            ) : books.length === 0 && shown.failure === null ? (
              filtered ? (
                noResults
              ) : (
                <p className="mt-6 text-center text-base text-text-muted">{EMPTY_VIEWS[screen.view]}</p>
              )
            ) : null}

            {books.length > 0 ? (
              <ul
                aria-label="Books"
                aria-busy={shown.busy}
                className={`mt-4 transition-opacity motion-reduce:transition-none ${shown.busy ? 'opacity-60' : ''} ${prefs.preferences.library_view === 'list' ? 'flex flex-col gap-2' : 'grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-x-4 gap-y-6'}`}
              >
                {books.map((book) =>
                  prefs.preferences.library_view === 'list' ? (
                    <BookRow key={book.id} book={book} collections={collections.list} actions={bookActions} />
                  ) : (
                    <BookCard key={book.id} book={book} collections={collections.list} actions={bookActions} />
                  ),
                )}
              </ul>
            ) : null}

            {shown.nextCursor !== null ? (
              <div className="mt-6">
                <button type="button" className={buttonClass.secondary} disabled={shown.loadingMore} onClick={shown.loadMore}>
                  {shown.loadingMore ? 'Loading…' : 'Show more books'}
                </button>
              </div>
            ) : null}
          </section>
        </main>
      </div>

      {dialog === 'new' ? (
        <CollectionNameDialog
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            reloadCollections();
            flashSaved();
          }}
        />
      ) : null}
      {dialog === 'rename' && collection !== null ? (
        <CollectionNameDialog
          collection={collection}
          returnTo={() => heading.current}
          onClose={() => setDialog(null)}
          onGone={reloadCollections}
          onKeepOther={() => {
            setDialog(null);
            reloadCollections();
          }}
          onSaved={() => {
            setDialog(null);
            reloadCollections();
            flashSaved();
          }}
        />
      ) : null}
      {dialog === 'delete' && collection !== null ? (
        <DeleteCollectionDialog
          collection={collection}
          returnTo={() => heading.current}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setDialog(null);
            replaceScreen({ ...screen, view: 'all', collectionId: null, search: '', format: null, status: null });
            reloadCollections();
            flashSaved();
          }}
        />
      ) : null}

      {dragged ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-6">
          <div className="flex max-w-md flex-col items-center rounded-xl border-2 border-dashed border-accent bg-surface px-8 py-10 text-center shadow-lg">
            <UploadIcon className="size-8 text-accent" />
            <p className="mt-3 font-serif text-xl font-semibold">Drop files to add them</p>
            <p className="mt-1 text-base text-text-muted">{IMPORT_LIMITS}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

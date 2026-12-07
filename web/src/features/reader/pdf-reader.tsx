'use client';
// The PDF reader's app side (DES-0002, Behaviour 3, 5, 7 and 8; rule 7): the toolbar with the page field ("Page number", Enter
// goes to the page), Zoom out, Zoom in, Fit width and Fit page, the Contents panel with the outline when the PDF has one, the
// image-only note, the progress and save state at the bottom, and one iframe titled "Book content" whose document is the frame
// page on the content origin. PDF.js runs in the frame (adapters/pdf.ts); the two speak only the typed messages of
// contracts.ts through frame-proxy.ts.
//
// A PDF keeps its own page colours and layout, so there is no Appearance panel: zoom and fit take its place (READ-05, honest
// capabilities). Saving follows DES-0001's save states: a position the frame reports as the reader's own move (`moved`) goes to
// the save controller; a zoom, a fit or the restore on opening is not saved.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { BookmarkIcon, BookmarkPlusIcon, FitPageIcon, FitWidthIcon, ListIcon, NotesIcon, SearchIcon, ZoomInIcon, ZoomOutIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import {
  PDF_ZOOM_RANGE,
  type AppToFrameMessage,
  type BookDetail,
  type BookProgress,
  type FrameToAppMessage,
  type OpenedBook,
  type PdfFramePosition,
  type PdfPlace,
  type PdfZoomAction,
  type ProgressRecord,
  type ReaderContentsEntry,
  type ReadingLocator,
  type SearchEntry,
} from '../../lib/contracts.ts';
import { pdfBookmark } from '../annotations/bookmark-places.ts';
import { BookmarkDialogs, BookmarkNoticeBar, BookmarksPanelBody } from '../annotations/bookmarks-panel.tsx';
import { PdfNotesNotice } from '../annotations/notes-panel.tsx';
import { useBookmarks } from '../annotations/use-bookmarks.ts';
import { RUNTIME_STOPPED_MESSAGE, sessionExpiredMessage } from '../api/messages.ts';
import { ProgressBar } from '../library/book-card.tsx';
import { createFrameSearch } from '../search/frame-search.ts';
import { SearchPanelBody } from '../search/search-panel.tsx';
import { useSearch } from '../search/use-search.ts';
import { createFrameProxy, type FrameProxy } from './frame-proxy.ts';
import { pageEntry, pdfPercent, pdfStartOf, shownPosition } from './pdf-position.ts';
import { BackToLibrary, BookDetailsButton, ContentsList, SaveFailureBar, SaveStatus, SidePanel, ToolButton } from './reader-panels.tsx';
import { useShownTitle } from './use-shown-title.ts';
import { readPending } from './save-controller.ts';
import { describeSave, pdfOrdinal, type InitialSave } from './save-machine.ts';
import { useDemo } from '../demo/demo-mode.tsx';
import { pageStorage, useFrameSave } from './use-frame-save.ts';

/** The note an image-only PDF shows (DES-0002, Behaviour 5); its text is one the acceptance tests look for. */
export const NO_TEXT_NOTE = 'This PDF has no selectable text.';

export function PdfReader({
  book,
  opened,
  progress,
  onUnavailable,
}: {
  book: BookDetail<BookProgress>;
  opened: OpenedBook;
  progress: ProgressRecord<ReadingLocator>;
  /** The grant stopped serving while the book was open: the page asks for a new one once (DES-0002, Failure). */
  onUnavailable: () => void;
}) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [contents, setContents] = useState<ReaderContentsEntry[]>([]);
  const [position, setPosition] = useState<PdfFramePosition | null>(null);
  const [contentsOpen, setContentsOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const notesButton = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLDivElement>(null);
  /** What the page field holds while the reader types in it; null shows the current page. */
  const [draft, setDraft] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [initial] = useState<InitialSave & { start: PdfPlace | null }>(() => {
    const pending = readPending(pageStorage(), book.id, book.content_hash);
    const pdfPending = pending !== null && pending.pdf !== undefined ? pending : null;
    return { revision: progress.revision, savedOffset: null, pending: pdfPending, start: pdfStartOf(book.content_hash, progress.locator, pdfPending) };
  });
  const { save, controllerRef } = useFrameSave({ bookId: book.id, contentHash: book.content_hash, grant: opened.grant, initial, readOnly: useDemo() });

  const frameRef = useRef<HTMLIFrameElement>(null);
  const proxyRef = useRef<FrameProxy | null>(null);
  const contentsButton = useRef<HTMLDivElement>(null);
  const bookmarksButton = useRef<HTMLDivElement>(null);
  const bookmarks = useBookmarks(book.id);
  const openSent = useRef(false);
  // In-book search runs in the frame, over the pages' text: the app sends the query and which result to mark, and the frame reports the matches.
  const sendToFrame = useCallback((message: AppToFrameMessage): void => proxyRef.current?.send(message), []);
  // Showing a result moves the page field and the progress to its page at once, when the message that shows it goes out: the frame's own report
  // of the place follows a moment after the view has moved, and the field must not trail the page on screen. Nothing is saved for it (I20).
  const resultsRef = useRef<SearchEntry[]>([]);
  const showResult = useCallback((_id: number, index: number): void => setPosition((now) => shownPosition(now, resultsRef.current[index])), []);
  // The ref is read only when a message is sent (an event), never while rendering.
  // eslint-disable-next-line react-hooks/refs
  const search = useSearch(useMemo(() => createFrameSearch(sendToFrame, showResult), [sendToFrame, showResult]));
  const receiveSearch = search.receive;
  const searchResults = search.state.results;
  useLayoutEffect(() => {
    resultsRef.current = searchResults;
  }, [searchResults]);

  const hasOutline = opened.capabilities.includes('outline');
  const hasText = opened.capabilities.includes('text_layer');

  const title = useShownTitle(book);
  useEffect(() => {
    document.title = `${title} — Readnest`;
  }, [title]);

  const onMessage = useCallback(
    (message: FrameToAppMessage): void => {
      switch (message.type) {
        case 'frame-ready':
          if (openSent.current) return;
          openSent.current = true;
          proxyRef.current?.send({ type: 'open-pdf', start: initial.start });
          return;
        case 'opened':
          setContents(message.contents);
          setPhase('ready');
          return;
        case 'pdf-position': {
          setPosition(message.position);
          if (!message.moved) return;
          const { page, offset_y } = message.position;
          controllerRef.current?.position({ offset: pdfOrdinal(page, offset_y), pdf: { page, offset_y } });
          return;
        }
        case 'failed':
          if (message.reason === 'unavailable') onUnavailable();
          else setPhase('failed');
          return;
        case 'search-progress':
        case 'search-done':
          receiveSearch(message);
          return;
        default:
          // EPUB messages (position, external-link) have no meaning here: a PDF follows no link (it shows no link layer).
          return;
      }
    },
    [initial.start, onUnavailable, controllerRef, receiveSearch],
  );

  // The proxy listens before the frame is given its address, so its first message (frame-ready) is never missed.
  // The content origin is the frame URL's own (T-0070): `http://localhost:<port>` locally, the content host in the hosted demo.
  const frameOrigin = new URL(opened.frame_url).origin;
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return undefined;
    const proxy = createFrameProxy({ target: window, frame, port: window.location.port, origin: frameOrigin, onMessage });
    proxyRef.current = proxy;
    setListening(true);
    return () => {
      proxy.dispose();
      proxyRef.current = null;
    };
  }, [onMessage, frameOrigin]);

  const zoomTo = (action: PdfZoomAction): void => proxyRef.current?.send({ type: 'zoom', action });

  const onPageKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      setDraft(null);
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const page = position === null ? null : pageEntry(event.currentTarget.value, position.page_count);
    if (page !== null) proxyRef.current?.send({ type: 'go-page', page });
    setDraft(null);
  };

  // Bookmark this place: the page in view and how far down it, labelled `Page N` (DES-0003, Behaviour 1).
  const bookmarkHere = (): void => {
    if (position === null) return;
    const { locator, label } = pdfBookmark(book.content_hash, { page: position.page, offset_y: position.offset_y });
    bookmarks.controller.add(locator, label);
  };

  // Go to: the frame shows the place and reports it as the reader's own move, which saves it as usual.
  const goToBookmark = (locator: ReadingLocator): void => {
    if (locator.format !== 'pdf' || locator.content_version !== book.content_hash) return;
    proxyRef.current?.send({ type: 'go-place', place: { page: locator.position.page, offset_y: locator.position.offset_y } });
    // At narrow widths the sheet covers the pages: close it to show the place.
    if (window.matchMedia('(max-width: 1023px)').matches) {
      setBookmarksOpen(false);
      bookmarksButton.current?.querySelector('button')?.focus();
    }
  };

  // Search: closing it ends the search and takes its mark off the page. At narrow widths the sheet covers the pages, so a result that is shown
  // closes the sheet and leaves the search as it is (the Search button brings it back with its results).
  const closeSearch = (): void => {
    search.close();
    setSearchOpen(false);
  };
  const searchShown = (): void => {
    if (window.matchMedia('(max-width: 1023px)').matches) {
      setSearchOpen(false);
      searchButton.current?.querySelector('button')?.focus();
    }
  };

  const view = describeSave(save, { runtimeStopped: RUNTIME_STOPPED_MESSAGE, sessionExpired: sessionExpiredMessage() });
  const ready = phase === 'ready' && position !== null;
  const percent = position === null ? null : pdfPercent(position.page, position.page_count);

  if (phase === 'failed') {
    return (
      <main className="mx-auto max-w-xl px-4 py-12">
        <Notice title="This book can't be opened" actions={<BackToLibrary />}>
          Readnest could not show this book. Its file may be damaged, or it changed after it was imported.
        </Notice>
      </main>
    );
  }

  return (
    <div className="fixed inset-0 flex flex-col bg-background text-text">
      <header className="relative z-20 shrink-0 border-b border-border bg-background">
        <div className="flex h-14 items-center gap-1 px-2 sm:gap-2 sm:px-4">
          <BackToLibrary />
          <h1 dir="auto" className="min-w-0 flex-1 truncate px-1 text-base font-semibold" title={title}>
            {title}
          </h1>
          <BookDetailsButton bookId={book.id} />
          {hasOutline ? (
            <div ref={contentsButton} className="contents">
              <ToolButton
                label="Contents"
                icon={<ListIcon />}
                pressed={contentsOpen}
                onClick={() => {
                  setContentsOpen(!contentsOpen);
                  setBookmarksOpen(false);
                  setNotesOpen(false);
                  setSearchOpen(false);
                }}
              />
            </div>
          ) : null}
          <div ref={searchButton} className="contents">
            <ToolButton
              label="Search"
              icon={<SearchIcon />}
              pressed={searchOpen}
              onClick={() => {
                if (searchOpen) closeSearch();
                else {
                  setSearchOpen(true);
                  setContentsOpen(false);
                  setBookmarksOpen(false);
                  setNotesOpen(false);
                }
              }}
            />
          </div>
          <span data-write className="contents">
            <ToolButton label="Bookmark this place" icon={<BookmarkPlusIcon />} unavailable={!ready} onClick={bookmarkHere} />
          </span>
          <div ref={bookmarksButton} className="contents">
            <ToolButton
              label="Bookmarks"
              icon={<BookmarkIcon />}
              pressed={bookmarksOpen}
              onClick={() => {
                setBookmarksOpen(!bookmarksOpen);
                setContentsOpen(false);
                setNotesOpen(false);
                setSearchOpen(false);
              }}
            />
          </div>
          {/* A PDF has no highlights in this milestone (ANN-06 is Next): its Notes panel says so (DES-0003, Behaviour 2). */}
          <div ref={notesButton} className="contents">
            <ToolButton
              label="Notes"
              icon={<NotesIcon />}
              pressed={notesOpen}
              onClick={() => {
                setNotesOpen(!notesOpen);
                setContentsOpen(false);
                setBookmarksOpen(false);
                setSearchOpen(false);
              }}
            />
          </div>
        </div>
        {/* The PDF's own tools, a second row so every one keeps its place at 360 px (DESIGN.md P-013). */}
        <div className="flex h-12 items-center gap-1 border-t border-border px-2 sm:gap-2 sm:px-4">
          <div className="flex shrink-0 items-center gap-1.5 text-sm">
            <span className="max-sm:hidden" aria-hidden="true">
              Page
            </span>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Page number"
              autoComplete="off"
              enterKeyHint="go"
              disabled={!ready}
              value={draft ?? (position === null ? '' : String(position.page))}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onPageKey}
              onBlur={() => setDraft(null)}
              className="h-11 w-14 rounded-lg border border-control-border bg-background px-1 text-center text-base text-text disabled:opacity-60"
            />
            <span className="whitespace-nowrap text-text-muted">{position === null ? '' : `of ${position.page_count}`}</span>
          </div>
          <div className="ms-auto flex min-w-0 items-center gap-1 sm:ms-2">
            <ToolButton label="Zoom out" icon={<ZoomOutIcon />} unavailable={!ready || (position?.zoom ?? 0) <= PDF_ZOOM_RANGE.min} onClick={() => zoomTo('out')} />
            <span className="w-12 shrink-0 text-center text-sm text-text-muted max-sm:hidden" aria-live="polite">
              {position === null ? '' : `${Math.round(position.zoom)}%`}
            </span>
            <ToolButton label="Zoom in" icon={<ZoomInIcon />} unavailable={!ready || (position?.zoom ?? 0) >= PDF_ZOOM_RANGE.max} onClick={() => zoomTo('in')} />
            <ToolButton label="Fit width" icon={<FitWidthIcon />} unavailable={!ready} onClick={() => zoomTo('fit-width')} />
            <ToolButton label="Fit page" icon={<FitPageIcon />} unavailable={!ready} onClick={() => zoomTo('fit-page')} />
          </div>
        </div>
        {hasText ? null : (
          <p role="note" className="border-t border-border bg-surface px-4 py-2 text-sm">
            {NO_TEXT_NOTE}
          </p>
        )}
        <SaveFailureBar view={view} onRetry={() => controllerRef.current?.retryNow()} />
      </header>

      {searchOpen ? (
        <SidePanel title="Search" top="top-26" onClose={closeSearch} returnFocus={() => searchButton.current?.querySelector('button')?.focus()}>
          <SearchPanelBody search={search} noText={!opened.capabilities.includes('search')} onShown={searchShown} />
        </SidePanel>
      ) : null}
      {contentsOpen && hasOutline ? (
        <SidePanel title="Contents" top="top-26" onClose={() => setContentsOpen(false)} returnFocus={() => contentsButton.current?.querySelector('button')?.focus()}>
          <ContentsList
            entries={contents}
            onChoose={(entry) => {
              proxyRef.current?.send({ type: 'go-contents', id: entry.id });
              // At narrow widths the sheet covers the pages: close it to show the place.
              if (window.matchMedia('(max-width: 1023px)').matches) setContentsOpen(false);
            }}
          />
        </SidePanel>
      ) : null}

      {bookmarksOpen ? (
        <SidePanel title="Bookmarks" top="top-26" onClose={() => setBookmarksOpen(false)} returnFocus={() => bookmarksButton.current?.querySelector('button')?.focus()}>
          <BookmarksPanelBody bookmarks={bookmarks} onGoTo={goToBookmark} />
        </SidePanel>
      ) : null}
      {notesOpen ? (
        <SidePanel title="Notes" top="top-26" onClose={() => setNotesOpen(false)} returnFocus={() => notesButton.current?.querySelector('button')?.focus()}>
          <PdfNotesNotice />
        </SidePanel>
      ) : null}
      <div data-write className="contents">
        <BookmarkNoticeBar bookmarks={bookmarks} />
      </div>
      <div data-write className="contents">
        <BookmarkDialogs bookmarks={bookmarks} />
      </div>

      <main className="relative min-h-0 flex-1 bg-surface-muted">
        {/* allow-scripts with allow-same-origin: the console's sandbox warning is expected, see the note in epub-reader.tsx. */}
        <iframe
          ref={frameRef}
          title="Book content"
          src={listening ? opened.frame_url : undefined}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
          className="block h-full w-full border-0"
        />
        {phase === 'loading' ? (
          <p role="status" className="absolute inset-x-0 top-8 text-center text-base text-text-muted">
            Opening book…
          </p>
        ) : null}
      </main>

      <footer className="relative z-10 shrink-0 border-t border-border bg-background">
        <div className="flex h-10 items-center gap-3 px-4">
          <div className="min-w-0 flex-1" role="progressbar" aria-label="Reading progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
            <ProgressBar percent={percent ?? 0} />
          </div>
          <span className="shrink-0 text-end text-sm text-text-muted">{percent === null ? '' : `${percent}%`}</span>
          <SaveStatus view={view} />
        </div>
      </footer>
    </div>
  );
}

'use client';
// The reader page: loads the book and shows the reader of its format. TXT renders as text nodes in this document and saves where
// the reader is (DES-0001, Behaviour 5); EPUB and PDF render in the content frame (epub-reader.tsx, pdf-reader.tsx; DES-0002,
// Behaviour 3-5). TXT and EPUB have the Appearance panel (DES-0002, Behaviour 6); a PDF has zoom and fit instead. All three have Bookmark this
// place and the Bookmarks panel (DES-0003, Behaviour 1). TXT also has highlights and the Notes panel (Behaviour 2-4, 10), drawn in this
// document; the PDF reader has the Notes panel's notice only. All three have in-book search (DES-0003, Behaviour 6), which TXT runs in this
// document over its own text.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, BookmarkIcon, BookmarkPlusIcon, CheckIcon, NotesIcon, RefreshIcon, SearchIcon, TextSizeIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import type { BookDetail, BookProgress, OpenedBook, ProgressRecord, ReadingLocator } from '../../lib/contracts.ts';
import { txtLabel, txtLocator } from '../annotations/bookmark-places.ts';
import type { AnnotationItem } from '../annotations/annotation-controller.ts';
import { useHighlightControls } from '../annotations/highlight-controls.tsx';
import { goToOutcome, NARROW_LAYOUT } from '../annotations/go-to-highlight.ts';
import { clearSearchMark, outlineRange, paintSearchMark } from '../annotations/highlight-paint.ts';
import { NotesPanelBody } from '../annotations/notes-panel.tsx';
import { useAnnotations } from '../annotations/use-annotations.ts';
import { useTxtHighlights } from './use-txt-highlights.ts';
import { BookmarkDialogs, BookmarkNoticeBar, BookmarksPanelBody } from '../annotations/bookmarks-panel.tsx';
import { useBookmarks } from '../annotations/use-bookmarks.ts';
import { api, toFailure } from '../api/client.ts';
import { failureMessage, RUNTIME_STOPPED_MESSAGE, sessionExpiredMessage } from '../api/messages.ts';
import { ProgressBar } from '../library/book-card.tsx';
import { READING_THEMES, frameAppearance, txtAppearanceStyle } from './appearance.ts';
import { DeletedBook } from './deleted-book.tsx';
import { EpubReader } from './epub-reader.tsx';
import { PdfReader } from './pdf-reader.tsx';
import { anchorOffset, percentRead, quoteAt, snapOffset, splitParagraphs } from './offsets.ts';
import { AppearanceControls, BackToLibrary, BookDetailsButton, SidePanel, ToolButton } from './reader-panels.tsx';
import { useDeletedBook } from './use-deleted-book.ts';
import { useShownTitle } from './use-shown-title.ts';
import { measureReadingOffset, scrollToOffset } from './reader-dom.ts';
import { ReaderText } from './reader-text.tsx';
import { createSaveController, readPending, type SaveController } from './save-controller.ts';
import { describeSave, initialState, readOnlyInitial, type InitialSave, type SaveState } from './save-machine.ts';
import { usePreferences } from './use-preferences.ts';
import { SearchPanelBody } from '../search/search-panel.tsx';
import { createTxtSearch } from '../search/txt-search.ts';
import { useSearch } from '../search/use-search.ts';
import { txtRangeOver } from './txt-highlights.ts';
import { useDemo } from '../demo/demo-mode.tsx';

type Loaded = { book: BookDetail<BookProgress>; text: string; restoreOffset: number; initial: InitialSave };
type FrameLoaded = { book: BookDetail<BookProgress>; opened: OpenedBook; progress: ProgressRecord<ReadingLocator> };
type LoadState =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string; sessionEnded: boolean; title?: string }
  | ({ kind: 'ready' } & Loaded)
  | ({ kind: 'frame' } & FrameLoaded);

/** The reading line sits this far below the toolbar. */
const LINE_GAP_PX = 16;

function pageStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function ReaderPage({ bookId }: { bookId: string }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // Set once the book has been shown: from then on a 404 about it, or a message from another tab, means it was deleted.
  const [armed, setArmed] = useState(false);
  const deleted = useDeletedBook(bookId, armed);
  // A grant that stopped serving is replaced once (DES-0002, Failure); a second loss shows the failure.
  const reopened = useRef(false);

  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const book = await api.getBook(bookId);
        if (!current) return;
        if (book.format === 'epub' || book.format === 'pdf') {
          const [opened, progress] = await Promise.all([api.openBook(bookId), api.getProgress(bookId)]);
          if (current) {
            setState({ kind: 'frame', book, opened, progress });
            setArmed(true);
          }
          return;
        }
        const [text, progress] = await Promise.all([api.getText(bookId), api.getProgress(bookId)]);
        if (!current) return;
        // An unacknowledged save left by an earlier page of this tab is newer than anything the server holds.
        const pending = readPending(pageStorage(), book.id, book.content_hash);
        const stored = progress.locator !== null && progress.locator.format === 'txt' && progress.locator.content_version === book.content_hash ? progress.locator : null;
        const savedOffset = stored === null ? null : stored.position.text_offset;
        const restoreOffset = pending !== null ? pending.offset : stored === null ? 0 : anchorOffset(text, stored.position.text_offset, stored.quote);
        setState({
          kind: 'ready',
          book,
          text,
          restoreOffset,
          initial: { revision: progress.revision, savedOffset, pending },
        });
        setArmed(true);
      } catch (error) {
        if (!current) return;
        const failure = toFailure(error);
        setState({ kind: 'failed', message: failureMessage(failure), sessionEnded: failure.kind === 'session_expired' });
      }
    })();
    return () => {
      current = false;
    };
  }, [bookId, attempt]);

  const onUnavailable = useCallback(() => {
    if (reopened.current) {
      setState({ kind: 'failed', title: "This book can't be opened", message: 'Readnest stopped serving this book. It may have been removed, or Readnest was restarted.', sessionEnded: false });
      return;
    }
    reopened.current = true;
    setState({ kind: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  if (deleted !== null) return <DeletedBook bookId={bookId} why={deleted} />;
  if (state.kind === 'ready') return <ReaderView key={state.book.id} {...state} />;
  if (state.kind === 'frame') {
    const Reader = state.opened.format === 'pdf' ? PdfReader : EpubReader;
    return <Reader key={state.opened.grant} book={state.book} opened={state.opened} progress={state.progress} onUnavailable={onUnavailable} />;
  }
  return (
    <main className="mx-auto max-w-xl px-4 py-12">
      {state.kind === 'loading' ? (
        <p role="status" className="text-base text-text-muted">
          Opening book…
        </p>
      ) : (
        <Notice
          title={state.sessionEnded ? 'Your session has ended' : (state.title ?? 'This book could not be opened')}
          actions={
            <>
              <button type="button" className={buttonClass.primary} onClick={() => {
                  setState({ kind: 'loading' });
                  setAttempt((n) => n + 1);
                }}>
                <RefreshIcon />
                Try again
              </button>
              <BackToLibrary />
            </>
          }
        >
          {state.message}
        </Notice>
      )}
    </main>
  );
}

function ReaderView({ book, text, restoreOffset, initial }: Loaded) {
  const paragraphs = useMemo(() => splitParagraphs(text), [text]);
  const demo = useDemo();
  const [save, setSave] = useState<SaveState>(() => initialState(demo ? readOnlyInitial(initial) : initial));
  const [percent, setPercent] = useState(() => percentRead(restoreOffset, text.length));
  const articleRef = useRef<HTMLElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const controllerRef = useRef<SaveController | null>(null);
  // Becomes true when the reader scrolls on purpose: until then the position restored on opening is not saved again.
  const moved = useRef(false);
  const restoredY = useRef(0);
  /** The offset at the reading line, last measured (the restored one until the reader moves): an appearance change keeps it. */
  const readingOffset = useRef(restoreOffset);
  const { preferences, change, dark } = usePreferences();
  const [panel, setPanel] = useState<'search' | 'appearance' | 'bookmarks' | 'notes' | null>(null);
  const searchButton = useRef<HTMLDivElement>(null);
  const appearanceButton = useRef<HTMLDivElement>(null);
  const bookmarksButton = useRef<HTMLDivElement>(null);
  const notesButton = useRef<HTMLDivElement>(null);
  const bookmarks = useBookmarks(book.id);
  const annotations = useAnnotations(book.id);
  const appearance = frameAppearance(preferences, dark);
  // A click on a drawn highlight opens its dialog; the hook that draws them is made before the controls that open it.
  const activateRef = useRef<(id: string) => void>(() => undefined);
  const highlights = useTxtHighlights({
    articleRef,
    paragraphs,
    text,
    contentVersion: book.content_hash,
    annotations,
    dark: appearance.colours.canvas === READING_THEMES.dark.canvas,
    onActivate: (id) => activateRef.current(id),
  });
  const controls = useHighlightControls({ annotations, selection: highlights.selection, pageBreak: highlights.pageBreak, clearSelection: highlights.clearSelection, raised: bookmarks.state.notice !== null });
  useEffect(() => {
    activateRef.current = controls.activate;
  }, [controls.activate]);
  // A panel opening takes the highlight actions bar away (it was shown for the entry the Notes sheet closed on).
  const { hideActions } = controls;
  useEffect(() => {
    if (panel !== null) hideActions();
  }, [panel, hideActions]);
  const textStyle = useMemo(() => txtAppearanceStyle(appearance), [appearance.font_size, appearance.font_family, appearance.line_height, appearance.page_width]); // eslint-disable-line react-hooks/exhaustive-deps

  const lineY = useCallback((): number => (headerRef.current?.getBoundingClientRect().bottom ?? 0) + LINE_GAP_PX, []);

  const title = useShownTitle(book);
  useEffect(() => {
    document.title = `${title} — Readnest`;
  }, [title]);

  // Bookmark this place: where the reader is now (the line the save controller measures), with the first words there as its label.
  const bookmarkHere = (): void => {
    const article = articleRef.current;
    const measured =
      moved.current && article !== null && article.isConnected && article.getBoundingClientRect().height > 0
        ? snapOffset(text, measureReadingOffset(article, paragraphs, lineY() + 2, text.length))
        : readingOffset.current;
    bookmarks.controller.add(txtLocator(book.content_hash, text, measured), txtLabel(text, measured));
  };

  // Go to: the bookmarked passage at the reading line; the scroll saves the new position as any move of the reader's does.
  const goToBookmark = (locator: ReadingLocator): void => {
    const article = articleRef.current;
    if (article === null || locator.format !== 'txt' || locator.content_version !== book.content_hash) return;
    scrollToOffset(article, paragraphs, anchorOffset(text, locator.position.text_offset, locator.quote), lineY());
    // At narrow widths the sheet covers the text: close it to show the passage.
    if (window.matchMedia('(max-width: 1023px)').matches) {
      setPanel(null);
      bookmarksButton.current?.querySelector('button')?.focus();
    }
  };

  // In-book search over this text, in this document (DES-0003, Behaviour 6). Showing a result moves the reader to the match and marks it, and is
  // not the reader's own move: the position it leads to is the place the reader now reads (a bookmark made there is there), but nothing is
  // saved for it until the reader moves by themselves (I20).
  const showMatch = useCallback(
    (start: number, end: number): void => {
      const article = articleRef.current;
      const range = article === null ? null : txtRangeOver(article, paragraphs, start, end);
      if (article === null || range === null) return;
      const line = Math.max(lineY(), Math.round(window.innerHeight * 0.33));
      restoredY.current = scrollToOffset(article, paragraphs, start, line) ?? window.scrollY;
      moved.current = false;
      readingOffset.current = snapOffset(text, start);
      setPercent(percentRead(readingOffset.current, text.length, window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2));
      paintSearchMark(document, range);
    },
    [text, paragraphs, lineY],
  );
  const clearMark = useCallback((): void => clearSearchMark(document), []);
  // The refs are read only when a result is shown (an event), never while rendering.
  // eslint-disable-next-line react-hooks/refs
  const search = useSearch(useMemo(() => createTxtSearch({ text, show: showMatch, clearMark }), [text, showMatch, clearMark]));
  const closeSearch = (): void => {
    search.close();
    setPanel(null);
  };
  // At narrow widths the sheet covers the text, so a result that is shown closes the sheet and leaves the search as it is (the Search
  // button brings it back with its results).
  const searchShown = (): void => {
    if (window.matchMedia(NARROW_LAYOUT).matches) {
      setPanel(null);
      searchButton.current?.querySelector('button')?.focus();
    }
  };

  // Notes panel: go to a highlight's passage (where it is drawn, or where it was stored when it has none) and outline it briefly.
  const goToHighlight = (item: AnnotationItem): void => {
    const article = articleRef.current;
    const start = highlights.startOf(item.key);
    if (article === null || start === null) return;
    scrollToOffset(article, paragraphs, start, lineY());
    const range = highlights.rangeOf(item.key);
    if (range !== null) outlineRange(document, range, appearance.colours.link);
    // At narrow widths the sheet covers the text: close it, as Go to of a bookmark does, so that the passage and its outline show, and
    // offer the highlight's actions in the bar at the bottom (Behaviour 2 and 4). A passage not found has nothing to show: it stays in the sheet.
    if (goToOutcome(range !== null, window.matchMedia(NARROW_LAYOUT).matches) === 'close-sheet') {
      setPanel(null);
      controls.showActions(item.key);
    }
  };

  // Scroll to the saved passage once the text is laid out, and again when fonts arrive if the reader has not scrolled yet.
  useLayoutEffect(() => {
    const article = articleRef.current;
    if (article === null) return;
    const restore = (): void => {
      restoredY.current = scrollToOffset(article, paragraphs, restoreOffset, lineY()) ?? window.scrollY;
    };
    restore();
    void document.fonts?.ready.then(() => {
      if (!moved.current) restore();
    });
  }, [paragraphs, restoreOffset, lineY]);

  // A new appearance lays the text out again: put the same passage back at the reading line. This is not the reader's own move,
  // so nothing is saved for it (I13).
  const firstLayout = useRef(true);
  useLayoutEffect(() => {
    if (firstLayout.current) {
      firstLayout.current = false;
      return;
    }
    const article = articleRef.current;
    if (article === null) return;
    restoredY.current = scrollToOffset(article, paragraphs, readingOffset.current, lineY()) ?? window.scrollY;
    moved.current = false;
  }, [textStyle, paragraphs, lineY]);

  useEffect(() => {
    const article = articleRef.current;
    if (article === null) return undefined;
    const controller = createSaveController(
      {
        bookId: book.id,
        contentVersion: book.content_hash,
        storage: pageStorage(),
        now: () => Date.now(),
        setTimer: (callback, ms) => window.setTimeout(callback, ms),
        clearTimer: (handle) => window.clearTimeout(handle as number),
        newOperationId: () => crypto.randomUUID(),
        put: (request, options) => api.putProgress(book.id, request, options),
        onChange: setSave,
        readOnly: demo,
      },
      initial,
    );
    controllerRef.current = controller;

    // Measure where the reader is; report it unless it is still the restored place.
    const update = (): void => {
      // While the page is being replaced the text can be detached or collapsed; rectangles of a detached node are all zero and
      // would read as "below the whole text". Nothing is measured then.
      if (!article.isConnected || article.getBoundingClientRect().height === 0) return;
      if (!moved.current) {
        if (Math.abs(window.scrollY - restoredY.current) < 2) return;
        moved.current = true;
      }
      const raw = measureReadingOffset(article, paragraphs, lineY() + 2, text.length);
      const offset = snapOffset(text, raw);
      readingOffset.current = offset;
      const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      setPercent(percentRead(offset, text.length, atEnd));
      controller.position({ offset, quote: quoteAt(text, offset) });
    };

    let frame = 0;
    const onScroll = (): void => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    const onHide = (): void => {
      update();
      controller.flush();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') onHide();
    };
    // A file dropped on the reader must not make the browser leave the page.
    const stopFileDrop = (event: DragEvent): void => {
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) event.preventDefault();
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('dragover', stopFileDrop);
    window.addEventListener('drop', stopFileDrop);
    return () => {
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('dragover', stopFileDrop);
      window.removeEventListener('drop', stopFileDrop);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      // Leaving the reader (Back, or a new page): send what changed; the answer still clears the pending save.
      controller.flush();
      controller.dispose();
      controllerRef.current = null;
    };
  }, [book.id, book.content_hash, initial, paragraphs, text, lineY, demo]);

  const view = describeSave(save, { runtimeStopped: RUNTIME_STOPPED_MESSAGE, sessionExpired: sessionExpiredMessage() });
  const failing = view.tone === 'danger';

  return (
    <div className="min-h-screen bg-canvas text-text" style={{ backgroundColor: appearance.colours.canvas, color: appearance.colours.text }}>
      {/* Sticky, not fixed: the header takes its own room, so the failure detail bar pushes the text down instead of covering it. */}
      <header ref={headerRef} className="sticky inset-x-0 top-0 z-20 border-b border-border bg-background text-text">
        <div className="flex h-14 items-center gap-1 px-2 sm:gap-3 sm:px-4">
          <BackToLibrary />
          <h1 dir="auto" className="min-w-0 flex-1 truncate text-base font-semibold text-text" title={title}>
            {title}
          </h1>
          <BookDetailsButton bookId={book.id} />
          {book.capabilities?.includes('search') ? (
            <div ref={searchButton} className="contents">
              <ToolButton label="Search" icon={<SearchIcon />} pressed={panel === 'search'} onClick={() => (panel === 'search' ? closeSearch() : setPanel('search'))} />
            </div>
          ) : null}
          <span data-write className="contents">
            <ToolButton label="Bookmark this place" icon={<BookmarkPlusIcon />} onClick={bookmarkHere} />
          </span>
          <div ref={bookmarksButton} className="contents">
            <ToolButton label="Bookmarks" icon={<BookmarkIcon />} pressed={panel === 'bookmarks'} onClick={() => setPanel(panel === 'bookmarks' ? null : 'bookmarks')} />
          </div>
          <div ref={notesButton} className="contents">
            <ToolButton label="Notes" icon={<NotesIcon />} pressed={panel === 'notes'} onClick={() => setPanel(panel === 'notes' ? null : 'notes')} />
          </div>
          <div ref={appearanceButton} className="contents">
            <ToolButton label="Appearance" icon={<TextSizeIcon />} pressed={panel === 'appearance'} onClick={() => setPanel(panel === 'appearance' ? null : 'appearance')} />
          </div>
        </div>
        {failing && view.detail !== null ? (
          <div role="alert" className="border-t border-border bg-surface px-4 py-3 shadow-md">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 flex-1 basis-64 text-base">{view.detail}</p>
              <button type="button" className={buttonClass.secondary} onClick={() => controllerRef.current?.retryNow()}>
                <RefreshIcon />
                Retry now
              </button>
            </div>
          </div>
        ) : null}
      </header>

      {panel === 'search' ? (
        <SidePanel title="Search" onClose={closeSearch} returnFocus={() => searchButton.current?.querySelector('button')?.focus()}>
          <SearchPanelBody search={search} onShown={searchShown} />
        </SidePanel>
      ) : null}
      {panel === 'appearance' ? (
        <SidePanel title="Appearance" onClose={() => setPanel(null)} returnFocus={() => appearanceButton.current?.querySelector('button')?.focus()}>
          <AppearanceControls preferences={preferences} onChange={change} />
        </SidePanel>
      ) : null}
      {panel === 'bookmarks' ? (
        <SidePanel title="Bookmarks" onClose={() => setPanel(null)} returnFocus={() => bookmarksButton.current?.querySelector('button')?.focus()}>
          <BookmarksPanelBody bookmarks={bookmarks} onGoTo={goToBookmark} />
        </SidePanel>
      ) : null}
      {panel === 'notes' ? (
        <SidePanel title="Notes" onClose={() => setPanel(null)} returnFocus={() => notesButton.current?.querySelector('button')?.focus()}>
          <NotesPanelBody annotations={annotations} unresolved={highlights.unresolved} onGoTo={goToHighlight} onEditNote={(item) => controls.editNote(item.key)} />
        </SidePanel>
      ) : null}
      <div data-write className="contents">
        <BookmarkNoticeBar bookmarks={bookmarks} />
        <BookmarkDialogs bookmarks={bookmarks} />
      </div>

      {/* From 1024 px the panel sits beside the text: the column moves aside rather than under it (its width, so its lines, stay). */}
      <main className={`pb-24 pt-10 ${panel !== null ? 'lg:pe-[300px]' : ''}`}>
        <ReaderText articleRef={articleRef} text={text} paragraphs={paragraphs} style={textStyle} />
      </main>
      {/* Room under the text while the Needs attention bar shows (it stands over the bottom of the page), nothing otherwise. */}
      <div aria-hidden="true" style={{ height: controls.room }} />
      {/* After the text, so that Tab from a selection made with the keyboard reaches the highlight bar (Behaviour 10). */}
      <div data-write className="contents">
        {controls.element}
      </div>

      <footer className="fixed inset-x-0 bottom-0 z-10 border-t border-border bg-background text-text">
        <div className="flex h-10 items-center gap-3 px-4">
          <div className="min-w-0 flex-1" role="progressbar" aria-label="Reading progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <ProgressBar percent={percent} />
          </div>
          <span className="shrink-0 text-end text-sm text-text-muted">{percent}%</span>
          <p role="status" className={`flex shrink-0 items-center gap-1.5 text-sm ${failing ? 'font-semibold text-danger' : view.tone === 'success' ? 'text-success' : 'text-text-muted'}`}>
            {view.label === null ? null : failing ? <AlertIcon className="size-4" /> : view.tone === 'success' ? <CheckIcon className="size-4" /> : null}
            <span>{view.label}</span>
          </p>
        </div>
      </footer>
    </div>
  );
}

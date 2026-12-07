'use client';
// The EPUB reader's app side (DES-0002, Behaviour 3, 4 and 6-8; rule 7): the toolbar, the Contents and Appearance panels, the
// progress and save state at the bottom, and one iframe titled "Book content" whose document is the frame page on the content
// origin. The book itself never enters this document: the frame's adapter (adapters/epub.ts) renders it, and the two speak
// only the typed messages of contracts.ts through frame-proxy.ts.
//
// Saving follows DES-0001's save states: a position the frame reports as the reader's own move (`moved`) goes to the save
// controller; one that comes from a change of layout (opening, an appearance or direction change) is not saved (I13).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookmarkIcon, BookmarkPlusIcon, ChevronLeftIcon, ChevronRightIcon, ListIcon, NotesIcon, ReturnIcon, SearchIcon, TextSizeIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import type {
  AppToFrameMessage,
  BookDetail,
  BookProgress,
  DirectionSetting,
  FrameHighlight,
  FramePosition,
  FrameSelection,
  FrameStart,
  FrameToAppMessage,
  OpenedBook,
  ProgressRecord,
  ReaderContentsEntry,
  ReadingLocator,
  TextRange,
} from '../../lib/contracts.ts';
import type { AnnotationItem } from '../annotations/annotation-controller.ts';
import { goToOutcome, NARROW_LAYOUT } from '../annotations/go-to-highlight.ts';
import { useHighlightControls } from '../annotations/highlight-controls.tsx';
import { NotesPanelBody } from '../annotations/notes-panel.tsx';
import { useAnnotations } from '../annotations/use-annotations.ts';
import { epubBookmark } from '../annotations/bookmark-places.ts';
import { BookmarkDialogs, BookmarkNoticeBar, BookmarksPanelBody } from '../annotations/bookmarks-panel.tsx';
import { useBookmarks } from '../annotations/use-bookmarks.ts';
import { api, isApiFailure } from '../api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, sessionExpiredMessage } from '../api/messages.ts';
import { ProgressBar } from '../library/book-card.tsx';
import { createFrameSearch } from '../search/frame-search.ts';
import { SearchPanelBody } from '../search/search-panel.tsx';
import { useSearch } from '../search/use-search.ts';
import { frameAppearance } from './appearance.ts';
import { popPlace, pushPlace } from './back-places.ts';
import { percentOf, startOf } from './epub-position.ts';
import { FootnoteDialog } from './footnote-dialog.tsx';
import { createFrameProxy, type FrameProxy } from './frame-proxy.ts';
import { AppearanceControls, BackToLibrary, BookDetailsButton, ContentsList, SaveFailureBar, SaveStatus, SidePanel, ToolButton } from './reader-panels.tsx';
import { useShownTitle } from './use-shown-title.ts';
import { readPending } from './save-controller.ts';
import { describeSave, epubOrdinal, type InitialSave } from './save-machine.ts';
import { useDemo } from '../demo/demo-mode.tsx';
import { pageStorage, useFrameSave } from './use-frame-save.ts';
import { usePreferences } from './use-preferences.ts';

type Panel = 'contents' | 'search' | 'appearance' | 'bookmarks' | 'notes' | null;

/** How many times a direction save re-sends on a newer revision before giving up (another tab keeps changing it). */
const DIRECTION_CONFLICTS = 3;

export function EpubReader({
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
  const { preferences, loaded, change, dark } = usePreferences();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [contents, setContents] = useState<ReaderContentsEntry[]>([]);
  const [position, setPosition] = useState<FramePosition | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [direction, setDirection] = useState<DirectionSetting>(opened.direction);
  /** The reader's selection in the book, as the frame reports it (DES-0003, Behaviour 2), and the highlights it could not anchor. */
  const [selected, setSelected] = useState<FrameSelection | null>(null);
  const [unresolvedIds, setUnresolvedIds] = useState<ReadonlySet<string>>(new Set());
  /** The note a reference opened, as text (DES-0003, Behaviour 7), and the places internal links left, newest last (Behaviour 8, up to 20). Both belong to this open of the book. */
  const [note, setNote] = useState<string | null>(null);
  const [back, setBack] = useState<FrameStart[]>([]);
  const [initial] = useState<InitialSave & { start: FrameStart | null }>(() => {
    const pending = readPending(pageStorage(), book.id, book.content_hash);
    const epubPending = pending !== null && pending.epub !== undefined ? pending : null;
    return { revision: progress.revision, savedOffset: null, pending: epubPending, start: startOf(book.content_hash, progress.locator, epubPending) };
  });
  const demo = useDemo();
  const { save, controllerRef } = useFrameSave({ bookId: book.id, contentHash: book.content_hash, grant: opened.grant, initial, readOnly: demo });

  const frameRef = useRef<HTMLIFrameElement>(null);
  const proxyRef = useRef<FrameProxy | null>(null);
  const contentsButton = useRef<HTMLDivElement>(null);
  const appearanceButton = useRef<HTMLDivElement>(null);
  const bookmarksButton = useRef<HTMLDivElement>(null);
  const notesButton = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLDivElement>(null);
  const bookmarks = useBookmarks(book.id);
  const annotations = useAnnotations(book.id);
  const activateRef = useRef<(id: string) => void>(() => undefined);
  // In-book search runs in the frame: the app sends the query and which result to mark, and the frame reports the matches (DES-0003, Behaviour 6).
  const sendToFrame = useCallback((message: AppToFrameMessage): void => proxyRef.current?.send(message), []);
  // The ref is read only when a message is sent (an event), never while rendering.
  // eslint-disable-next-line react-hooks/refs
  const search = useSearch(useMemo(() => createFrameSearch(sendToFrame), [sendToFrame]));
  const receiveSearch = search.receive;
  const directionRevision = useRef(0);
  const directionQueue = useRef<Promise<void>>(Promise.resolve());
  const openSent = useRef(false);
  /** The appearance the frame last received (JSON), so the same one is not sent again. */
  const sentAppearance = useRef<string | null>(null);
  // The latest values the frame needs when it asks to open, read from the message handler.
  const appearanceRef = useRef(frameAppearance(preferences, dark));
  const directionRef = useRef(direction);
  useLayoutEffect(() => {
    appearanceRef.current = frameAppearance(preferences, dark);
    directionRef.current = direction;
  }, [preferences, dark, direction]);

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
          sentAppearance.current = JSON.stringify(appearanceRef.current);
          proxyRef.current?.send({ type: 'open', start: initial.start, appearance: appearanceRef.current, direction: directionRef.current });
          return;
        case 'opened':
          setContents(message.contents);
          setPhase('ready');
          return;
        case 'position': {
          setPosition(message.position);
          if (!message.moved) return;
          const { href, progression, total_progression, chapter_index, quote } = message.position;
          controllerRef.current?.position({
            offset: epubOrdinal(chapter_index, progression),
            ...(quote === undefined ? {} : { quote }),
            epub: { href, progression, total_progression },
          });
          return;
        }
        case 'failed':
          if (message.reason === 'unavailable') onUnavailable();
          else setPhase('failed');
          return;
        case 'selection':
          setSelected(message.selection);
          return;
        case 'highlight-activated':
          activateRef.current(message.id);
          return;
        case 'decorations-status':
          setUnresolvedIds(new Set(message.unresolved));
          return;
        case 'search-progress':
        case 'search-done':
          receiveSearch(message);
          return;
        case 'footnote':
          // Nothing moves and nothing is saved: the note is only shown (I20).
          setNote(message.text);
          return;
        case 'internal-link':
          // The frame is moving to a place in the book; the one it leaves is where Back returns to.
          setBack((places) => pushPlace(places, message.from));
          return;
        case 'external-link':
          // The frame never follows a link to another site; the app asks first (rule 7).
          if (window.confirm(`This link leaves Readnest and opens a website in a new tab:\n\n${message.url}\n\nOpen it?`)) {
            window.open(message.url, '_blank', 'noopener,noreferrer');
          }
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
    return () => {
      proxy.dispose();
      proxyRef.current = null;
    };
  }, [onMessage, frameOrigin]);

  // The frame is given its address once the saved preferences are known, so the book opens in them (the proxy already listens).
  const frameSrc = loaded ? opened.frame_url : undefined;

  // An appearance change goes to the frame, which keeps the same passage on screen; nothing is saved for it (I13).
  const appearance = frameAppearance(preferences, dark);
  const appearanceKey = JSON.stringify(appearance);
  useEffect(() => {
    if (phase !== 'ready') return;
    if (sentAppearance.current === null) sentAppearance.current = JSON.stringify(appearanceRef.current);
    if (sentAppearance.current === appearanceKey) return;
    sentAppearance.current = appearanceKey;
    proxyRef.current?.send({ type: 'appearance', appearance: JSON.parse(appearanceKey) });
  }, [appearanceKey, phase]);

  const chooseDirection = (value: DirectionSetting): void => {
    setDirection(value);
    proxyRef.current?.send({ type: 'direction', direction: value });
    // The hosted demo keeps the choice on screen and saves nothing (milestone review at e269d49).
    if (demo) return;
    // The override's revision is not in the open answer: the first change starts from 0 and adopts the revision a 409 reports
    // (T-0011's review, F4). Saves go one after another, so a later choice is never overtaken by an earlier one.
    directionQueue.current = directionQueue.current.then(async () => {
      for (let conflicts = 0; conflicts <= DIRECTION_CONFLICTS; conflicts += 1) {
        try {
          const saved = await api.putDirection(book.id, { operation_id: crypto.randomUUID(), expected_revision: directionRevision.current, direction: value });
          directionRevision.current = saved.revision;
          return;
        } catch (error) {
          if (isApiFailure(error) && error.kind === 'conflict' && error.current !== null) {
            directionRevision.current = error.current.revision;
            continue;
          }
          return;
        }
      }
    });
  };

  // Bookmark this place: where the frame last said the reader is, labelled with the chapter's title (DES-0003, Behaviour 1).
  const bookmarkHere = (): void => {
    if (position === null) return;
    const { locator, label } = epubBookmark(book.content_hash, position);
    bookmarks.controller.add(locator, label);
  };

  // Go to: the frame shows the place and reports it as the reader's own move, which saves it as usual.
  const goToBookmark = (locator: ReadingLocator): void => {
    if (locator.format !== 'epub' || locator.content_version !== book.content_hash) return;
    proxyRef.current?.send({ type: 'go-start', start: { href: locator.position.href, progression: locator.position.progression } });
    // At narrow widths the sheet covers the book: close it to show the place.
    if (window.matchMedia('(max-width: 1023px)').matches) {
      setPanel(null);
      bookmarksButton.current?.querySelector('button')?.focus();
    }
  };

  // The footnote dialog closed: the reference that opened it is in the frame, so the frame is asked to take focus back to it.
  const closeNote = (): void => {
    setNote(null);
    proxyRef.current?.send({ type: 'restore-focus' });
  };

  // Back to where you were: the place before the last internal link, which the frame shows as the reader's own move (it is saved).
  const goBack = (): void => {
    const { place, rest } = popPlace(back);
    if (place === null) return;
    setBack(rest);
    proxyRef.current?.send({ type: 'go-start', start: place });
    // The button goes with the last place: focus stays with the reader, in the book.
    if (rest.length === 0) frameRef.current?.focus();
  };

  // Search: closing it ends the search and takes its mark off the book. At narrow widths the sheet covers the book, so a result that is shown
  // closes the sheet and leaves the search as it is (the Search button brings it back with its results).
  const closeSearch = (): void => {
    search.close();
    setPanel(null);
  };
  const searchShown = (): void => {
    if (window.matchMedia(NARROW_LAYOUT).matches) {
      setPanel(null);
      searchButton.current?.querySelector('button')?.focus();
    }
  };

  // Highlights: the selection as a range of this book, Cancel and the other ways of ending it, and the highlights the frame draws.
  const selection = useMemo<TextRange | null>(
    () => (selected === null ? null : { format: 'epub', schema_version: 1, content_version: book.content_hash, ...selected }),
    [selected, book.content_hash],
  );
  const clearSelection = useCallback((): void => {
    setSelected(null);
    proxyRef.current?.send({ type: 'clear-selection' });
  }, []);
  const controls = useHighlightControls({ annotations, selection, clearSelection, raised: bookmarks.state.notice !== null });
  useEffect(() => {
    activateRef.current = controls.activate;
  }, [controls.activate]);
  // A panel opening takes the highlight actions bar away (it was shown for the entry the Notes sheet closed on).
  const { hideActions } = controls;
  useEffect(() => {
    if (panel !== null) hideActions();
  }, [panel, hideActions]);

  // The frame draws what it is sent (id, colour and place; never a note) and says which ones have no place in the book.
  const sentHighlights = useRef<string | null>(null);
  const highlightList = useMemo<FrameHighlight[]>(
    () =>
      annotations.state.items.flatMap((item) => {
        const record = item.base;
        if (record === null || record.range.format !== 'epub') return [];
        const { href, progression, range, quote } = record.range;
        return [{ id: record.id, color: item.op?.type === 'update' && item.op.color !== undefined ? item.op.color : record.color, href, progression, range, quote }];
      }),
    [annotations.state.items],
  );
  useEffect(() => {
    if (phase !== 'ready') return;
    const key = JSON.stringify(highlightList);
    if (sentHighlights.current === key) return;
    sentHighlights.current = key;
    proxyRef.current?.send({ type: 'decorations', highlights: highlightList });
  }, [highlightList, phase]);
  const unresolved = useMemo(() => new Set(annotations.state.items.filter((item) => item.base !== null && unresolvedIds.has(item.base.id)).map((item) => item.key)), [annotations.state.items, unresolvedIds]);

  // Notes panel: go to a highlight's passage; the frame shows it in the middle of the view and outlines it for a moment.
  const goToHighlight = (item: AnnotationItem): void => {
    const range = item.base?.range;
    if (range === undefined || range.format !== 'epub') return;
    proxyRef.current?.send({ type: 'go-range', target: { href: range.href, progression: range.progression, range: range.range, quote: range.quote } });
    // At narrow widths the sheet covers the book: close it, as Go to of a bookmark does, so that the passage and its outline show, and
    // offer the highlight's actions in the bar at the bottom (Behaviour 2 and 4). A passage not found has nothing to show: it stays in the sheet.
    if (goToOutcome(!unresolved.has(item.key), window.matchMedia(NARROW_LAYOUT).matches) === 'close-sheet') {
      setPanel(null);
      controls.showActions(item.key);
    }
  };

  const view = describeSave(save, { runtimeStopped: RUNTIME_STOPPED_MESSAGE, sessionExpired: sessionExpiredMessage() });
  const percent = position === null ? (initial.start === null ? 0 : null) : percentOf(position.total_progression);
  const atFirst = position === null || position.chapter_index <= 0;
  const atLast = position === null || position.chapter_index >= position.chapter_count - 1;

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
        {/* Below 768 px (DESIGN.md: narrow windows) the tools take a second row, so every one keeps its place at 360 px (P-013); from 768 px they share the row with the title, which takes what they leave. */}
        <div className="flex flex-wrap items-center px-2 md:flex-nowrap md:gap-2 md:px-4">
          <div className="flex h-14 min-w-0 items-center gap-1 max-md:w-full md:flex-1 md:gap-2">
            <BackToLibrary />
            <h1 dir="auto" className="min-w-0 flex-1 truncate px-1 text-base font-semibold" title={title}>
              {title}
            </h1>
            {/* Below 768 px the second row has no room for another tool, so Book details sits by the title; from 768 px it is the first tool. */}
            <div className="contents md:hidden">
              <BookDetailsButton bookId={book.id} />
            </div>
            {/* Below 768 px the tools are a second row of exactly the width of the window, so Back takes the first row; from 768 px it leads the tools. */}
            {back.length > 0 ? (
              <div className="contents md:hidden">
                <ToolButton label="Back to where you were" icon={<ReturnIcon />} onClick={goBack} iconOnly />
              </div>
            ) : null}
          </div>
          <div className="flex h-12 shrink-0 items-center justify-end gap-1 max-md:-mx-2 max-md:w-[calc(100%+1rem)] max-md:justify-between max-md:gap-0 max-md:border-t max-md:border-border md:h-14 md:gap-2">
            {back.length > 0 ? (
              <div className="contents max-md:hidden">
                <ToolButton label="Back to where you were" icon={<ReturnIcon />} onClick={goBack} iconOnly />
              </div>
            ) : null}
            <div className="contents max-md:hidden">
              <BookDetailsButton bookId={book.id} />
            </div>
            <div ref={contentsButton} className="contents">
              <ToolButton wideLabels label="Contents" icon={<ListIcon />} pressed={panel === 'contents'} onClick={() => setPanel(panel === 'contents' ? null : 'contents')} />
            </div>
            {opened.capabilities.includes('search') ? (
              <div ref={searchButton} className="contents">
                <ToolButton wideLabels label="Search" icon={<SearchIcon />} pressed={panel === 'search'} onClick={() => (panel === 'search' ? closeSearch() : setPanel('search'))} />
              </div>
            ) : null}
            <div ref={appearanceButton} className="contents">
              <ToolButton wideLabels label="Appearance" icon={<TextSizeIcon />} pressed={panel === 'appearance'} onClick={() => setPanel(panel === 'appearance' ? null : 'appearance')} />
            </div>
            <span data-write className="contents">
              <ToolButton wideLabels label="Bookmark this place" icon={<BookmarkPlusIcon />} unavailable={phase !== 'ready' || position === null} onClick={bookmarkHere} />
            </span>
            <div ref={bookmarksButton} className="contents">
              <ToolButton wideLabels label="Bookmarks" icon={<BookmarkIcon />} pressed={panel === 'bookmarks'} onClick={() => setPanel(panel === 'bookmarks' ? null : 'bookmarks')} />
            </div>
            <div ref={notesButton} className="contents">
              <ToolButton wideLabels label="Notes" icon={<NotesIcon />} pressed={panel === 'notes'} onClick={() => setPanel(panel === 'notes' ? null : 'notes')} />
            </div>
            <ToolButton wideLabels label="Previous chapter" icon={<ChevronLeftIcon />} unavailable={phase !== 'ready' || atFirst} onClick={() => proxyRef.current?.send({ type: 'go-chapter', step: -1 })} />
            <ToolButton wideLabels label="Next chapter" icon={<ChevronRightIcon />} unavailable={phase !== 'ready' || atLast} onClick={() => proxyRef.current?.send({ type: 'go-chapter', step: 1 })} />
          </div>
        </div>
        <SaveFailureBar view={view} onRetry={() => controllerRef.current?.retryNow()} />
      </header>

      {panel === 'contents' ? (
        <SidePanel title="Contents" top="top-26 md:top-14" onClose={() => setPanel(null)} returnFocus={() => contentsButton.current?.querySelector('button')?.focus()}>
          <ContentsList
            entries={contents}
            onChoose={(entry) => {
              proxyRef.current?.send({ type: 'go-contents', id: entry.id });
              // At narrow widths the sheet covers the book: close it to show the chapter.
              if (window.matchMedia('(max-width: 1023px)').matches) setPanel(null);
            }}
          />
        </SidePanel>
      ) : null}
      {panel === 'search' ? (
        <SidePanel title="Search" top="top-26 md:top-14" onClose={closeSearch} returnFocus={() => searchButton.current?.querySelector('button')?.focus()}>
          <SearchPanelBody search={search} onShown={searchShown} />
        </SidePanel>
      ) : null}
      {panel === 'appearance' ? (
        <SidePanel title="Appearance" top="top-26 md:top-14" onClose={() => setPanel(null)} returnFocus={() => appearanceButton.current?.querySelector('button')?.focus()}>
          <AppearanceControls preferences={preferences} onChange={change} direction={{ value: direction, onChange: chooseDirection }} />
        </SidePanel>
      ) : null}

      {panel === 'bookmarks' ? (
        <SidePanel title="Bookmarks" top="top-26 md:top-14" onClose={() => setPanel(null)} returnFocus={() => bookmarksButton.current?.querySelector('button')?.focus()}>
          <BookmarksPanelBody bookmarks={bookmarks} onGoTo={goToBookmark} />
        </SidePanel>
      ) : null}
      {panel === 'notes' ? (
        <SidePanel title="Notes" top="top-26 md:top-14" onClose={() => setPanel(null)} returnFocus={() => notesButton.current?.querySelector('button')?.focus()}>
          <NotesPanelBody annotations={annotations} unresolved={unresolved} onGoTo={goToHighlight} onEditNote={(item) => controls.editNote(item.key)} />
        </SidePanel>
      ) : null}
      <div data-write className="contents">
        <BookmarkNoticeBar bookmarks={bookmarks} />
      </div>
      <div data-write className="contents">
        <BookmarkDialogs bookmarks={bookmarks} />
      </div>
      {note === null ? null : <FootnoteDialog text={note} onClose={closeNote} returnTo={() => frameRef.current} />}

      <main className="relative min-h-0 flex-1" style={{ backgroundColor: appearance.colours.canvas }}>
        {/* The browser's console warns that a frame with both allow-scripts and allow-same-origin can remove its own sandbox. That
            is expected here: the frame's document is on the content origin (localhost), never the app's (127.0.0.1), so what keeps
            it apart is the origin and the content origin's policy, not the sandbox (DES-0002, Behaviour 3, rules 2 and 6; T-0049).
            Without allow-same-origin the frame's origin would be opaque, and the reader engine in it could not read the book from
            the content origin. */}
        <iframe
          ref={frameRef}
          title="Book content"
          src={frameSrc}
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

      {/* The room the Needs attention bar takes while it shows (it stands over the bottom of the page), nothing otherwise. */}
      <div aria-hidden="true" className="shrink-0" style={{ height: controls.room }} />
      <div data-write className="contents">
        {controls.element}
      </div>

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

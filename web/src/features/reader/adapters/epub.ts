// The EPUB adapter (DES-0002, Behaviour 4 and 6-8; Reader adapters): Readium Navigator 2.10.0 in scroll mode, inside the content
// frame. It reads `publication.json` through the frame's grant, builds the navigator over it, and reports where the reader is.
//
// - Position: Readium's locator (href in the reading order, progression within it) becomes a FramePosition. It is `moved` only
//   after the reader scrolled, pressed a key or chose a place; a change of layout (an appearance change, a restore on opening)
//   reports `moved: false`, which the app does not save (I13).
// - Appearance: Readium's user settings. The passage at the top of the view is noted before the change and put back after it, so
//   the reader stays at the same passage rather than at the same proportion of a chapter whose length changed.
// - Direction: an override adds a stylesheet that sets the root's direction; the navigator is built again at the same place.
// - Links to another site are not followed: Readium hands them to `handleLocator`, which reports them (rule 7).
// - Footnotes and links inside the book are caught before Readium follows them (epub-links.ts): a note reference shows its note, any
//   other link reports the place the reader leaves and then moves; the notes the publication hides stay hidden (bookStyles below).
// - Resource references: Readium gives each content document a `<base>` for its relative URLs, which the content origin's
//   `base-uri 'none'` refuses (DES-0002, rule 6). The fetch client below therefore resolves the references that load a resource
//   (stylesheets, images and their srcset, media, url() in styles) against the document's own URL before Readium reads it, so
//   they load from under the grant (epub-references.ts). The `<base>` itself is kept out of the document (keepOutReadiumBase
//   below), so the refusal is not logged for every chapter (T-0049).
import { EpubNavigator, EpubPreferences, FrameManager, type EpubNavigatorListeners, type IInjectableRule } from '@readium/navigator';
import { HttpFetcher, Locator, LocatorLocations, Manifest, Publication } from '@readium/shared';
import type { DirectionSetting, FrameAppearance, FrameHighlight, FrameHighlightRange, FramePosition, ReaderContentsEntry } from '../../../lib/contracts.ts';
import { READING_THEMES } from '../appearance.ts';
import { isExternalUrl } from '../frame-protocol.ts';
import { asEpubManifest, bookDirection, chapterTitle, directionStylesheet, flattenContents, framePosition, neighbour, readiumPreferences } from './epub-model.ts';
import { createEpubAnnotations, type LiveDocument } from './epub-annotations.ts';
import { classifyLink, createEpubLinks } from './epub-links.ts';
import { createEpubSearch } from './epub-search.ts';
import { isReadiumBase, resolveReferences } from './epub-references.ts';
import { AdapterFailure, type AdapterEvents, type OpenOptions, type OpenResult, type ReaderAdapter, type ReaderTarget } from './types.ts';

/** The elements a passage anchor may be: blocks of text a reader recognises. */
const ANCHOR_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure, table, dt, dd, img';

/** When, after an appearance change, the passage is put back (the content documents apply the new styles asynchronously). */
const RESTORE_AFTER_MS = [60, 250, 600, 1200];

/** Keys that scroll the book (DES-0002, Behaviour 8), and how far: a line, or most of the view. */
const SCROLL_KEYS: Record<string, (height: number) => number> = {
  ArrowDown: () => 48,
  ArrowUp: () => -48,
  PageDown: (h) => h * 0.9,
  PageUp: (h) => -h * 0.9,
  ' ': (h) => h * 0.9,
};

type Anchor = { element: Element; fraction: number; y: number };

/** The class of a resource frame Readium has hidden; frame.css moves it out of view (see parkHiddenFrames). */
const PARKED = 'readnest-parked';
let parking = false;

/**
 * Readium keeps the chapters either side of the current one loaded in hidden frames (visibility: hidden), which still take the
 * same place on screen as the visible one. A hidden frame is also moved out of view, so nothing measures, hits or reads it as
 * if it were on screen; it keeps its size, so its layout is ready. It is moved back just before Readium shows it again, since a
 * frame out of view gets no animation frames or intersections, which showing it waits for. Done once, on Readium's own
 * FrameManager (the reflowable frames; this reader opens no fixed-layout book). These are Readium internals, as is `_cframes`
 * below: on an upgrade, check them (web/test/epub-references.test.ts fails if `hide` or `show` is gone).
 */
function parkHiddenFrames(): void {
  if (parking) return;
  parking = true;
  type Managed = { frame: HTMLIFrameElement; destroyed: boolean };
  const proto = FrameManager.prototype as unknown as { hide(this: Managed): Promise<void>; show(this: Managed, at?: number): Promise<void> };
  const hide = proto.hide;
  const show = proto.show;
  proto.hide = function (this: Managed) {
    const done = hide.call(this);
    void Promise.resolve(done)
      .catch(() => undefined)
      .then(() => {
        if (!this.destroyed && this.frame.style.visibility === 'hidden') this.frame.classList.add(PARKED);
      });
    return done;
  };
  proto.show = function (this: Managed, at?: number) {
    this.frame.classList.remove(PARKED);
    return show.call(this, at);
  };
}

let keepingOutBase = false;

/**
 * Readium's FrameBlobBuilder (not exported) makes each content document with DOMParser, adds a `<base data-readium="true">` with
 * `head.firstChild.before(base)`, and serialises the document into the `blob:` URL its frame loads. In this frame even a DOMParser
 * document is held to the content origin's `base-uri 'none'`, so inserting that `<base>` logs a refusal, and so would removing it
 * afterwards. `before` is therefore wrapped, once, in this frame's window to leave Readium's marked `<base>` out (isReadiumBase);
 * every other node is inserted as before. The `<base>` never took effect, so the documents read the same. A Readium internal: on
 * an upgrade, check it (web/test/epub-references.test.ts fails if FrameBlobBuilder no longer adds it this way).
 */
function keepOutReadiumBase(): void {
  // Without a DOM (the adapter's unit tests run in Node) there is nothing to wrap.
  if (keepingOutBase || typeof Element === 'undefined' || typeof CharacterData === 'undefined') return;
  keepingOutBase = true;
  // `head.firstChild` may be an element or a text node, so both kinds of child node are wrapped.
  for (const proto of [Element.prototype, CharacterData.prototype] as ChildNode[]) {
    const before = proto.before;
    proto.before = function (this: ChildNode, ...nodes: (Node | string)[]): void {
      before.apply(this, nodes.filter((node) => !isReadiumBase(node)));
    };
  }
}

/**
 * The navigator's fetch: content documents come back with their resource references resolved (see the note at the top). A 404
 * means the grant no longer serves (DES-0002, rule 4: a removed book, a revoked session, a restart), which `onGone` reports.
 */
function resolvingFetch(onGone: () => void) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await fetch(input, { ...init, credentials: 'omit' });
    if (response.status === 404) onGone();
    const type = response.headers.get('Content-Type') ?? '';
    if (!response.ok || (init?.method ?? 'GET') !== 'GET' || !/html/i.test(type)) return response;
    const text = await response.text();
    return new Response(resolveReferences(text, type, response.url), { status: response.status, headers: { 'Content-Type': type } });
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createEpubAdapter({ container, baseUrl, events }: { container: HTMLElement; baseUrl: string; events: AdapterEvents }): ReaderAdapter {
  parkHiddenFrames();
  keepOutReadiumBase();
  let manifestJson: unknown = null;
  let readingOrder: string[] = [];
  let contents: ReaderContentsEntry[] = [];
  let contentHrefs = new Map<string, string>();
  let readium: EpubNavigator | null = null;
  let appearance: FrameAppearance | null = null;
  let direction: DirectionSetting = 'book';
  let current: FramePosition | null = null;
  /** True once the reader moved since the last change of layout: until then a position is not the reader's own. */
  let moved = false;
  let disposed = false;
  const watched = new WeakSet<Document>();

  /** The content documents on screen with their hrefs: the navigator's current frames, in the order of its viewport. */
  const liveDocuments = (): LiveDocument[] => {
    const nav = readium;
    if (nav === null) return [];
    try {
      const order = nav.viewport.readingOrder;
      return nav._cframes.flatMap((frame, index) => {
        const win = frame?.iframe.contentWindow ?? null;
        const href = order[index];
        return win === null || href === undefined || win.document === null ? [] : [{ href, win }];
      });
    } catch {
      return []; // a frame being destroyed
    }
  };

  const annotations = createEpubAnnotations({
    live: liveDocuments,
    urlOf: (href) => new URL(href, baseUrl).href,
    dark: () => appearance?.colours.canvas === READING_THEMES.dark.canvas,
    outline: () => appearance?.colours.link ?? '#166534',
    events: { selection: events.selection, activated: events.highlightActivated, status: events.decorationsStatus },
  });

  // Footnotes and links inside the book. `follow` and `current` are read when a link is activated, never while this is set up.
  const links = createEpubLinks({
    live: liveDocuments,
    baseUrl,
    readingOrder: () => readingOrder,
    position: () => (current === null ? null : { href: current.href, progression: current.progression }),
    follow: (href, fragment) => go((nav) => linkLocator(nav, href, 0, fragment)),
    events: { footnote: events.footnote, internalLink: events.internalLink, externalLink: events.externalLink },
  });

  const contentWindow = (): Window | null => {
    const frame = readium?._cframes.find((candidate) => candidate !== undefined);
    return frame?.iframe.contentWindow ?? null;
  };

  const scroller = (win: Window): HTMLElement | null => win.document.scrollingElement as HTMLElement | null;

  const quoteFrom = (win: Window | null): string | undefined => {
    const anchor = win === null ? null : findAnchor(win);
    return anchor?.element.textContent ?? undefined;
  };

  const report = (locator: Locator): void => {
    watchAll();
    const progression = locator.locations?.progression ?? 0;
    const href = locator.href.split('#')[0];
    const position = framePosition(readingOrder, href, progression, quoteFrom(contentWindow()), chapterTitle(readingOrder, contents, contentHrefs, href));
    if (position === null) return;
    current = position;
    events.position(position, moved);
  };

  const userMoved = (): void => {
    moved = true;
  };

  /**
   * Notes the reader's own input in a content document (wheel, keys, touch, pointer), once per document. Keyed by the document,
   * not the window: a frame Readium reuses keeps its window object but gets a new document, which loses the listeners.
   */
  const watch = (win: Window | null): void => {
    const doc = win?.document;
    if (win === null || doc === undefined || watched.has(doc)) return;
    watched.add(doc);
    annotations.attach(win);
    links.attach(win);
    for (const type of ['wheel', 'keydown', 'touchmove', 'pointerdown'] as const) doc.addEventListener(type, userMoved, { passive: true, capture: true });
  };

  const watchAll = (): void => {
    for (const frame of readium?._cframes ?? []) {
      try {
        watch(frame?.iframe.contentWindow ?? null);
      } catch {
        // a frame being destroyed
      }
    }
  };

  // The frame document itself: keys pressed while it has focus scroll the book (Behaviour 8).
  const onFrameKey = (event: KeyboardEvent): void => {
    const distance = SCROLL_KEYS[event.key];
    if (distance === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const win = contentWindow();
    if (win === null || event.target !== document.body) return;
    const element = scroller(win);
    if (element === null) return;
    event.preventDefault();
    moved = true;
    element.scrollTop += (event.shiftKey && event.key === ' ' ? -1 : 1) * distance(win.innerHeight);
  };
  document.addEventListener('keydown', onFrameKey);

  // Readium calls every listener it knows without checking, so each one is given; only these few matter here.
  const listeners: EpubNavigatorListeners = {
    frameLoaded: (win) => {
      watch(win);
      annotations.refresh();
    },
    positionChanged: (locator) => {
      report(locator);
      annotations.refresh();
    },
    handleLocator: (locator) => {
      // Only links outside the publication reach here; one to another site is reported, never followed (rule 7).
      if (isExternalUrl(locator.href)) events.externalLink(locator.href);
      return true;
    },
    timelineItemChanged: () => undefined,
    tap: () => false,
    click: () => false,
    zoom: () => undefined,
    miscPointer: () => undefined,
    // Readium also reports its own scrolling here; the reader's input is noted by `watch` instead.
    scroll: () => undefined,
    customEvent: () => undefined,
    // The selection is read from the content documents' own ranges (epub-annotations.ts): this one has no range and no clear.
    textSelected: () => undefined,
    contentProtection: () => undefined,
    contextMenu: () => undefined,
    peripheral: () => undefined,
  };


  /**
   * The notes a publication hides stay hidden (DES-0003, Behaviour 7): an `aside` that is an `epub:type` footnote, endnote or rearnote,
   * or a `role` doc-footnote or doc-endnote. Readium CSS does not hide them. The `epub` namespace matches a document parsed as XML, and
   * the literal attribute name one parsed as HTML. The same sheet draws the focus ring of a link to another site, which epub-links.ts
   * makes reachable by Tab (the book's own styles cannot take it away).
   */
  function bookStyles(): IInjectableRule[] {
    const kinds = ['footnote', 'endnote', 'rearnote'].flatMap((kind) => [`aside[epub|type~="${kind}"]`, `aside[epub\\:type~="${kind}"]`]);
    const roles = ['doc-footnote', 'doc-endnote'].map((role) => `aside[role~="${role}"]`);
    const focus = 'a[data-external-href]:focus-visible { outline: 3px solid currentColor !important; outline-offset: 2px !important; border-radius: 2px; }';
    const css = `@namespace epub url(http://www.idpf.org/2007/ops); ${[...kinds, ...roles].join(', ')} { display: none !important; } ${focus}`;
    return [{ resources: [/.*/], append: [{ id: 'readnest-hidden-notes', as: 'link', rel: 'stylesheet', target: 'head', blob: new Blob([css], { type: 'text/css' }) }] }];
  }

  function directionRules(setting: DirectionSetting): IInjectableRule[] {
    const css = directionStylesheet(setting);
    if (css === null) return [];
    return [{ resources: [/.*/], append: [{ id: 'readnest-direction', as: 'link', rel: 'stylesheet', target: 'head', blob: new Blob([css], { type: 'text/css' }) }] }];
  }

  async function build(start: { href: string; progression: number } | null): Promise<void> {
    if (appearance === null) throw new AdapterFailure('failed');
    const manifest = Manifest.deserialize(asEpubManifest(manifestJson));
    if (manifest === undefined) throw new AdapterFailure('failed');
    manifest.setSelfLink(`${baseUrl}publication.json`);
    const publication = new Publication({ manifest, fetcher: new HttpFetcher(resolvingFetch(() => events.unavailable()), baseUrl) });
    readingOrder = publication.readingOrder.items.map((link) => link.href);
    if (readingOrder.length === 0) throw new AdapterFailure('failed');
    // One position per resource of the reading order: the manifest has no position list.
    const positions = publication.readingOrder.items.map(
      (link, index) =>
        new Locator({
          href: link.href,
          type: link.type ?? 'application/xhtml+xml',
          title: link.title,
          locations: new LocatorLocations({ progression: 0, position: index + 1, totalProgression: index / readingOrder.length }),
        }),
    );
    const startAt = start !== null && readingOrder.includes(start.href) ? start : null;
    const initial =
      startAt === null
        ? undefined
        : new Locator({
            href: startAt.href,
            type: publication.readingOrder.findWithHref(startAt.href)?.type ?? 'application/xhtml+xml',
            // Readium finds the frame to show by the position number (1-based index in the reading order).
            locations: new LocatorLocations({ progression: startAt.progression, position: readingOrder.indexOf(startAt.href) + 1 }),
          });
    container.replaceChildren();
    const next = new EpubNavigator(container, publication, listeners, positions, initial, {
      preferences: readiumPreferences(appearance),
      defaults: {},
      injectables: { rules: [...bookStyles(), ...directionRules(direction)], allowedDomains: [] },
    });
    readium = next;
    await next.load();
  }

  function findAnchor(win: Window): Anchor | null {
    const body = win.document.body;
    if (body === null) return null;
    for (const element of body.querySelectorAll(ANCHOR_SELECTOR)) {
      const rect = element.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= 0) continue;
      if (rect.top >= win.innerHeight) break;
      const fraction = rect.top < 0 ? -rect.top / rect.height : 0;
      return { element, fraction, y: Math.max(0, rect.top) };
    }
    return null;
  }

  function putBack(win: Window, anchor: Anchor): void {
    const element = scroller(win);
    if (element === null || !anchor.element.isConnected) return;
    const rect = anchor.element.getBoundingClientRect();
    const delta = rect.top + anchor.fraction * rect.height - anchor.y;
    if (Math.abs(delta) >= 1) element.scrollTop += delta;
  }

  /**
   * Readium Navigator 2.10.0 (EpubNavigator.loadLocator) goes to a progression only when it is above 0 (`hasProgression = progression
   * && progression > 0`): for a locator with no fragment and no progression it reports success and does nothing, because a chapter it
   * has just loaded is at its start. A chapter that is already on screen is not. So a link to the whole chapter, `href="#"`, Contents
   * choosing the chapter the reader is in, a bookmark or Back at the very top, and Back to a chapter's start left the reader where it
   * was. After a move that names a chapter's start the start is therefore made true here, in the document on screen; Readium reports
   * the place from that document's own scroll, saved or not as the move was (I20).
   */
  const namesStart = (locator: Locator): boolean =>
    locator.locations.fragments.length === 0 && locator.text?.highlight === undefined && !((locator.locations.progression ?? 0) > 0);

  const showStart = (nav: EpubNavigator): void => {
    try {
      const win = readium === nav ? contentWindow() : null;
      const element = win === null ? null : scroller(win);
      if (element !== null && element.scrollTop > 0) element.scrollTop = 0;
    } catch {
      // a frame being destroyed
    }
  };

  /** Readium's `go`, answered once Readium has moved and, for the start of a chapter, the reader is at that start. */
  const reach = (nav: EpubNavigator, locator: Locator): Promise<boolean> =>
    new Promise((resolve) =>
      nav.go(locator, false, (ok: boolean) => {
        if (ok && namesStart(locator)) showStart(nav);
        resolve(ok);
      }),
    );

  // Readium answers `go` with false, and does nothing, while an earlier move is still settling (a link followed and Back pressed in
  // quick succession). The reader's moves therefore go one after another, and one Readium turned away is tried again shortly.
  let moves: Promise<void> = Promise.resolve();
  const GO_ATTEMPTS = 20;
  const GO_RETRY_MS = 100;
  const GO_GIVE_UP_MS = 15_000;

  // `quiet` is a move the reader did not make (a search result shown): the position Readium reports for it is not saved (I20). `superseded`
  // says a later move of that kind has been asked for, so this one is not made at all: the latest choice is where the reader ends.
  const go = (locatorOf: (nav: EpubNavigator) => Locator | null, quiet = false, superseded: () => boolean = () => false): Promise<void> => {
    const move = moves.then(async () => {
      for (let attempt = 0; attempt < GO_ATTEMPTS; attempt += 1) {
        const nav = readium;
        const locator = nav === null ? null : locatorOf(nav);
        if (nav === null || locator === null || disposed || superseded()) return;
        moved = !quiet;
        // A move that never reports (Readium threw while loading the chapter) must not hold up the ones after it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const giveUp = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), GO_GIVE_UP_MS);
        });
        const done = await Promise.race([reach(nav, locator), giveUp]).finally(() => clearTimeout(timer));
        if (done) return;
        await wait(GO_RETRY_MS);
      }
    });
    moves = move.catch(() => undefined);
    return move;
  };

  const linkLocator = (nav: EpubNavigator, href: string, progression = 0, target?: string): Locator | null => {
    const [path, inHref] = href.split('#');
    const fragment = target ?? inHref;
    const link = nav.publication.readingOrder.findWithHref(path);
    if (link === undefined) return null;
    const position = readingOrder.indexOf(link.href) + 1;
    return new Locator({
      href: link.href,
      type: link.type ?? 'application/xhtml+xml',
      locations: new LocatorLocations(fragment ? { fragments: [fragment], progression, position } : { progression, position }),
    });
  };

  /** Goes to a place without the reader having moved: the position Readium reports for it is not the reader's own, so it is not saved (I20). */
  let quietMoves = 0;
  const goQuietly = (href: string, progression: number): Promise<void> => {
    quietMoves += 1;
    const mine = quietMoves;
    return go((nav) => linkLocator(nav, href, progression), true, () => mine !== quietMoves);
  };

  const search = createEpubSearch({
    readingOrder: () => readingOrder,
    titleOf: (href) => chapterTitle(readingOrder, contents, contentHrefs, href) ?? '',
    urlOf: (href) => new URL(href, baseUrl).href,
    linkTarget: (raw, from) => {
      const kind = classifyLink(raw, new URL(from, baseUrl).href, baseUrl, readingOrder);
      return kind.kind === 'internal' ? { href: kind.href, fragment: kind.fragment } : null;
    },
    live: liveDocuments,
    goQuietly,
    unavailable: () => events.unavailable(),
    events: { progress: events.searchProgress, done: events.searchDone },
  });

  return {
    capabilities: ['toc', 'text_settings', 'search'],

    async open(options: OpenOptions): Promise<OpenResult> {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}publication.json`, { cache: 'no-store', credentials: 'omit' });
      } catch {
        throw new AdapterFailure('failed');
      }
      if (response.status === 404) throw new AdapterFailure('unavailable');
      if (!response.ok) throw new AdapterFailure('failed');
      try {
        manifestJson = await response.json();
      } catch {
        throw new AdapterFailure('failed');
      }
      const flat = flattenContents((manifestJson as { toc?: unknown } | null)?.toc);
      contents = flat.entries;
      contentHrefs = flat.hrefs;
      appearance = options.appearance;
      direction = options.direction;
      document.body.style.backgroundColor = appearance.colours.canvas;
      try {
        await build(options.start);
      } catch (error) {
        throw error instanceof AdapterFailure ? error : new AdapterFailure('failed');
      }
      const effective = readium?.publication.metadata.effectiveReadingProgression;
      return { contents, bookDirection: effective === 'rtl' ? 'rtl' : bookDirection(manifestJson) };
    },

    contents: () => contents,

    async navigate(target: ReaderTarget): Promise<void> {
      if (target.kind === 'contents') {
        const href = contentHrefs.get(target.id);
        if (href !== undefined) await go((nav) => linkLocator(nav, href));
        return;
      }
      if (target.kind === 'place') {
        await go((nav) => linkLocator(nav, target.href, Math.min(1, Math.max(0, target.progression))));
        return;
      }
      const here = current?.href ?? readingOrder[0];
      const href = here === undefined ? null : neighbour(readingOrder, here, target.step);
      if (href !== null) await go((nav) => linkLocator(nav, href));
    },

    currentLocator: () => current,

    async applyPreferences(next: FrameAppearance): Promise<void> {
      appearance = next;
      document.body.style.backgroundColor = next.colours.canvas;
      annotations.redraw();
      const nav = readium;
      if (nav === null) return;
      moved = false;
      const win = contentWindow();
      const anchor = win === null ? null : findAnchor(win);
      await nav.submitPreferences(new EpubPreferences(readiumPreferences(next)));
      if (win === null || anchor === null) return;
      for (let i = 0; i < RESTORE_AFTER_MS.length; i += 1) {
        await wait(RESTORE_AFTER_MS[i] - (RESTORE_AFTER_MS[i - 1] ?? 0));
        if (disposed || moved || readium !== nav) return;
        putBack(win, anchor);
      }
    },

    async setDirection(next: DirectionSetting): Promise<void> {
      if (next === direction || readium === null) return;
      direction = next;
      const at = current === null ? null : { href: current.href, progression: current.progression };
      const previous = readium;
      readium = null;
      await previous.destroy().catch(() => undefined);
      moved = false;
      await build(at);
    },

    setHighlights: (list: FrameHighlight[]) => annotations.setHighlights(list),

    clearSelection: () => annotations.clearSelection(),

    restoreFocus: () => links.restoreFocus(),

    // A new search or a cancel ends a result move that still waits for Readium (a later quiet move does the same); the reader's own moves stay.
    search: (id, query) => {
      quietMoves += 1;
      search.start(id, query);
    },

    cancelSearch: (id) => {
      quietMoves += 1;
      search.cancel(id);
    },

    markSearch: (id, index) => search.mark(id, index),

    async showRange(target: FrameHighlightRange): Promise<void> {
      await go((nav) => linkLocator(nav, target.href, Math.min(1, Math.max(0, target.progression))));
      await annotations.show(target);
    },

    async dispose(): Promise<void> {
      disposed = true;
      search.dispose();
      annotations.dispose();
      links.dispose();
      document.removeEventListener('keydown', onFrameKey);
      const nav = readium;
      readium = null;
      await nav?.destroy().catch(() => undefined);
    },
  };
}

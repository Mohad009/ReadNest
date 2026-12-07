// Highlights in the EPUB frame (DES-0003, Behaviour 2-5 and 10, I19), built on DOM ranges in the content documents the navigator opens
// (they are same-origin with the frame, as the rest of adapters/epub.ts relies on). Readium Navigator 2.10.0's `textSelected` and
// `applyDecorations` are not used: see the T-0018 finding on the pull request (`textSelected` has no range, no clear and no keyboard
// selection; `applyDecorations` anchors a quote by fuzzy search, tints and blends the colour, and cannot show dark text on it).
//
// - Selection: a `selectionchange` in a content document becomes a FrameSelection (href, offsets in the resource's text, quote with
//   prefix and suffix), or null when it is cleared. Escape clears it.
// - Drawing: each highlight the app sends is re-anchored (anchoring.ts, steps 1 to 3) against the resource's text, and drawn with the
//   CSS Custom Highlight API (highlight-paint.ts) in the documents on screen. One that cannot be anchored is drawn nowhere and is
//   reported as unresolved, also when its chapter is not on screen (its text is fetched through the grant and read, not shown).
// - Activation: a click on a drawn highlight reports its id.
// - Go to: the passage is scrolled to the middle of the view and outlined for a moment.
import type { AnnotationColor, FrameHighlight, FrameHighlightRange, FrameSelection } from '../../../lib/contracts.ts';
import { resolveRange, quoteFor, trimSelection } from '../../annotations/anchoring.ts';
import { readResourceText } from './epub-resource-text.ts';
import { createSelectionTracker } from './selection-tracker.ts';
import { indexText, offsetOfPoint, rangeOver, type TextIndex } from '../../annotations/dom-text.ts';
import { clearHighlights, highlightAt, outlineRange, paintHighlights, type DrawnHighlight } from '../../annotations/highlight-paint.ts';

/** A content document on screen and the href of its resource in the reading order. */
export type LiveDocument = { href: string; win: Window };

export type AnnotationHost = {
  /** The documents on screen now, each with its href. */
  live(): LiveDocument[];
  /** The URL of a resource of the reading order, under the grant. */
  urlOf(href: string): string;
  /** Whether the reading theme is dark (highlights then take dark text). */
  dark(): boolean;
  /** The colour of the outline shown around a passage that was gone to. */
  outline(): string;
  events: {
    selection(selection: FrameSelection | null): void;
    activated(id: string): void;
    /** The ids that could not be anchored, whenever that set changes. */
    status(unresolved: string[]): void;
  };
};

export interface EpubAnnotations {
  /** Starts listening in a content document (selection, Escape, click); once per document. */
  attach(win: Window): void;
  /** The book's highlights, replacing the last list. */
  setHighlights(highlights: FrameHighlight[]): void;
  /** The documents on screen may have changed (a chapter loaded, the reader moved): draw in any that is not drawn yet. */
  refresh(): void;
  /** The theme or the layout changed: draw everywhere again. */
  redraw(): void;
  clearSelection(): void;
  /** After the navigator moved to the passage's chapter: scroll the passage to the middle and outline it. */
  show(target: FrameHighlightRange): Promise<void>;
  dispose(): void;
}

const SELECTION_DELAY_MS = 120;
/** After a change the documents are looked at again a few times, since a content document may still be laying out. */
const SETTLE_MS = [0, 250, 900];

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Drawn = DrawnHighlight;

export function createEpubAnnotations(host: AnnotationHost): EpubAnnotations {
  let highlights: FrameHighlight[] = [];
  let generation = 0;
  let disposed = false;
  const selection = createSelectionTracker(host.events.selection);
  let lastStatus: string | null = null;
  const attached = new WeakSet<Document>();
  const indexes = new WeakMap<Document, { body: HTMLElement; index: TextIndex }>();
  const drawn = new WeakMap<Document, Drawn[]>();
  const fetched = new Map<string, Promise<string | null>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const indexOf = (doc: Document): TextIndex | null => {
    const body = doc.body;
    if (body === null || doc.readyState !== 'complete') return null;
    const have = indexes.get(doc);
    if (have !== undefined && have.body === body) return have.index;
    const index = indexText(body);
    indexes.set(doc, { body, index });
    return index;
  };

  const hrefOf = (doc: Document): string | null => host.live().find((entry) => entry.win.document === doc)?.href ?? null;

  /** The text of a resource that is not on screen: fetched from the grant and read as the navigator reads it, never shown. */
  const textOf = (href: string): Promise<string | null> => {
    const have = fetched.get(href);
    if (have !== undefined) return have;
    const loading = readResourceText(host.urlOf(href)).then((result) => (result.status === 'ok' ? result.text : null));
    fetched.set(href, loading);
    // A resource that could not be read is asked for again on a later pass.
    void loading.then((text) => {
      if (text === null && fetched.get(href) === loading) fetched.delete(href);
    });
    return loading;
  };

  /** Anchors every highlight, draws those on screen, and reports the ones that have no place in the book. */
  async function sync(): Promise<void> {
    const mine = ++generation;
    const live = host.live();
    const byHref = new Map<string, FrameHighlight[]>();
    for (const highlight of highlights) byHref.set(highlight.href, [...(byHref.get(highlight.href) ?? []), highlight]);
    const unresolved = new Set<string>();
    const toDraw = new Map<Document, { index: TextIndex; places: { highlight: FrameHighlight; start: number; end: number }[] }>();
    for (const [href, list] of byHref) {
      const onScreen = live.find((entry) => entry.href === href);
      const index = onScreen === undefined ? null : indexOf(onScreen.win.document);
      const text = index !== null ? index.text : await textOf(href);
      if (mine !== generation || disposed) return;
      if (text === null) continue;
      for (const highlight of list) {
        const found = resolveRange(text, highlight.range, highlight.quote);
        if (found === null) unresolved.add(highlight.id);
        else if (index !== null && onScreen !== undefined) {
          const doc = onScreen.win.document;
          const entry = toDraw.get(doc) ?? { index, places: [] };
          entry.places.push({ highlight, start: found.start, end: found.end });
          toDraw.set(doc, entry);
        }
      }
    }
    if (mine !== generation || disposed) return;
    const dark = host.dark();
    for (const entry of live) {
      const doc = entry.win.document;
      if (doc.body === null) continue;
      const planned = toDraw.get(doc);
      const ranges: Partial<Record<AnnotationColor, Range[]>> = {};
      const list: Drawn[] = [];
      for (const place of planned?.places ?? []) {
        const range = rangeOver(doc, planned!.index, place.start, place.end);
        if (range === null) continue;
        (ranges[place.highlight.color] ??= []).push(range);
        list.push({ id: place.highlight.id, range });
      }
      if (planned === undefined && indexOf(doc) === null) continue; // not ready yet: drawn on a later pass
      drawn.set(doc, list);
      paintHighlights(doc, ranges, dark);
    }
    const key = [...unresolved].sort().join(',');
    if (key !== lastStatus) {
      lastStatus = key;
      host.events.status([...unresolved]);
    }
  }

  const settle = (): void => {
    for (const delay of SETTLE_MS) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!disposed) void sync();
      }, delay);
      timers.add(timer);
    }
  };

  // ---- selection ----------------------------------------------------------------------------------------------------------

  function readSelection(doc: Document): FrameSelection | null {
    const picked = doc.getSelection();
    if (picked === null || picked.rangeCount === 0 || picked.isCollapsed || doc.body === null) return null;
    const range = picked.getRangeAt(0);
    if (!doc.body.contains(range.startContainer) || !doc.body.contains(range.endContainer)) return null;
    const index = indexOf(doc);
    const href = hrefOf(doc);
    if (index === null || href === null) return null;
    const placed = trimSelection(index.text, offsetOfPoint(doc.body, range.startContainer, range.startOffset), offsetOfPoint(doc.body, range.endContainer, range.endOffset));
    if (placed === null) return null;
    return { href, progression: Math.min(1, Math.max(0, placed.start / Math.max(1, index.text.length))), range: placed, quote: quoteFor(index.text, placed.start, placed.end) };
  }

  const onSelectionChange = (doc: Document): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!disposed) selection.report(readSelection(doc), doc);
      }, SELECTION_DELAY_MS);
    };
  };

  function onClick(doc: Document, event: MouseEvent): void {
    const list = drawn.get(doc);
    if (list === undefined || list.length === 0 || doc.getSelection()?.isCollapsed === false) return;
    const target = event.target as Partial<Element> | null;
    if (typeof target?.closest === 'function' && target.closest('a[href], button, input, textarea, select, [role="button"]') !== null) return;
    const id = highlightAt(doc, list, event.clientX, event.clientY);
    if (id !== null) host.events.activated(id);
  }

  return {
    attach(win) {
      const doc = win.document;
      if (attached.has(doc)) return;
      attached.add(doc);
      doc.addEventListener('selectionchange', onSelectionChange(doc));
      doc.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && doc.getSelection()?.isCollapsed === false) doc.getSelection()?.removeAllRanges();
      });
      doc.addEventListener('click', (event) => onClick(doc, event));
    },

    setHighlights(next) {
      highlights = next;
      lastStatus = null;
      settle();
    },

    refresh() {
      // A selection in a chapter that has left the screen (a far jump removes its frame) is gone: the bar must not outlive it.
      selection.keepLive(host.live().map((entry) => entry.win.document));
      if (highlights.length > 0 && host.live().some((entry) => !drawn.has(entry.win.document))) settle();
    },

    redraw: settle,

    clearSelection() {
      for (const entry of host.live()) entry.win.document.getSelection()?.removeAllRanges();
      selection.cleared();
    },

    async show(target) {
      for (let waited = 0; waited < 5000 && !disposed; waited += 100) {
        const entry = host.live().find((candidate) => candidate.href === target.href);
        const doc = entry?.win.document;
        const index = doc === undefined ? null : indexOf(doc);
        if (entry !== undefined && doc !== undefined && index !== null) {
          const found = resolveRange(index.text, target.range, target.quote);
          const range = found === null ? null : rangeOver(doc, index, found.start, found.end);
          if (range === null) return;
          const scroller = doc.scrollingElement;
          for (let pass = 0; pass < 3 && scroller !== null; pass += 1) {
            const rect = range.getBoundingClientRect();
            const delta = rect.top + rect.height / 2 - entry.win.innerHeight / 2;
            if (Math.abs(delta) < 4) break;
            scroller.scrollTop += delta;
            await wait(80);
          }
          outlineRange(doc, range, host.outline());
          return;
        }
        await wait(100);
      }
    },

    dispose() {
      disposed = true;
      generation += 1;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const entry of host.live()) clearHighlights(entry.win.document);
    },
  };
}

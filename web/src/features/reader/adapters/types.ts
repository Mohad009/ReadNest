// The reader adapter contract (DES-0002, Reader adapters; ARCHITECTURE.md, Reader adapter contract): one typed interface for
// open, dispose, contents, navigate, current locator, apply preferences and capabilities. The EPUB adapter (epub.ts) runs
// inside the content frame; the app holds a proxy that speaks the message protocol (../frame-proxy.ts). Bookmarks, selections and
// in-book search are DES-0003's. The PDF adapter (pdf.ts, PdfReaderAdapter) is the same contract for a PDF, with zoom in place of the
// appearance preferences.
import type {
  DirectionSetting,
  FrameAppearance,
  FrameHighlight,
  FrameHighlightRange,
  FramePosition,
  FrameSelection,
  FrameStart,
  ReaderCapability,
  ReaderContentsEntry,
  SearchDone,
  SearchProgress,
} from '../../../lib/contracts.ts';

/** Where `navigate` goes: a contents entry, the next or previous chapter, or a saved place (a bookmark: href and progression). */
export type ReaderTarget = { kind: 'contents'; id: string } | { kind: 'chapter'; step: 1 | -1 } | { kind: 'place'; href: string; progression: number };

/** What the adapter tells its host while it runs. `moved` is false for a change of layout, which saves nothing (I13). */
export type AdapterEvents = {
  position(position: FramePosition, moved: boolean): void;
  externalLink(url: string): void;
  /** A note reference was activated (DES-0003, Behaviour 7): the note as plain text, at most FOOTNOTE_MAX characters. The reader does not move. */
  footnote(text: string): void;
  /** The reader is following a link to another place in the book (Behaviour 8): the place being left, for Back to where you were. */
  internalLink(from: FrameStart): void;
  /** The reader's selection in the book, or null when it was cleared (DES-0003, Behaviour 2). */
  selection(selection: FrameSelection | null): void;
  /** A drawn highlight was clicked. */
  highlightActivated(id: string): void;
  /** The highlights that have no place in the book (re-anchoring step 3). */
  decorationsStatus(unresolved: string[]): void;
  /** In-book search (DES-0003, Behaviour 6): the matches found since the last report, and the end. */
  searchProgress(progress: SearchProgress): void;
  searchDone(done: SearchDone): void;
  /** A request under the grant got 404 after the book opened: the grant no longer serves (DES-0002, Failure). */
  unavailable(): void;
};

export type OpenOptions = { start: FrameStart | null; appearance: FrameAppearance; direction: DirectionSetting };

export type OpenResult = { contents: ReaderContentsEntry[]; bookDirection: 'ltr' | 'rtl' };

export interface ReaderAdapter {
  readonly capabilities: readonly ReaderCapability[];
  /** Loads the book and shows it at `start` (the beginning when null). Rejects with an AdapterFailure. */
  open(options: OpenOptions): Promise<OpenResult>;
  contents(): ReaderContentsEntry[];
  navigate(target: ReaderTarget): Promise<void>;
  currentLocator(): FramePosition | null;
  /** Applies the Appearance panel's values and keeps the same passage on screen. */
  applyPreferences(appearance: FrameAppearance): Promise<void>;
  setDirection(direction: DirectionSetting): Promise<void>;
  /** The book's highlights to draw, replacing the last list (DES-0003, Behaviour 2 and 5). */
  setHighlights(highlights: FrameHighlight[]): void;
  /** Moves to a highlight's passage, shows it in the middle of the view and outlines it for a moment. */
  showRange(target: FrameHighlightRange): Promise<void>;
  clearSelection(): void;
  /** Gives focus back to the note reference that opened the footnote dialog, which has closed (Behaviour 10). */
  restoreFocus(): void;
  /** In-book search (DES-0003, Behaviour 6): searches the reading order, reporting through the events; a new search ends the running one. */
  search(id: number, query: string): void;
  /** Ends search `id`: it reports nothing more, its mark is taken off and its results are forgotten. */
  cancelSearch(id: number): void;
  /** Moves to result `index` of search `id` and marks it, not as the reader's own move (nothing is saved for it, I20). */
  markSearch(id: number, index: number): Promise<void>;
  dispose(): Promise<void>;
}

/** Why an adapter could not open: its grant no longer serves (`unavailable`), or anything else (`failed`). */
export class AdapterFailure extends Error {
  readonly reason: 'unavailable' | 'failed';

  constructor(reason: 'unavailable' | 'failed') {
    super(reason);
    this.name = 'AdapterFailure';
    this.reason = reason;
  }
}

// In-book search in the EPUB frame (DES-0003, Behaviour 6, Business rules: frame messages, I20). The frame searches the reading order one
// resource at a time: each is read through the grant and parsed with the frame's own DOMParser (epub-resource-text.ts), its text is the
// `textContent` of its body, and matches are offsets into that text, found with the shared matching (../../search/match.ts) in steps that
// give the page back (../../search/run-search.ts). Results go to the app as `search-progress` and `search-done`. `search-mark` moves the
// navigator to a result, without being the reader's own move, scrolls the match to the middle of the view and marks it with the CSS
// Custom Highlight API; nothing is saved for it. A result inside a note the reader does not see (Behaviour 7: the notes a publication
// hides) is shown at the reference to the note in the text, the link that opens it, and that is what is marked. A new search, a cancel or leaving ends the running one, and a cancelled search reports
// nothing more.
import type { FrameStart, SearchDone, SearchProgress } from '../../../lib/contracts.ts';
import { resolveRange } from '../../annotations/anchoring.ts';
import { indexText, rangeOver } from '../../annotations/dom-text.ts';
import { clearSearchMark, paintSearchMark } from '../../annotations/highlight-paint.ts';
import { SEARCH_BUDGET_MS, SEARCH_CHUNK, SEARCH_FLUSH_MS, SEARCH_LIMIT, runSearch, yieldToPage, type Found } from '../../search/run-search.ts';
import type { LiveDocument } from './epub-annotations.ts';
import { readResourceDocument, readResourceText } from './epub-resource-text.ts';

export type EpubSearchHost = {
  /** The hrefs of the reading order. */
  readingOrder(): string[];
  /** The contents title of the chapter that holds `href`, for a result's label (empty when there is none). */
  titleOf(href: string): string;
  /** The URL of a resource of the reading order, under the grant. */
  urlOf(href: string): string;
  /** Where a link written `raw` in the resource `from` goes: a resource of the reading order and a fragment, or null for any other link. */
  linkTarget(raw: string | null, from: string): { href: string; fragment: string } | null;
  /** The content documents on screen now, each with its href. */
  live(): LiveDocument[];
  /** Moves the navigator to a place without the reader having moved: the position it reports is not saved. */
  goQuietly(href: string, progression: number): Promise<void>;
  /** A request under the grant got 404: the grant no longer serves (DES-0002, Failure). */
  unavailable(): void;
  events: { progress(progress: SearchProgress): void; done(done: SearchDone): void };
};

export interface EpubSearch {
  start(id: number, query: string): void;
  /** Stops search `id`, takes its mark off and lets go of its results. */
  cancel(id: number): void;
  /** Shows and marks result `index` of search `id`. */
  mark(id: number, index: number): Promise<void>;
  dispose(): void;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const unit = (value: number): number => Math.min(1, Math.max(0, value));

const OPS_NAMESPACE = 'http://www.idpf.org/2007/ops';
const tokensOf = (value: string | null): string[] => (value === null ? [] : value.split(/\s+/).filter((token) => token !== ''));

/**
 * The note the reader does not see that holds `node`, or null: an `aside` that is an `epub:type` footnote, endnote or rearnote, or a `role`
 * doc-footnote or doc-endnote, the notes epub.ts hides (`bookStyles`). A document parsed as XML has the `epub` attribute in its namespace,
 * one parsed as HTML has it under its written name.
 */
function hiddenNoteOf(node: Node | null): Element | null {
  for (let at: Node | null = node; at !== null; at = at.parentNode) {
    if (at.nodeType !== 1 || (at as Element).localName?.toLowerCase() !== 'aside') continue;
    const note = at as Element;
    const kinds = tokensOf(note.getAttributeNS(OPS_NAMESPACE, 'type') ?? note.getAttribute('epub:type'));
    const roles = tokensOf(note.getAttribute('role'));
    if (['footnote', 'endnote', 'rearnote'].some((kind) => kinds.includes(kind)) || roles.includes('doc-footnote') || roles.includes('doc-endnote')) return note;
  }
  return null;
}

/** The characters of text before `target` in `root`, counted as `textContent` counts them. */
function textBefore(root: Node, target: Node): number {
  let length = 0;
  const visit = (node: Node): boolean => {
    if (node === target) return true;
    if (node.nodeType === 3 || node.nodeType === 4) length += (node as Text).data.length;
    for (let child = node.firstChild; child !== null; child = child.nextSibling) if (visit(child)) return true;
    return false;
  };
  visit(root);
  return length;
}

/** The text node of `root` that holds the character at `offset` of its `textContent`, or null. */
function textNodeAt(root: Node, offset: number): Node | null {
  let before = 0;
  let found: Node | null = null;
  const visit = (node: Node): void => {
    if (found !== null) return;
    if (node.nodeType === 3 || node.nodeType === 4) {
      const length = (node as Text).data.length;
      if (offset < before + length) found = node;
      before += length;
      return;
    }
    for (let child = node.firstChild; child !== null; child = child.nextSibling) visit(child);
  };
  visit(root);
  return found;
}

type Shown = { win: Window; doc: Document; range: Range };

export function createEpubSearch(host: EpubSearchHost): EpubSearch {
  let session: { id: number; hits: Found<FrameStart>[]; canceled: boolean } | null = null;
  let generation = 0;
  let disposed = false;
  const painted = new Set<Document>();

  function clearMark(): void {
    generation += 1;
    for (const doc of painted) clearSearchMark(doc);
    painted.clear();
  }

  function stop(): void {
    if (session !== null) session.canceled = true;
    session = null;
    clearMark();
  }

  /** Scrolls the content document so that `range` is in the middle of the view. */
  async function centre(win: Window, range: Range, mine: number): Promise<void> {
    const scroller = win.document.scrollingElement;
    // A range with no rectangles (in a note that is not shown) has no place to centre.
    for (let pass = 0; pass < 3 && scroller !== null && mine === generation && range.getClientRects().length > 0; pass += 1) {
      const rect = range.getBoundingClientRect();
      const delta = rect.top + rect.height / 2 - win.innerHeight / 2;
      if (Math.abs(delta) < 4) break;
      scroller.scrollTop += delta;
      await wait(80);
    }
  }

  /** Goes to `href` and waits (a few seconds) for its chapter to be on screen and for `find` to give a range in it. */
  async function reach(href: string, progression: number, mine: number, find: (doc: Document) => Range | null): Promise<Shown | null> {
    await host.goQuietly(href, progression);
    for (let waited = 0; waited < 5000 && mine === generation && !disposed; waited += 100) {
      const entry = host.live().find((candidate) => candidate.href === href);
      const doc = entry?.win.document;
      if (entry !== undefined && doc !== undefined && doc.body !== null && doc.readyState === 'complete') {
        const range = find(doc);
        if (range !== null) return { win: entry.win, doc, range };
      }
      await wait(100);
    }
    return null;
  }

  async function show(shown: Shown, mine: number): Promise<void> {
    await centre(shown.win, shown.range, mine);
    if (mine !== generation) return;
    if (paintSearchMark(shown.doc, shown.range)) painted.add(shown.doc);
  }

  /** The ids of a note: its own, if it has one, and those of the elements inside it. A link to any of them is a link to the note. */
  function idsOf(note: Element): Set<string> {
    const ids = new Set<string>();
    const own = note.getAttribute('id');
    if (own !== null && own !== '') ids.add(own);
    const inside = note.getElementsByTagName('*');
    for (let at = 0; at < inside.length; at += 1) {
      const id = inside[at].getAttribute('id');
      if (id !== null && id !== '') ids.add(id);
    }
    return ids;
  }

  /** The first link in `doc` (the resource `href`), in document order, to the note whose ids are `ids` in the resource `noteHref`, that is not itself in a hidden note; null when there is none. */
  function linkTo(doc: Document, href: string, noteHref: string, ids: Set<string>): Element | null {
    const links = doc.getElementsByTagName('a');
    for (let at = 0; at < links.length; at += 1) {
      const target = host.linkTarget(links[at].getAttribute('href'), href);
      if (target !== null && target.href === noteHref && ids.has(target.fragment) && hiddenNoteOf(links[at]) === null) return links[at];
    }
    return null;
  }

  /** The text of that link, as a range. */
  function referenceTo(doc: Document, href: string, noteHref: string, ids: Set<string>): Range | null {
    const link = linkTo(doc, href, noteHref, ids);
    if (link === null) return null;
    const range = doc.createRange();
    range.selectNodeContents(link);
    return range;
  }

  const progressionOf = (doc: Document, link: Element): number => unit(textBefore(doc.body, link) / Math.max(1, (doc.body.textContent ?? '').length));

  /**
   * Where the reference to `note` (in the resource `href`, read as `doc`) is: in `doc` itself, else in the first other resource of the reading
   * order that has one (a chapter of notes). Null when no reference the reader sees leads to the note.
   */
  async function findReference(doc: Document, href: string, note: Element, mine: number): Promise<{ href: string; progression: number } | null> {
    const ids = idsOf(note);
    if (ids.size === 0) return null;
    const own = linkTo(doc, href, href, ids);
    if (own !== null) return { href, progression: progressionOf(doc, own) };
    for (const other of host.readingOrder()) {
      if (other === href) continue;
      const read = await readResourceDocument(host.urlOf(other));
      if (mine !== generation || disposed) return null;
      const link = read === null ? null : linkTo(read, other, href, ids);
      if (read !== null && link !== null) return { href: other, progression: progressionOf(read, link) };
    }
    return null;
  }

  return {
    start(id, query) {
      stop();
      if (disposed) return;
      const mine: NonNullable<typeof session> = { id, hits: [], canceled: false };
      session = mine;
      const order = host.readingOrder();
      void runSearch<FrameStart>({
        query,
        source: {
          count: order.length,
          async load(index) {
            const href = order[index];
            const read = await readResourceText(host.urlOf(href));
            if (read.status === 'gone') {
              if (!mine.canceled) host.unavailable();
              return null;
            }
            if (read.status !== 'ok') return null;
            const { text } = read;
            return { text, label: host.titleOf(href), place: (start) => ({ href, progression: unit(start / Math.max(1, text.length)) }) };
          },
        },
        limit: SEARCH_LIMIT,
        cancelled: () => mine.canceled || disposed,
        yieldToPage,
        now: () => performance.now(),
        budgetMs: SEARCH_BUDGET_MS,
        flushMs: SEARCH_FLUSH_MS,
        chunk: SEARCH_CHUNK,
        progress: (batch, count, capped) => {
          if (mine.canceled) return;
          mine.hits.push(...batch);
          host.events.progress({ id, count, capped, results: batch.map((found) => ({ ...found.entry, place: found.place })) });
        },
      }).then((outcome) => {
        if (mine.canceled || disposed || outcome.status === 'canceled') return;
        mine.hits.push(...outcome.batch);
        host.events.done({ id, count: outcome.count, capped: outcome.capped, results: outcome.batch.map((found) => ({ ...found.entry, place: found.place })), failed: outcome.status === 'failed' });
      });
    },

    cancel(id) {
      if (session !== null && session.id === id) stop();
      else clearMark();
    },

    async mark(id, index) {
      const hit = session !== null && session.id === id ? session.hits[index] : undefined;
      clearMark();
      if (hit === undefined || disposed) return;
      const mine = generation;
      const href = host.readingOrder()[hit.unit];
      const locate = (doc: Document): Range | null => {
        const index = indexText(doc.body);
        // The text on screen is the text that was searched; where it is not (a document Readium changed), the passage is looked for.
        const found = index.text.slice(hit.start, hit.end) === hit.exact ? { start: hit.start, end: hit.end } : resolveRange(index.text, { start: hit.start, end: hit.end }, { exact: hit.exact, prefix: '', suffix: '' });
        return found === null ? null : rangeOver(doc, index, found.start, found.end);
      };
      // A result in a hidden note is shown at the reference to the note. Where there is none, the reader is not moved at all, so the resource is
      // read first (it is not on screen yet) and, when the result is in such a note, the reference is looked for before any move.
      let reference: { href: string; progression: number } | null | undefined;
      const early = await readResourceDocument(host.urlOf(href));
      if (mine !== generation || disposed) return;
      const earlyText = early?.body.textContent ?? '';
      const earlyNote = early !== null && earlyText.slice(hit.start, hit.end) === hit.exact ? hiddenNoteOf(textNodeAt(early.body, hit.start)) : null;
      if (early !== null && earlyNote !== null) {
        reference = await findReference(early, href, earlyNote, mine);
        if (reference === null || mine !== generation) return;
      }
      const shown = await reach(href, hit.place.progression, mine, locate);
      if (shown === null || mine !== generation) return;
      const note = hiddenNoteOf(shown.range.startContainer);
      if (note === null) return show(shown, mine);
      // A note the reader does not see has no place on the page: the reference to it in the text is shown and marked instead.
      if (reference === undefined) reference = await findReference(shown.doc, href, note, mine);
      if (reference === null || mine !== generation) return;
      const target = reference;
      const ids = idsOf(note);
      if (target.href === href) {
        const inChapter = referenceTo(shown.doc, href, href, ids);
        if (inChapter !== null) await show({ win: shown.win, doc: shown.doc, range: inChapter }, mine);
        return;
      }
      const found = await reach(target.href, target.progression, mine, (doc) => referenceTo(doc, target.href, href, ids));
      if (found !== null && mine === generation) await show(found, mine);
    },

    dispose() {
      disposed = true;
      stop();
    },
  };
}

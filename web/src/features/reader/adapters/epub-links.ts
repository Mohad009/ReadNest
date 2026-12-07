// Links in an EPUB's content documents (DES-0003, Behaviour 7 and 8; DES-0002, rule 7), in the frame.
//
// Readium Navigator 2.10.0 follows a link to a place in the publication itself, and hands only the other ones to `handleLocator`
// (EpubNavigator.js, `eventListener`, case "click"/"tap": `#fragment` goes to `this.go`, a relative link to `goLink`, which is `go`;
// `go` calls `handleLocator` only for a resource outside the reading order, and `http:`, `https:`, `mailto:` and `tel:` always). It
// also reads a link only from a pointer's `pointerup`: a key press that activates a link makes a trusted `click`, which its
// peripherals module only `preventDefault`s. So a note reference cannot be told apart from another link through `handleLocator`
// (it never sees one), and a link activated by keyboard goes nowhere. This module therefore listens in the capture phase of each
// content document, before Readium:
// - a link to a resource of the reading order is ours: a note reference (`epub:type` `noteref` or `role` `doc-noteref`) whose target
//   has text is reported as a footnote and nothing moves; any other one, or a note whose target is missing or empty, is followed
//   and the place the reader leaves is reported first, for Back to where you were;
// - a link to another site is reported (`external-link`) and never followed. The content preparer keeps its address in
//   `data-external-href` and removes `href` (DES-0002, Data), so Readium does not see a link there at all: it is read here, for a
//   pointer and for a key press alike, and Readium's own report of an `http:` link, which no prepared book has, is not let through
//   a second time. A link of that kind has no `href`, so the browser would make it neither focusable, nor a link, nor activate it on
//   Enter: it is given `tabindex="0"` and `role="link"` here (only when its kept address is another site's: any other stays inert, with
//   no `href` set and nothing for Readium to follow) and Enter on it is read here, once. epub.ts draws its focus ring.
// The note is read as plain text (plainText below) and is only ever shown as a text node by the app.
import { FOOTNOTE_MAX, type FrameStart } from '../../../lib/contracts.ts';
import { isExternalUrl } from '../frame-protocol.ts';
import type { LiveDocument } from './epub-annotations.ts';
import { readResourceElement } from './epub-resource-text.ts';

/** Where a link's address is kept: `href`, or `data-external-href` for a link to another site (DES-0002, Data). */
const LINK_SELECTOR = 'a[href], a[data-external-href]';

/** What a link in a content document is to the reader: a place in this publication, another site, or nothing to do with it. */
export type LinkKind = { kind: 'internal'; href: string; fragment: string } | { kind: 'external'; url: string } | { kind: 'none' };

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * What the link `raw` (an `href` attribute) in the document at `documentUrl` is. The publication's files are served under `baseUrl`
 * (the grant); a link into the reading order is `internal`, with its href as `publication.json` writes it and its fragment decoded.
 * A link that stays under the grant but names no chapter (an image, a stylesheet) is `none`.
 */
export function classifyLink(raw: string | null, documentUrl: string, baseUrl: string, readingOrder: readonly string[], keptAddress: string | null = null): LinkKind {
  if (raw === null || raw.trim() === '') {
    // No `href`: a link the preparer made safe keeps another site's address beside it. That is never a place in the book.
    if (keptAddress === null) return { kind: 'none' };
    try {
      const url = new URL(keptAddress, documentUrl);
      return isExternalUrl(url.href) && url.origin !== new URL(documentUrl).origin ? { kind: 'external', url: url.href } : { kind: 'none' };
    } catch {
      return { kind: 'none' };
    }
  }
  let url: URL;
  let base: URL;
  try {
    url = new URL(raw, documentUrl);
    base = new URL(baseUrl);
  } catch {
    return { kind: 'none' };
  }
  if (url.origin === base.origin && url.pathname.startsWith(base.pathname)) {
    const path = url.pathname.slice(base.pathname.length);
    const href = readingOrder.find((candidate) => candidate === path || candidate === safeDecode(path));
    return href === undefined ? { kind: 'none' } : { kind: 'internal', href, fragment: safeDecode(url.hash.slice(1)) };
  }
  return isExternalUrl(url.href) ? { kind: 'external', url: url.href } : { kind: 'none' };
}

const tokens = (value: string | null): string[] => (value === null ? [] : value.split(/\s+/).filter((token) => token !== ''));

/** Whether an element with this `epub:type` and `role` is a note reference (Behaviour 7); either marks it. */
export function isNoteReference(epubType: string | null, role: string | null): boolean {
  return tokens(epubType).includes('noteref') || tokens(role).includes('doc-noteref');
}

/** The part of a DOM node the text reader uses, so that it can be tried without a DOM. */
export type TextSource = { nodeType: number; nodeName: string; data?: string; childNodes?: ArrayLike<TextSource> };

/** Elements whose edges break a line in a note (the others run on). */
const BLOCKS = new Set(['address', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul']);
const SKIPPED = new Set(['script', 'style', 'template']);

function collect(node: TextSource, out: string[]): void {
  if (node.nodeType === 3 || node.nodeType === 4) {
    out.push((node.data ?? '').replace(/\s+/g, ' '));
    return;
  }
  if (node.nodeType !== 1) return;
  const name = node.nodeName.toLowerCase();
  if (SKIPPED.has(name)) return;
  const block = BLOCKS.has(name);
  if (block) out.push('\n');
  for (const child of Array.from(node.childNodes ?? [])) collect(child, out);
  if (block) out.push('\n');
}

/**
 * The note's plain text: the text of the element, runs of white space as one space, a line break between blocks, and at most
 * FOOTNOTE_MAX characters (a longer note is cut, not between the halves of a surrogate pair). null when nothing is left.
 */
export function plainText(node: TextSource): string | null {
  const parts: string[] = [];
  collect(node, parts);
  let text = parts
    .join('')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
  if (text.length > FOOTNOTE_MAX) {
    text = text.slice(0, FOOTNOTE_MAX);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trimEnd();
  }
  return text === '' ? null : text;
}

export type LinksHost = {
  /** The content documents on screen, with their hrefs. */
  live(): LiveDocument[];
  baseUrl: string;
  readingOrder(): readonly string[];
  /** The place the reader is at now. */
  position(): FrameStart | null;
  /** Moves to a place in the reading order as the reader's own move (so it is saved, I20). */
  follow(href: string, fragment: string): Promise<void>;
  events: { footnote(text: string): void; internalLink(from: FrameStart): void; externalLink(url: string): void };
};

export type EpubLinks = { attach(win: Window): void; restoreFocus(): void; dispose(): void };

export function createEpubLinks(host: LinksHost): EpubLinks {
  const attached = new WeakSet<Document>();
  let disposed = false;
  /** The latest activation, so a slow note that is read from another chapter does not land after a newer click. */
  let latest = 0;
  let reference: HTMLElement | null = null;

  const anchorOf = (target: EventTarget | null): HTMLElement | null => {
    const element = target as Partial<Element> | null;
    if (element === null || typeof element.closest !== 'function') return null;
    return element.closest(LINK_SELECTOR) as HTMLElement | null;
  };

  const documentHref = (doc: Document): { url: string; href: string | null } => {
    const entry = host.live().find((candidate) => candidate.win.document === doc);
    return entry === undefined ? { url: doc.URL, href: null } : { url: new URL(entry.href, host.baseUrl).href, href: entry.href };
  };

  const kindOf = (doc: Document, anchor: HTMLElement): LinkKind => classifyLink(anchor.getAttribute('href'), documentHref(doc).url, host.baseUrl, host.readingOrder(), anchor.getAttribute('data-external-href'));

  /**
   * Where the reader is in this document right now, as Readium measures it in scroll mode (the top of the view over the height of the
   * chapter), read from the document itself: Readium's own report of a position lags the scrolling, and the place left must be the one
   * the reader sees.
   */
  const placeIn = (doc: Document): FrameStart | null => {
    const { href } = documentHref(doc);
    const scroller = doc.scrollingElement;
    if (href === null || scroller === null || !(scroller.scrollHeight > 0)) return null;
    return { href, progression: Math.max(0, Math.min(1, Math.ceil(scroller.scrollTop) / scroller.scrollHeight)) };
  };

  /** The note's text: from this document when the target is in it, otherwise from the chapter that holds it. */
  async function noteOf(doc: Document, link: { href: string; fragment: string }): Promise<string | null> {
    if (link.fragment === '') return null;
    const own = documentHref(doc).href;
    const target = own === link.href ? doc.getElementById(link.fragment) : await readResourceElement(new URL(link.href, host.baseUrl).href, link.fragment);
    return target === null ? null : plainText(target);
  }

  async function activate(doc: Document, anchor: HTMLElement, link: { href: string; fragment: string }): Promise<void> {
    const ticket = ++latest;
    if (isNoteReference(anchor.getAttribute('epub:type'), anchor.getAttribute('role'))) {
      const text = await noteOf(doc, link);
      if (disposed || ticket !== latest) return;
      if (text !== null) {
        reference = anchor;
        host.events.footnote(text);
        return;
      }
    }
    // Any other link, or a note that cannot be found or is empty (Failure): followed as a link, from where the reader is.
    const from = placeIn(doc) ?? host.position();
    if (from !== null) host.events.internalLink(from);
    await host.follow(link.href, link.fragment);
  }

  /** A link to another site has no `href` to give it focus, a role or Enter: it gets a tab stop and the role of a link (and nothing else). */
  const makeReachable = (doc: Document): void => {
    for (const anchor of Array.from(doc.querySelectorAll<HTMLElement>('a[data-external-href]'))) {
      if (anchor.getAttribute('href') !== null || kindOf(doc, anchor).kind !== 'external') continue;
      anchor.setAttribute('tabindex', '0');
      if (anchor.getAttribute('role') === null) anchor.setAttribute('role', 'link');
    }
  };

  return {
    attach(win) {
      const doc = win.document;
      if (attached.has(doc)) return;
      attached.add(doc);
      if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', () => makeReachable(doc), { once: true });
      else makeReachable(doc);
      // Enter on a link that has no `href` makes no click: the key press is what is read (once, and no click follows it).
      doc.addEventListener(
        'keydown',
        (event) => {
          if (!event.isTrusted || event.key !== 'Enter' || event.repeat || event.isComposing) return;
          const anchor = anchorOf(event.target);
          if (anchor === null || anchor.getAttribute('href') !== null) return;
          const link = kindOf(doc, anchor);
          if (link.kind !== 'external') return;
          event.preventDefault();
          event.stopImmediatePropagation();
          host.events.externalLink(link.url);
        },
        true,
      );
      // Readium follows (or reports) a link it is told about by `pointerup`: ours must not reach it (the `click` that follows does the work).
      doc.addEventListener(
        'pointerup',
        (event) => {
          if (!event.isPrimary || event.button > 0 || doc.getSelection()?.isCollapsed === false) return;
          const anchor = anchorOf(event.target);
          if (anchor !== null && kindOf(doc, anchor).kind !== 'none') event.stopImmediatePropagation();
        },
        true,
      );
      doc.addEventListener(
        'click',
        (event) => {
          if (!event.isTrusted) return;
          const pointer = event.detail > 0;
          const anchor = anchorOf(event.target);
          if (anchor === null || (pointer && doc.getSelection()?.isCollapsed === false)) return;
          const link = kindOf(doc, anchor);
          if (link.kind === 'internal') {
            event.preventDefault();
            event.stopImmediatePropagation();
            void activate(doc, anchor, link);
          } else if (link.kind === 'external') {
            event.preventDefault();
            event.stopImmediatePropagation();
            host.events.externalLink(link.url);
          }
        },
        true,
      );
    },

    restoreFocus() {
      const target = reference;
      reference = null;
      if (target !== null && target.isConnected) target.focus({ preventScroll: true });
    },

    dispose() {
      disposed = true;
      reference = null;
    },
  };
}

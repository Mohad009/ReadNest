// In-book search of an EPUB, in the frame (DES-0003, Behaviour 6 and 7; R-0009/F6 and F7). The real search runs here over stand-ins for the
// parts of a browser it uses: the resources it reads are parsed with @xmldom/xmldom (as a browser's DOMParser answers, a document whose root
// is not `html` has no `body`), and the chapter on screen is a small tree with the Range, tree walker and highlight registry the search asks
// for. A range inside an element that is not displayed has no rectangles, as in a browser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DOMParser as XmlParser } from '@xmldom/xmldom';
import { createEpubSearch, type EpubSearchHost } from '../src/features/reader/adapters/epub-search.ts';
import type { SearchDone } from '../src/lib/contracts.ts';

const XHTML = 'http://www.w3.org/1999/xhtml';
const OPS = 'http://www.idpf.org/2007/ops';
const BASE = 'http://127.0.0.1:4010/r/grant/';
const SCREEN = 600;

const globals = globalThis as unknown as Record<string, unknown>;
const kept: Record<string, unknown> = {};
const files = new Map<string, { type: string; body: string }>();

before(() => {
  for (const name of ['fetch', 'DOMParser', 'NodeFilter']) kept[name] = globals[name];
  globals.NodeFilter = { SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8 };
  globals.fetch = async (url: string) => {
    const file = files.get(url.slice(BASE.length));
    return file === undefined ? new Response('', { status: 404 }) : new Response(file.body, { status: 200, headers: { 'Content-Type': file.type } });
  };
  globals.DOMParser = class {
    parseFromString(markup: string, type: string): unknown {
      const doc = new XmlParser().parseFromString(markup, type) as unknown as { documentElement: { localName: string } | null; body?: unknown; getElementsByTagName(name: string): ArrayLike<unknown> };
      doc.body = doc.documentElement?.localName === 'html' ? (doc.getElementsByTagName('body')[0] ?? null) : null;
      return doc;
    }
  };
});

after(() => {
  for (const name of Object.keys(kept)) {
    if (kept[name] === undefined) delete globals[name];
    else globals[name] = kept[name];
  }
});

const page = (body: string): { type: string; body: string } => ({
  type: 'application/xhtml+xml',
  body: `<?xml version="1.0" encoding="UTF-8"?><html xmlns="${XHTML}" xmlns:epub="${OPS}"><head><title>T</title></head><body>${body}</body></html>`,
});

type XNode = { nodeType: number; data?: string; childNodes: ArrayLike<XNode>; parentNode: XNode | null; localName?: string; textContent: string | null; getAttribute(name: string): string | null; getAttributeNS(ns: string, name: string): string | null };

/** The text of an element. */
function allText(node: XNode): string {
  return node.textContent ?? '';
}

/** Where an element is on the page, by its id; an element inside a note (an `aside` here) is not displayed. */
const TOPS: Record<string, number> = { 'ref-1': 900, 'ref-2': 1500, 'plain-1': 300 };

class FakeRange {
  startContainer: XNode | null = null;
  startOffset = 0;
  endContainer: XNode | null = null;
  endOffset = 0;
  readonly scroller: { scrollTop: number };
  constructor(scroller: { scrollTop: number }) {
    this.scroller = scroller;
  }
  setStart(node: XNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: XNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }
  selectNodeContents(node: XNode): void {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node.childNodes.length;
  }
  toString(): string {
    const [from, to] = [this.startContainer, this.endContainer];
    if (from === null || to === null) return '';
    if (from === to && from.nodeType !== 1) return (from.data ?? '').slice(this.startOffset, this.endOffset);
    if (from === to) return allText(from);
    return (from.data ?? '').slice(this.startOffset) + (to.data ?? '').slice(0, this.endOffset);
  }
  private shown(): boolean {
    for (let node = this.startContainer; node !== null; node = node.parentNode) if (node.nodeType === 1 && node.localName === 'aside') return false;
    return true;
  }
  /** The top of the element that holds the range (by the id it or an ancestor has), in the page, less what has been scrolled. */
  getBoundingClientRect(): { top: number; height: number } {
    for (let node = this.startContainer; node !== null; node = node.parentNode) {
      const id = node.nodeType === 1 ? node.getAttribute('id') : null;
      if (id !== null && TOPS[id] !== undefined) return { top: TOPS[id] - this.scroller.scrollTop, height: 20 };
    }
    return { top: 0, height: 0 };
  }
  getClientRects(): unknown[] {
    return this.shown() ? [this.getBoundingClientRect()] : [];
  }
}

type Fake = { href: string; win: Window; scroller: { scrollTop: number }; highlights: Map<string, { range: FakeRange }> };

/** The chapter on screen: a document over a parsed resource, with the highlight registry and the style sheets the search mark uses. */
function liveOf(href: string): Fake {
  const parsed = new XmlParser().parseFromString(files.get(href)!.body, 'application/xhtml+xml') as unknown as { documentElement: XNode; getElementsByTagName(name: string): ArrayLike<XNode> };
  const scroller = { scrollTop: 0 };
  const highlights = new Map<string, { range: FakeRange }>();
  const walk = (root: XNode, out: XNode[]): XNode[] => {
    for (let i = 0; i < root.childNodes.length; i += 1) {
      const child = root.childNodes[i];
      if (child.nodeType === 3 || child.nodeType === 4) out.push(child);
      else walk(child, out);
    }
    return out;
  };
  const body = parsed.getElementsByTagName('body')[0];
  const doc = {
    body,
    readyState: 'complete',
    scrollingElement: scroller,
    adoptedStyleSheets: [] as unknown[],
    head: { append: () => undefined },
    defaultView: null as unknown,
    createElement: () => ({ setAttribute: () => undefined, isConnected: true }),
    createRange: () => new FakeRange(scroller),
    createTreeWalker: (root: XNode) => {
      const nodes = walk(root, []);
      let at = 0;
      return { nextNode: () => (at < nodes.length ? nodes[at++] : null) };
    },
    getElementsByTagName: (name: string) => parsed.getElementsByTagName(name),
  };
  (body as unknown as { ownerDocument: unknown }).ownerDocument = doc;
  const win = {
    document: doc,
    innerHeight: SCREEN,
    CSS: { highlights: { set: (name: string, mark: { range: FakeRange }) => highlights.set(name, mark), delete: (name: string) => highlights.delete(name) } },
    Highlight: class {
      priority = 0;
      range: FakeRange;
      constructor(range: FakeRange) {
        this.range = range;
      }
    },
    CSSStyleSheet: class {
      replaceSync(): void {}
    },
  };
  doc.defaultView = win;
  return { href, win: win as unknown as Window, scroller, highlights };
}

type Setup = { search: ReturnType<typeof createEpubSearch>; done: Promise<SearchDone>; went: string[]; shown: () => Fake | null };

/** A search of the reading order `order`; `goQuietly` brings the chapter it is sent to onto the screen, as Readium does. */
function setup(order: string[]): Setup {
  let screen: Fake | null = null;
  const went: string[] = [];
  let finish: (done: SearchDone) => void = () => undefined;
  const done = new Promise<SearchDone>((resolve) => (finish = resolve));
  const host: EpubSearchHost = {
    readingOrder: () => order,
    titleOf: () => 'Chapter',
    urlOf: (href) => new URL(href, BASE).href,
    live: () => (screen === null ? [] : [{ href: screen.href, win: screen.win }]),
    goQuietly: async (href) => {
      went.push(href);
      screen = liveOf(href);
    },
    linkTarget: (raw: string | null, from: string) => {
      if (raw === null) return null;
      const url = new URL(raw, new URL(from, BASE));
      const href = decodeURIComponent(url.pathname.slice(new URL(BASE).pathname.length));
      return order.includes(href) ? { href, fragment: decodeURIComponent(url.hash.slice(1)) } : null;
    },
    unavailable: () => undefined,
    events: { progress: () => undefined, done: finish },
  };
  return { search: createEpubSearch(host), done, went, shown: () => screen };
}

const centred = (fake: Fake, range: FakeRange): boolean => Math.abs(range.getBoundingClientRect().top + 10 - fake.win.innerHeight / 2) < 4;

test('R-0009/F7: a reading-order resource with no body (an SVG cover) has no text, so the search of the book finishes and finds the words in it', async () => {
  files.clear();
  files.set('cover.svg', { type: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>` });
  files.set('c1.xhtml', page('<p id="plain-1">The lantern needle was bright.</p>'));
  const t = setup(['cover.svg', 'c1.xhtml']);
  t.search.start(1, 'needle');
  const done = await t.done;
  assert.equal(done.failed, false, 'the search finished');
  assert.equal(done.count, 1);
  t.search.dispose();
});

test('R-0009/F6: a result inside a hidden note goes to the reference to the note in the text and marks that, and the note is still found', async () => {
  files.clear();
  files.set(
    'c1.xhtml',
    page(
      '<p id="plain-1">Stone one.<a epub:type="noteref" href="#note-1" id="ref-1">1</a> and stone two.<a role="doc-noteref" href="c1.xhtml#note-2" id="ref-2">2</a></p>' +
        '<aside epub:type="footnote" id="note-1"><p>A note: the letters spell a word only from the hill.</p></aside>' +
        '<aside role="doc-footnote" id="note-2"><p>A second note about steps.</p></aside>',
    ),
  );
  const t = setup(['c1.xhtml']);
  t.search.start(1, 'letters spell');
  const done = await t.done;
  assert.equal(done.count, 1, 'a note is searched');
  await t.search.mark(1, 0);
  const fake = t.shown()!;
  const mark = fake.highlights.get('readnest-search');
  assert.ok(mark !== undefined, 'something is marked');
  assert.equal(mark.range.toString(), '1', 'the reference to the note is marked');
  assert.ok(centred(fake, mark.range), 'and it is in the middle of the view, not a hidden note\'s place');
  t.search.dispose();
});

test('R-0009/F6: a note in another chapter (a chapter of notes) is reached through the reference to it in the chapter that links to it', async () => {
  files.clear();
  files.set('c1.xhtml', page('<p id="plain-1">Stone one.<a role="doc-noteref" href="notes.xhtml#n1" id="ref-1">1</a></p>'));
  files.set('notes.xhtml', page('<aside role="doc-endnote" id="n1"><p>An endnote with a lantern phrase.</p></aside>'));
  const t = setup(['c1.xhtml', 'notes.xhtml']);
  t.search.start(1, 'lantern phrase');
  const done = await t.done;
  assert.equal(done.count, 1);
  await t.search.mark(1, 0);
  assert.deepEqual(t.went, ['notes.xhtml', 'c1.xhtml'], 'the chapter of the note, then the chapter with the reference');
  const fake = t.shown()!;
  const mark = fake.highlights.get('readnest-search');
  assert.equal(mark?.range.toString(), '1');
  assert.ok(mark !== undefined && centred(fake, mark.range));
  t.search.dispose();
});

test('R-0009/F6: a result in the text, not a note, is marked where it is', async () => {
  files.clear();
  files.set('c1.xhtml', page('<p id="plain-1">The lantern needle was bright.</p><aside role="doc-footnote" id="n"><p>other</p></aside>'));
  const t = setup(['c1.xhtml']);
  t.search.start(1, 'needle');
  await t.done;
  await t.search.mark(1, 0);
  const fake = t.shown()!;
  assert.equal(fake.highlights.get('readnest-search')?.range.toString(), 'needle');
  t.search.dispose();
});

/** Marks result 0 of a search for `query` and says what was gone to and what is marked. */
async function markFirst(order: string[], query: string): Promise<{ t: Setup; marked: string | undefined }> {
  const t = setup(order);
  t.search.start(1, query);
  await t.done;
  await t.search.mark(1, 0);
  return { t, marked: t.shown()?.highlights.get('readnest-search')?.range.toString() };
}

test('R-0010/1: the reference names an element inside the note, and the note (an aside with no id) has none', async () => {
  files.clear();
  files.set('c1.xhtml', page('<p>Stone.<a epub:type="noteref" href="#n1" id="ref-1">1</a></p><aside epub:type="footnote"><p id="n1">zebra here</p></aside>'));
  const { t, marked } = await markFirst(['c1.xhtml'], 'zebra');
  assert.equal(marked, '1', 'the reference is marked');
  t.search.dispose();
});

test('R-0010/1: the reference names the aside, and a link in the text comes after one in the note in document order', async () => {
  files.clear();
  files.set('c1.xhtml', page('<aside epub:type="footnote" id="n1"><p>zebra <a href="#n1">here</a></p></aside><p>Stone.<a href="#n1" id="ref-1">1</a> and <a href="#n1" id="ref-2">again</a></p>'));
  const { t, marked } = await markFirst(['c1.xhtml'], 'zebra');
  assert.equal(marked, '1', 'the first link outside a hidden note, in document order');
  t.search.dispose();
});

test('R-0010/1: another hidden note refers to this one, and the reference is in another chapter', async () => {
  files.clear();
  files.set('c1.xhtml', page('<p>Stone.<a role="doc-noteref" href="notes.xhtml#n2" id="ref-1">2</a></p>'));
  files.set('notes.xhtml', page('<aside role="doc-endnote" id="n1"><p>See <a href="#n2">note two</a>.</p></aside><aside role="doc-endnote" id="n2"><p>zebra here</p></aside>'));
  const { t, marked } = await markFirst(['c1.xhtml', 'notes.xhtml'], 'zebra');
  assert.equal(marked, '2');
  t.search.dispose();
});

test('R-0010/1: a link to an element inside a note in another chapter is a reference to it', async () => {
  files.clear();
  files.set('c1.xhtml', page('<p>Stone.<a role="doc-noteref" href="notes.xhtml#inner" id="ref-1">3</a></p>'));
  files.set('notes.xhtml', page('<aside role="doc-endnote"><p id="inner">zebra here</p></aside>'));
  const { t, marked } = await markFirst(['c1.xhtml', 'notes.xhtml'], 'zebra');
  assert.equal(marked, '3');
  t.search.dispose();
});

test('R-0010/1: a note with no visible reference is not gone to, and nothing is marked', async () => {
  for (const [name, c1, notes] of [
    ['no link at all', '<p>Stone.</p>', '<aside role="doc-endnote" id="n1"><p>zebra here</p></aside>'],
    ['an aside with no id, and nothing in it has one', '<p>Stone.<a href="notes.xhtml#x">x</a></p>', '<aside role="doc-endnote"><p>zebra here</p></aside>'],
    ['the only link is in another hidden note', '<p>Stone.</p>', '<aside role="doc-endnote" id="n1"><p>zebra here</p></aside><aside role="doc-endnote" id="n2"><p><a href="#n1">one</a></p></aside>'],
  ]) {
    files.clear();
    files.set('c1.xhtml', page(c1));
    files.set('notes.xhtml', page(notes));
    const { t, marked } = await markFirst(['c1.xhtml', 'notes.xhtml'], 'zebra');
    assert.deepEqual(t.went, [], `${name}: the reader is not moved`);
    assert.equal(marked, undefined, `${name}: nothing is marked`);
    t.search.dispose();
  }
});

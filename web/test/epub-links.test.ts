// Footnotes and links inside an EPUB (DES-0003, Behaviour 7 and 8, Failure; DES-0002 rule 7; T-0020): which links are the book's own, which
// are note references (by `epub:type` and by `role`), the note read as plain text of at most 4,000 characters, and what the frame
// does with an activated link, tried on stand-ins for the content document. Nothing here waits for time: each case waits for the event it expects.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { FOOTNOTE_MAX, type FrameStart } from '../src/lib/contracts.ts';
import { classifyLink, createEpubLinks, isNoteReference, plainText, type LinksHost, type TextSource } from '../src/features/reader/adapters/epub-links.ts';

const BASE = 'http://localhost:4010/r/grant123/';
const ORDER = ['OEBPS/chapter-1.xhtml', 'OEBPS/chapter-2.xhtml', 'OEBPS/chapter 3.xhtml', 'OEBPS/notes.xhtml'];
const DOC = `${BASE}OEBPS/chapter-1.xhtml`;

test('a link into the reading order is internal, with its fragment; a link out of it is not', () => {
  const kind = (raw: string | null) => classifyLink(raw, DOC, BASE, ORDER);
  assert.deepEqual(kind('#note-2'), { kind: 'internal', href: 'OEBPS/chapter-1.xhtml', fragment: 'note-2' }, 'a fragment of this chapter');
  assert.deepEqual(kind('chapter-2.xhtml#the-view'), { kind: 'internal', href: 'OEBPS/chapter-2.xhtml', fragment: 'the-view' }, 'another chapter, relative');
  assert.deepEqual(kind('chapter-2.xhtml'), { kind: 'internal', href: 'OEBPS/chapter-2.xhtml', fragment: '' }, 'no fragment');
  assert.deepEqual(kind('../OEBPS/notes.xhtml#n%C3%B3te'), { kind: 'internal', href: 'OEBPS/notes.xhtml', fragment: 'nóte' }, 'dot segments resolve and the fragment is decoded');
  assert.deepEqual(kind('chapter%203.xhtml#a'), { kind: 'internal', href: 'OEBPS/chapter 3.xhtml', fragment: 'a' }, 'an href written with a space is found by its encoded form');
  assert.deepEqual(kind(`${BASE}OEBPS/chapter-2.xhtml#x`), { kind: 'internal', href: 'OEBPS/chapter-2.xhtml', fragment: 'x' }, 'an absolute address under the grant');
  assert.deepEqual(kind('#%E0%A4%A'), { kind: 'internal', href: 'OEBPS/chapter-1.xhtml', fragment: '%E0%A4%A' }, 'a fragment that does not decode is kept as written');
  assert.deepEqual(kind('images/map.png'), { kind: 'none' }, 'under the grant but not a chapter');
  assert.deepEqual(kind('missing.xhtml#a'), { kind: 'none' });
  assert.deepEqual(kind('https://example.org/lantern-walk'), { kind: 'external', url: 'https://example.org/lantern-walk' });
  assert.deepEqual(kind('mailto:a@example.org'), { kind: 'external', url: 'mailto:a@example.org' });
  assert.deepEqual(kind('http://localhost:4011/r/grant123/OEBPS/chapter-2.xhtml'), { kind: 'external', url: 'http://localhost:4011/r/grant123/OEBPS/chapter-2.xhtml' }, 'another port is another site');
  assert.deepEqual(kind('http://localhost:4010/r/other/OEBPS/chapter-2.xhtml'), { kind: 'external', url: 'http://localhost:4010/r/other/OEBPS/chapter-2.xhtml' }, 'another grant is not this book');
  for (const raw of ['javascript:alert(1)', 'data:text/html,x', 'file:///c:/x.xhtml', 'tel:123', '', '   ', null]) assert.deepEqual(kind(raw), { kind: 'none' }, String(raw));
});

test('a link the preparer made safe keeps the address of another site in data-external-href, and is external; it is never a place in the book', () => {
  const kept = (address: string | null, raw: string | null = null) => classifyLink(raw, DOC, BASE, ORDER, address);
  assert.deepEqual(kept('https://example.org/lantern-walk'), { kind: 'external', url: 'https://example.org/lantern-walk' });
  assert.deepEqual(kept('mailto:a@example.org'), { kind: 'external', url: 'mailto:a@example.org' });
  assert.deepEqual(kept('//example.org/x'), { kind: 'external', url: 'http://example.org/x' }, 'written with slashes, it takes the scheme of the page');
  assert.deepEqual(kept('http://localhost:4010/r/grant123/OEBPS/chapter-2.xhtml'), { kind: 'none' }, 'an address on this origin is not another site, and not a chapter either');
  for (const address of ['javascript:alert(1)', 'chapter-2.xhtml', '#note-2', '', null]) assert.deepEqual(kept(address), { kind: 'none' }, String(address));
  assert.deepEqual(kept('https://example.org/', '#note-2'), { kind: 'internal', href: 'OEBPS/chapter-1.xhtml', fragment: 'note-2' }, 'an href decides when there is one');
});

test('a note reference is marked by epub:type or by role, either of them, among other values', () => {
  assert.equal(isNoteReference('noteref', null), true);
  assert.equal(isNoteReference(null, 'doc-noteref'), true);
  assert.equal(isNoteReference('noteref', 'doc-noteref'), true);
  assert.equal(isNoteReference('  biblioref   noteref ', null), true, 'among other epub:type values');
  assert.equal(isNoteReference(null, 'link doc-noteref'), true, 'among other roles');
  assert.equal(isNoteReference('footnote', null), false, 'a note itself is not a reference');
  assert.equal(isNoteReference(null, 'doc-footnote'), false);
  assert.equal(isNoteReference('noterefs', 'doc-noterefs'), false, 'a whole token');
  assert.equal(isNoteReference('', ''), false);
  assert.equal(isNoteReference(null, null), false);
});

// A stand-in for a DOM node: an element with children, or a text node.
const text = (data: string): TextSource => ({ nodeType: 3, nodeName: '#text', data });
const el = (nodeName: string, ...children: TextSource[]): TextSource => ({ nodeType: 1, nodeName, childNodes: children });

test('the note is read as plain text: white space collapsed, blocks on their own lines, markup and scripts left out', () => {
  assert.equal(plainText(el('aside', text('\n  '), el('p', text('A second   note:\n there are '), el('em', text('four')), text(' hundred steps.')), text('\n'))), 'A second note: there are four hundred steps.');
  assert.equal(plainText(el('aside', el('p', text('First.')), el('p', text('Second.')))), 'First.\nSecond.', 'two paragraphs with no white space between them stay apart');
  assert.equal(plainText(el('li', text('One'), el('br'), text('two'))), 'One\ntwo');
  assert.equal(plainText(el('p', text('1'), el('sup', text('st')), text(' note'))), '1st note', 'inline elements run on');
  assert.equal(plainText(el('div', el('script', text('alert(1)')), el('style', text('p{}')), text('Kept'), { nodeType: 8, nodeName: '#comment', data: 'hidden' })), 'Kept');
  assert.equal(plainText(el('p', text('<b>not markup</b> &amp; <img src=x onerror=alert(1)>'))), '<b>not markup</b> &amp; <img src=x onerror=alert(1)>', 'markup-looking text is just text');
  assert.equal(plainText(el('p', text('ملاحظة'), el('span', text(' (note 2)')))), 'ملاحظة (note 2)', 'right-to-left text');
});

test('a note with nothing in it has no text', () => {
  assert.equal(plainText(el('aside')), null);
  assert.equal(plainText(el('aside', text(' \n\t '), el('p', text('  ')))), null);
  assert.equal(plainText(el('aside', el('script', text('x')))), null);
});

test('a note is at most 4,000 characters: a longer one is cut, never in the middle of a character', () => {
  assert.equal(plainText(el('p', text('n'.repeat(FOOTNOTE_MAX))))?.length, FOOTNOTE_MAX, '4,000 are kept');
  assert.equal(plainText(el('p', text('n'.repeat(FOOTNOTE_MAX + 500))))?.length, FOOTNOTE_MAX, 'more are cut to 4,000');
  const emoji = '\u{1F4D6}'; // two UTF-16 units
  assert.equal(plainText(el('p', text('n'.repeat(FOOTNOTE_MAX - 1) + emoji + 'tail'))), 'n'.repeat(FOOTNOTE_MAX - 1), 'a pair that would be cut in two is dropped');
  assert.equal(plainText(el('p', text('n'.repeat(FOOTNOTE_MAX - 2) + emoji + 'tail'))), 'n'.repeat(FOOTNOTE_MAX - 2) + emoji, 'a pair that fits is kept');
  assert.equal(plainText(el('p', text('x'.repeat(FOOTNOTE_MAX - 1) + ' ' + 'y'.repeat(10))))?.length, FOOTNOTE_MAX - 1, 'a cut at a space leaves no trailing space');
});

// ---- the frame's handling of an activated link ----------------------------------------------------------------------------

type Listener = (event: unknown) => void;
type Anchor = { getAttribute: (name: string) => string | null; setAttribute: (name: string, value: string) => void; closest: () => unknown; isConnected: boolean; focus: () => void };

/** A stand-in for a content document with the chapter's own notes, and the anchors that can be activated in it. */
function setup(options: { position?: FrameStart | null; notes?: Record<string, string | null>; selectionCollapsed?: boolean; scroll?: { scrollTop: number; scrollHeight: number }; loading?: boolean; existing?: Record<string, string>[] } = {}) {
  const listeners = new Map<string, Listener[]>();
  const notes = options.notes ?? {};
  const log: string[] = [];
  const events = { footnote: [] as string[], internalLink: [] as FrameStart[], externalLink: [] as string[], follow: [] as { href: string; fragment: string }[] };
  const waiting: Record<string, (() => void)[]> = {};
  const happened = (name: string): void => {
    for (const resolve of waiting[name] ?? []) resolve();
    waiting[name] = [];
  };
  /** Resolves when `name` next happens: callers ask before they act. */
  const next = (name: string): Promise<void> => new Promise((resolve) => (waiting[name] ??= []).push(resolve));

  const made: Anchor[] = [];
  const doc = {
    URL: DOC,
    readyState: options.loading === true ? 'loading' : 'complete',
    querySelectorAll: (selector: string) => (selector === 'a[data-external-href]' ? made.filter((a) => a.getAttribute('data-external-href') !== null) : []),
    scrollingElement: options.scroll ?? null,
    addEventListener: (type: string, fn: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    getSelection: () => ({ isCollapsed: options.selectionCollapsed ?? true }),
    getElementById: (id: string): TextSource | null => {
      const value = notes[id];
      return value === undefined ? null : el('aside', ...(value === null ? [] : [el('p', text(value))]));
    },
  };
  const win = { document: doc } as unknown as Window;
  const host: LinksHost = {
    live: () => [{ href: 'OEBPS/chapter-1.xhtml', win }],
    baseUrl: BASE,
    readingOrder: () => ORDER,
    position: () => (options.position === undefined ? { href: 'OEBPS/chapter-1.xhtml', progression: 0.3 } : options.position),
    follow: async (href, fragment) => {
      events.follow.push({ href, fragment });
      log.push('follow');
      happened('follow');
    },
    events: {
      footnote: (note) => {
        events.footnote.push(note);
        log.push('footnote');
        happened('footnote');
      },
      internalLink: (from) => {
        events.internalLink.push(from);
        log.push('internalLink');
      },
      externalLink: (url) => {
        events.externalLink.push(url);
        log.push('externalLink');
        happened('externalLink');
      },
    },
  };
  const links = createEpubLinks(host);

  let focused = 0;
  const make = (attributes: Record<string, string>): Anchor => {
    const a: Anchor = {
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      },
      closest: (): unknown => a,
      isConnected: true,
      focus: () => {
        focused += 1;
      },
    };
    made.push(a);
    return a;
  };
  const existing = (options.existing ?? []).map(make);
  links.attach(win);

  /** Dispatches `type` on the document the way the browser does: the listeners in turn, until one stops the event. */
  function dispatch(type: string, event: Record<string, unknown>): { stopped: boolean; prevented: boolean } {
    const result = { stopped: false, prevented: false };
    const full = { ...event, preventDefault: () => (result.prevented = true), stopImmediatePropagation: () => (result.stopped = true) };
    for (const fn of listeners.get(type) ?? []) {
      if (result.stopped) break;
      fn(full);
    }
    return result;
  }
  const click = (target: unknown, extra: Record<string, unknown> = {}) => dispatch('click', { target, isTrusted: true, detail: 1, ...extra });
  const pointerUp = (target: unknown, extra: Record<string, unknown> = {}) => dispatch('pointerup', { target, isPrimary: true, button: 0, ...extra });
  const keyDown = (target: unknown, extra: Record<string, unknown> = {}) => dispatch('keydown', { target, isTrusted: true, key: 'Enter', repeat: false, isComposing: false, ...extra });
  const loaded = () => dispatch('DOMContentLoaded', {});
  return { links, events, log, next, make, existing, click, keyDown, loaded, pointerUp, focusedCount: () => focused };
}

const noteref = (href: string) => ({ href, role: 'doc-noteref' });

test('a note reference shows its note and moves nothing: no place is left and nothing is followed', async () => {
  const t = setup({ notes: { 'note-2': 'A second note: there are four hundred steps.' } });
  const shown = t.next('footnote');
  const result = t.click(t.make(noteref('#note-2')));
  assert.equal(result.prevented && result.stopped, true, 'the click is ours: the browser and Readium do not follow it');
  await shown;
  assert.deepEqual(t.events.footnote, ['A second note: there are four hundred steps.']);
  assert.deepEqual(t.log, ['footnote'], 'no place is reported as left, and nothing is followed');
});

test('a note reference by epub:type works the same, and its note is read as plain text', async () => {
  const t = setup({ notes: { 'note-1': 'A note: the letters spell a word only when read from the top of the hill.' } });
  const shown = t.next('footnote');
  t.click(t.make({ href: '#note-1', 'epub:type': 'noteref' }));
  await shown;
  assert.deepEqual(t.events.footnote, ['A note: the letters spell a word only when read from the top of the hill.']);
  assert.deepEqual(t.events.follow, []);
});

test('a note reference activated by keyboard (a click with no pointer) shows its note as well', async () => {
  const t = setup({ notes: { 'note-2': 'Keyboard note.' } });
  const shown = t.next('footnote');
  t.click(t.make(noteref('#note-2')), { detail: 0 });
  await shown;
  assert.deepEqual(t.events.footnote, ['Keyboard note.']);
});

test('a note whose target is not in the document is followed as an internal link, from the place the reader is at', async () => {
  const t = setup({ notes: {} });
  const followed = t.next('follow');
  t.click(t.make(noteref('#note-9')));
  await followed;
  assert.deepEqual(t.log, ['internalLink', 'follow'], 'the place is reported before the move');
  assert.deepEqual(t.events.internalLink, [{ href: 'OEBPS/chapter-1.xhtml', progression: 0.3 }]);
  assert.deepEqual(t.events.follow, [{ href: 'OEBPS/chapter-1.xhtml', fragment: 'note-9' }]);
  assert.deepEqual(t.events.footnote, []);
});

test('a note whose target is empty, or is only white space, is followed as an internal link', async () => {
  for (const content of [null, '', ' \n  ']) {
    const t = setup({ notes: { 'note-2': content } });
    const followed = t.next('follow');
    t.click(t.make(noteref('#note-2')));
    await followed;
    assert.deepEqual(t.log, ['internalLink', 'follow'], JSON.stringify(content));
    assert.deepEqual(t.events.footnote, []);
  }
});

test('a note reference with no fragment has no target and is followed', async () => {
  const t = setup();
  const followed = t.next('follow');
  t.click(t.make(noteref('chapter-2.xhtml')));
  await followed;
  assert.deepEqual(t.events.follow, [{ href: 'OEBPS/chapter-2.xhtml', fragment: '' }]);
});

test('a note of more than 4,000 characters reaches the app cut to 4,000', async () => {
  const t = setup({ notes: { long: 'n'.repeat(FOOTNOTE_MAX + 100) } });
  const shown = t.next('footnote');
  t.click(t.make(noteref('#long')));
  await shown;
  assert.equal(t.events.footnote[0].length, FOOTNOTE_MAX);
});

const originalFetch = globalThis.fetch;
const originalParser = (globalThis as { DOMParser?: unknown }).DOMParser;
afterEach(() => {
  globalThis.fetch = originalFetch;
  (globalThis as { DOMParser?: unknown }).DOMParser = originalParser;
});

/** The fetch and parse of another chapter, with `elements` as its ids. */
function otherChapter(elements: Record<string, TextSource>, requested: string[]): void {
  globalThis.fetch = (async (url: string) => {
    requested.push(String(url));
    return new Response('<html/>', { status: 200, headers: { 'Content-Type': 'application/xhtml+xml' } });
  }) as typeof fetch;
  (globalThis as { DOMParser?: unknown }).DOMParser = class {
    parseFromString() {
      return { body: {}, getElementsByTagName: () => [], getElementById: (id: string) => elements[id] ?? null };
    }
  };
}

test('a note in another chapter is read from that chapter, under the grant', async () => {
  const requested: string[] = [];
  otherChapter({ n1: el('li', el('p', text('Notes at the back: n1.'))) }, requested);
  const t = setup();
  const shown = t.next('footnote');
  t.click(t.make(noteref('notes.xhtml#n1')));
  await shown;
  assert.deepEqual(requested, [`${BASE}OEBPS/notes.xhtml`]);
  assert.deepEqual(t.events.footnote, ['Notes at the back: n1.']);
  assert.deepEqual(t.events.follow, [], 'the reader stays where they are');
});

test('a note in another chapter that is not there, or cannot be read, is followed as an internal link', async () => {
  otherChapter({}, []);
  let t = setup();
  let followed = t.next('follow');
  t.click(t.make(noteref('notes.xhtml#gone')));
  await followed;
  assert.deepEqual(t.log, ['internalLink', 'follow']);
  assert.deepEqual(t.events.follow, [{ href: 'OEBPS/notes.xhtml', fragment: 'gone' }]);

  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
  t = setup();
  followed = t.next('follow');
  t.click(t.make(noteref('notes.xhtml#n1')));
  await followed;
  assert.deepEqual(t.log, ['internalLink', 'follow'], 'a chapter that does not load');
});

test('any other link inside the book reports the place left, then moves there', async () => {
  const t = setup({ position: { href: 'OEBPS/chapter-1.xhtml', progression: 0.62 } });
  const followed = t.next('follow');
  const result = t.click(t.make({ href: 'chapter-2.xhtml#the-view' }));
  assert.equal(result.prevented && result.stopped, true);
  await followed;
  assert.deepEqual(t.log, ['internalLink', 'follow']);
  assert.deepEqual(t.events.internalLink, [{ href: 'OEBPS/chapter-1.xhtml', progression: 0.62 }]);
  assert.deepEqual(t.events.follow, [{ href: 'OEBPS/chapter-2.xhtml', fragment: 'the-view' }]);
});

test('the place left is read from the document as it is scrolled, not from the last position Readium reported', async () => {
  const t = setup({ position: { href: 'OEBPS/chapter-1.xhtml', progression: 0 }, scroll: { scrollTop: 250.2, scrollHeight: 1000 } });
  const followed = t.next('follow');
  t.click(t.make({ href: 'chapter-2.xhtml#the-view' }));
  await followed;
  assert.deepEqual(t.events.internalLink, [{ href: 'OEBPS/chapter-1.xhtml', progression: 0.251 }]);
  const end = setup({ scroll: { scrollTop: 5000, scrollHeight: 1000 } });
  const movedOn = end.next('follow');
  end.click(end.make({ href: 'chapter-2.xhtml' }));
  await movedOn;
  assert.deepEqual(end.events.internalLink, [{ href: 'OEBPS/chapter-1.xhtml', progression: 1 }], 'never past the end');
});

test('a link followed before the reader has a place still moves, with no place to go back to', async () => {
  const t = setup({ position: null });
  const followed = t.next('follow');
  t.click(t.make({ href: 'chapter-2.xhtml' }));
  await followed;
  assert.deepEqual(t.log, ['follow']);
});

test('a link to another site is reported, by pointer and by keyboard, and never followed', async () => {
  const t = setup();
  const external = { 'data-external-href': 'https://example.org/lantern-walk' };
  for (const detail of [1, 0]) {
    const reported = t.next('externalLink');
    const result = t.click(t.make(external), { detail });
    assert.equal(result.prevented && result.stopped, true, 'the click is ours: the browser does not follow it');
    await reported;
  }
  assert.deepEqual(t.events.externalLink, ['https://example.org/lantern-walk', 'https://example.org/lantern-walk']);
  assert.deepEqual(t.log, ['externalLink', 'externalLink'], 'no place is left and nothing is followed');
  const withHref = t.next('externalLink');
  t.click(t.make({ href: 'https://example.org/other' }));
  await withHref;
  assert.deepEqual(t.events.externalLink.at(-1), 'https://example.org/other', 'an http link that kept its href is reported as well');
});

test('a link to another site can be reached by Tab, is a link, and Enter on it asks once; one that is not another site stays inert', async () => {
  const t = setup({ loading: true });
  const attributes = (anchor: Anchor) => ({ tabindex: anchor.getAttribute('tabindex'), role: anchor.getAttribute('role'), href: anchor.getAttribute('href') });
  const external = t.make({ 'data-external-href': 'https://example.org/lantern-walk' });
  const mail = t.make({ 'data-external-href': 'mailto:a@example.org' });
  const labelled = t.make({ 'data-external-href': 'https://example.org/x', role: 'doc-noteref' });
  const script = t.make({ 'data-external-href': 'javascript:alert(1)' });
  const here = t.make({ 'data-external-href': 'chapter-2.xhtml' });
  const plain = t.make({ href: '#a' });
  assert.deepEqual(attributes(external), { tabindex: null, role: null, href: null }, 'nothing is changed before the document has loaded');
  t.loaded();
  assert.deepEqual(attributes(external), { tabindex: '0', role: 'link', href: null }, 'a tab stop and the role of a link, and no href for anyone to follow');
  assert.deepEqual(attributes(mail), { tabindex: '0', role: 'link', href: null });
  assert.deepEqual(attributes(labelled), { tabindex: '0', role: 'doc-noteref', href: null }, 'a role the book gave it is kept');
  for (const inert of [script, here]) assert.deepEqual(attributes(inert), { tabindex: null, role: null, href: null }, 'an address that is not another site stays inert and unfocusable');
  assert.deepEqual(attributes(plain), { tabindex: null, role: null, href: '#a' }, 'a link with an href is not touched');

  const reported = t.next('externalLink');
  const result = t.keyDown(external);
  assert.equal(result.prevented && result.stopped, true, 'Enter is ours: nothing else acts on it');
  await reported;
  assert.deepEqual(t.events.externalLink, ['https://example.org/lantern-walk'], 'asked once');
  assert.deepEqual(t.log, ['externalLink'], 'no place is left and nothing is followed');
  t.keyDown(mail);
  assert.deepEqual(t.events.externalLink, ['https://example.org/lantern-walk', 'mailto:a@example.org']);

  const untouched = { stopped: false, prevented: false };
  assert.deepEqual(t.keyDown(external, { key: ' ' }), untouched, 'Space does not open a link');
  assert.deepEqual(t.keyDown(external, { key: 'a' }), untouched);
  assert.deepEqual(t.keyDown(external, { repeat: true }), untouched, 'a held key asks once');
  assert.deepEqual(t.keyDown(external, { isComposing: true }), untouched, 'Enter that ends an input method composition');
  assert.deepEqual(t.keyDown(external, { isTrusted: false }), untouched, "a script's key press");
  assert.deepEqual(t.keyDown(script), untouched, 'an address that is not another site');
  assert.deepEqual(t.keyDown(here), untouched);
  assert.deepEqual(t.keyDown(plain), untouched, 'a link with an href is left to its click, which is reported once');
  assert.deepEqual(t.keyDown({ closest: () => null }), untouched, 'not on a link');
  assert.deepEqual(t.keyDown({}), untouched, 'a target that is not an element');
  assert.equal(t.events.externalLink.length, 2);
});

test('a document that has already loaded when it is attached has its links made reachable at once', () => {
  const t = setup({ existing: [{ 'data-external-href': 'https://example.org/x' }, { 'data-external-href': 'javascript:alert(1)' }] });
  assert.deepEqual(
    t.existing.map((a) => a.getAttribute('tabindex')),
    ['0', null],
  );
});

test('what is not a link of the book, or not the reader\'s own click, is left alone', () => {
  const t = setup({ notes: { a: 'x' } });
  const untouched = { stopped: false, prevented: false };
  assert.deepEqual(t.click(t.make({ href: 'images/map.png' })), untouched, 'a resource that is not a chapter');
  assert.deepEqual(t.click(t.make({ href: 'javascript:alert(1)' })), untouched);
  assert.deepEqual(t.click(t.make({ 'data-external-href': 'javascript:alert(1)' })), untouched, 'a kept address that is not a web address');
  assert.deepEqual(t.click(t.make({ href: '#a' }), { isTrusted: false }), untouched, 'a script\'s click');
  assert.deepEqual(t.click({ closest: () => null }), untouched, 'not on a link');
  assert.deepEqual(t.click({}), untouched, 'a target that is not an element');
  assert.deepEqual(t.log, []);
});

test('a drag that selects text and ends on a link does not follow it', () => {
  const t = setup({ notes: { a: 'x' }, selectionCollapsed: false });
  const untouched = { stopped: false, prevented: false };
  assert.deepEqual(t.click(t.make({ href: '#a' })), untouched);
  assert.deepEqual(t.pointerUp(t.make({ href: '#a' })), untouched);
  assert.deepEqual(t.log, []);
});

test('Readium does not see the pointer that activates a link of the book, so it cannot follow it itself', () => {
  const t = setup();
  assert.equal(t.pointerUp(t.make({ href: 'chapter-2.xhtml#a' })).stopped, true);
  assert.equal(t.pointerUp(t.make({ href: '#a' })).stopped, true, 'a link within the chapter too');
  assert.equal(t.pointerUp(t.make({ 'data-external-href': 'https://example.org/x' })).stopped, true, 'a link to another site is reported once, by us');
  assert.equal(t.pointerUp({ closest: () => null }).stopped, false, 'a pointer on text goes on');
  assert.equal(t.pointerUp(t.make({ href: '#a' }), { isPrimary: false }).stopped, false);
  assert.equal(t.pointerUp(t.make({ href: '#a' }), { button: 2 }).stopped, false);
});

test('a newer activation wins over a note still being read', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async () => {
    await gate;
    return new Response('<html/>', { status: 200, headers: { 'Content-Type': 'application/xhtml+xml' } });
  }) as typeof fetch;
  (globalThis as { DOMParser?: unknown }).DOMParser = class {
    parseFromString() {
      return { body: {}, getElementsByTagName: () => [], getElementById: () => el('p', text('Late note.')) };
    }
  };
  const t = setup({ notes: { here: 'Quick note.' } });
  t.click(t.make(noteref('notes.xhtml#slow')));
  const shown = t.next('footnote');
  t.click(t.make(noteref('#here')));
  await shown;
  release();
  const followed = t.next('follow');
  t.click(t.make({ href: 'chapter-2.xhtml' }));
  await followed;
  assert.deepEqual(t.events.footnote, ['Quick note.'], 'the late note is dropped');
});

test('focus goes back to the reference that opened the note, once', async () => {
  const t = setup({ notes: { 'note-2': 'A note.' } });
  const shown = t.next('footnote');
  t.click(t.make(noteref('#note-2')));
  await shown;
  t.links.restoreFocus();
  assert.equal(t.focusedCount(), 1);
  t.links.restoreFocus();
  assert.equal(t.focusedCount(), 1, 'there is nothing more to give focus back to');
  const other = setup();
  other.links.restoreFocus();
  assert.equal(other.focusedCount(), 0, 'no note was opened');
});

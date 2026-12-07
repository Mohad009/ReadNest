// The EPUB reader's moves (DES-0003, Behaviour 1, 4, 8 and I20; T-0020 fix round 2): a move to the start of the chapter the reader is
// already in must reach that start. Readium Navigator 2.10.0 answers such a move with success and does nothing (loadLocator goes to a
// progression only above 0), which left a link to the whole chapter, `href="#"`, Contents on the current chapter, a bookmark and Back at the
// very top where they were. The real adapter runs here over a stand-in for Readium's `go` that keeps that rule, and a stand-in for the
// chapter on screen whose scrolling reports the place as Readium's scroll listener does. Nothing waits for time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { EpubNavigator } from '@readium/navigator';
import { Locator, LocatorLocations } from '@readium/shared';
import { DOMParser } from '@xmldom/xmldom';
import { createEpubAdapter } from '../src/features/reader/adapters/epub.ts';
import type { FrameAppearance, FramePosition, SearchDone } from '../src/lib/contracts.ts';
import type { ReaderAdapter } from '../src/features/reader/adapters/types.ts';

const HEIGHT = 10_000;
const ANCHORS: Record<string, number> = { deep: 6_000 };
const TYPE = 'application/xhtml+xml';

type Listeners = { positionChanged(locator: Locator): void };
type Sim = { href: string; scrollTop: number; goes: Locator[]; listeners: Listeners | null; busy: number };

/** The chapter on screen: its scroll position, which reports the place when it is set, as the content document's scroll does. */
function installNavigator(sim: Sim): () => void {
  const proto = EpubNavigator.prototype as unknown as Record<string, unknown>;
  const saved = { load: proto.load, go: proto.go, cframes: Object.getOwnPropertyDescriptor(proto, '_cframes') };
  const report = (): void =>
    sim.listeners?.positionChanged(new Locator({ href: sim.href, type: TYPE, locations: new LocatorLocations({ progression: sim.scrollTop / HEIGHT }) }));
  const scroller = {
    scrollHeight: HEIGHT,
    get scrollTop(): number {
      return sim.scrollTop;
    },
    set scrollTop(value: number) {
      sim.scrollTop = Math.max(0, Math.min(HEIGHT, value));
      report();
    },
  };
  const doc = { readyState: 'loading', scrollingElement: scroller, body: null, addEventListener: () => undefined, removeEventListener: () => undefined };
  proto.load = async function (this: { listeners: Listeners }) {
    sim.listeners = this.listeners;
  };
  // Readium 2.10.0 EpubNavigator.go and loadLocator, as far as the chapter on screen goes: another chapter loads at its start; an
  // element id or a progression above 0 scrolls; a locator with neither reports success and leaves the chapter where it is.
  proto.go = function (locator: Locator, _animated: boolean, cb: (ok: boolean) => void) {
    // Readium answers false, and does nothing, while an earlier move is still settling (EpubNavigator.ts: `if(this._isNavigating) { cb(false); return; }`).
    if (sim.busy > 0) {
      sim.busy -= 1;
      cb(false);
      return;
    }
    sim.goes.push(locator);
    if (locator.href !== sim.href) {
      sim.href = locator.href;
      sim.scrollTop = 0;
      report();
    }
    const id = locator.locations.fragments[0];
    const progression = locator.locations.progression;
    if (id !== undefined && ANCHORS[id] !== undefined) scroller.scrollTop = ANCHORS[id];
    else if (progression !== undefined && progression > 0) scroller.scrollTop = progression * HEIGHT;
    cb(true);
  };
  Object.defineProperty(proto, '_cframes', { configurable: true, get: () => [{ iframe: { contentWindow: { document: doc } } }] });
  return () => {
    proto.load = saved.load;
    proto.go = saved.go;
    if (saved.cframes !== undefined) Object.defineProperty(proto, '_cframes', saved.cframes);
  };
}

const MANIFEST = {
  metadata: { title: 'Moves' },
  readingOrder: ['c1.xhtml', 'c2.xhtml', 'c3.xhtml'].map((href) => ({ href, type: TYPE })),
  toc: [
    { title: 'One', href: 'c1.xhtml' },
    { title: 'Two', href: 'c2.xhtml' },
    { title: 'Deep in two', href: 'c2.xhtml#deep' },
  ],
};

const APPEARANCE = { colours: { canvas: '#ffffff', link: '#166534' } } as unknown as FrameAppearance;

const globals = globalThis as unknown as Record<string, unknown>;
const kept: Record<string, unknown> = {};
let uninstall: (() => void) | null = null;
const sim: Sim = { href: 'c2.xhtml', scrollTop: 0, goes: [], listeners: null, busy: 0 };
const searchDone: SearchDone[] = [];
const reported: { position: FramePosition; moved: boolean }[] = [];
let adapter: ReaderAdapter;

before(async () => {
  for (const name of ['document', 'getComputedStyle', 'ResizeObserver', 'fetch', 'DOMParser']) kept[name] = globals[name];
  globals.document = {
    body: { style: {} },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 8 }) }), style: {} }),
  };
  globals.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globals.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  // The manifest, and a chapter for the search, each with the word "needle" in it.
  globals.fetch = async (url: string) =>
    url.endsWith('publication.json')
      ? new Response(JSON.stringify(MANIFEST), { status: 200 })
      : new Response(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>one needle in ${url.slice(-8)}</p></body></html>`, { status: 200, headers: { 'Content-Type': 'application/xhtml+xml' } });
  globals.DOMParser = class {
    parseFromString(markup: string, type: string): unknown {
      const doc = new DOMParser().parseFromString(markup, type) as unknown as { body?: unknown; getElementsByTagName(name: string): ArrayLike<unknown> };
      doc.body = doc.getElementsByTagName('body')[0] ?? null;
      return doc;
    }
  };
  uninstall = installNavigator(sim);
  const container = { replaceChildren: () => undefined, clientWidth: 800, clientHeight: 600, parentElement: { clientWidth: 800, clientHeight: 600 } };
  adapter = createEpubAdapter({
    container: container as unknown as HTMLElement,
    baseUrl: 'http://127.0.0.1:4010/r/grant/',
    events: {
      position: (position: FramePosition, moved: boolean) => reported.push({ position, moved }),
      externalLink: () => undefined,
      unavailable: () => undefined,
      searchProgress: () => undefined,
      searchDone: (done: SearchDone) => searchDone.push(done),
    } as never,
  });
  await adapter.open({ appearance: APPEARANCE, direction: 'book', start: null } as never);
});

after(async () => {
  await adapter.dispose();
  uninstall?.();
  for (const name of Object.keys(kept)) {
    if (kept[name] === undefined) delete globals[name];
    else globals[name] = kept[name];
  }
});

/** The reader is in chapter two, `scrolled` of the way down it, and what was reported before is forgotten. */
function readerAt(scrolled: number): void {
  sim.href = 'c2.xhtml';
  sim.scrollTop = scrolled * HEIGHT;
  sim.goes.length = 0;
  reported.length = 0;
}

const last = () => reported[reported.length - 1];

test('choosing in Contents the chapter the reader is in goes to its start, and that start is the place reported and saved', async () => {
  readerAt(0.4);
  await adapter.navigate({ kind: 'contents', id: '1' });
  assert.equal(sim.scrollTop, 0, 'the chapter is at its start');
  assert.equal(last()?.position.href, 'c2.xhtml');
  assert.equal(last()?.position.progression, 0, 'the place reported is the start');
  assert.equal(last()?.moved, true, 'a choice of the reader is saved');
});

test('Back or a bookmark at the very top of the chapter the reader is in goes to the top', async () => {
  readerAt(0.7);
  await adapter.navigate({ kind: 'place', href: 'c2.xhtml', progression: 0 });
  assert.equal(sim.scrollTop, 0);
  assert.equal(last()?.position.progression, 0);
  assert.equal(last()?.moved, true);
});

test('a link to the whole chapter the reader is in (no fragment, as c2.xhtml and href="#" are) goes to its start', async () => {
  readerAt(0.55);
  await adapter.navigate({ kind: 'place', href: 'c2.xhtml', progression: 0 });
  assert.equal(sim.goes.length, 1, 'one move');
  assert.equal(sim.scrollTop, 0);
});

test('Back to a place lower in the chapter, a Contents entry with a fragment, and another chapter are not sent to the start', async () => {
  readerAt(0);
  await adapter.navigate({ kind: 'place', href: 'c2.xhtml', progression: 0.3 });
  assert.equal(sim.scrollTop, 3_000, 'a progression above 0 is where Readium put it');
  assert.equal(last()?.position.progression, 0.3);
  await adapter.navigate({ kind: 'contents', id: '2' });
  assert.equal(sim.scrollTop, ANCHORS.deep, 'a fragment is where Readium put it');
  await adapter.navigate({ kind: 'place', href: 'c3.xhtml', progression: 0 });
  assert.equal(sim.href, 'c3.xhtml');
  assert.equal(sim.scrollTop, 0);
  assert.equal(last()?.position.href, 'c3.xhtml');
  assert.equal(last()?.position.progression, 0);
});

test('a chapter that is already at its start is left alone and reports nothing', async () => {
  readerAt(0);
  await adapter.navigate({ kind: 'contents', id: '1' });
  assert.equal(sim.scrollTop, 0);
  assert.equal(reported.length, 0, 'nothing scrolled, so nothing is reported');
});

test('the Readium rule this relies on is still there: a progression is gone to only above 0 (on an upgrade, check this fix)', () => {
  const source = readFileSync(new URL('../node_modules/@readium/navigator/src/epub/EpubNavigator.ts', import.meta.url), 'utf8');
  assert.match(source, /const hasProgression = progression && progression > 0;\s+if\(hasProgression\)[\s\S]{0,200}"go_progression"[\s\S]{0,120}else done = true;/);
});

/** The adapter searches "needle" (one match in each of the three chapters) and the results are in. */
async function searched(): Promise<void> {
  searchDone.length = 0;
  adapter.search(7, 'needle');
  for (let waited = 0; waited < 2_000 && searchDone.length === 0; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(searchDone[0]?.count, 3, 'one result in each chapter');
}

/** Waits (at most 2 s) until the chapter on screen is `href`. */
async function arrivesAt(href: string): Promise<void> {
  for (let waited = 0; waited < 2_000 && sim.href !== href; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('R-0009/F5: a search result chosen while Readium is still moving is reached, not dropped (Readium answers false and does nothing)', async () => {
  await searched();
  readerAt(0);
  sim.busy = 1;
  void adapter.markSearch(7, 2); // the result in c3.xhtml
  await arrivesAt('c3.xhtml');
  assert.equal(sim.href, 'c3.xhtml', 'the reader is in the chapter of the result');
  assert.equal(last()?.moved, false, 'a search result shown is not the reader own move');
});

test('R-0009/F5: when results are chosen one after another while Readium moves, the latest one is where the reader ends', async () => {
  await searched();
  readerAt(0);
  sim.busy = 2;
  void adapter.markSearch(7, 2); // c3.xhtml
  void adapter.markSearch(7, 0); // c1.xhtml, chosen last
  await arrivesAt('c1.xhtml');
  assert.equal(sim.href, 'c1.xhtml');
  assert.equal(sim.goes.some((locator) => locator.href === 'c3.xhtml'), false, 'the earlier choice is not gone to after the later one');
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('R-0010/5: cancelling the search stops a result move that waits for Readium', async () => {
  await searched();
  readerAt(0);
  sim.busy = 3;
  void adapter.markSearch(7, 2); // c3.xhtml, turned away three times before Readium would take it
  await pause(50);
  adapter.cancelSearch(7);
  await pause(1_000);
  assert.equal(sim.href, 'c2.xhtml', 'the reader stays where they are');
  assert.equal(sim.goes.length, 0);
  sim.busy = 0;
});

test('R-0010/5: starting another search stops a result move that waits for Readium', async () => {
  await searched();
  readerAt(0);
  sim.busy = 3;
  void adapter.markSearch(7, 2);
  await pause(50);
  searchDone.length = 0;
  adapter.search(8, 'needle');
  await pause(1_000);
  assert.equal(sim.href, 'c2.xhtml');
  assert.equal(sim.goes.length, 0);
  sim.busy = 0;
  adapter.cancelSearch(8);
});

test('R-0010/5: cancelling the search does not stop the reader own move that is queued behind it', async () => {
  await searched();
  readerAt(0);
  sim.busy = 3;
  void adapter.markSearch(7, 2);
  await pause(50);
  const own = adapter.navigate({ kind: 'place', href: 'c1.xhtml', progression: 0 });
  adapter.cancelSearch(7);
  await own;
  assert.equal(sim.href, 'c1.xhtml', 'the reader own move is made');
  assert.equal(sim.goes.some((locator) => locator.href === 'c3.xhtml'), false);
  assert.equal(last()?.moved, true);
  sim.busy = 0;
});

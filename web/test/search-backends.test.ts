// The places a search runs (DES-0003, Behaviour 6; T-0019): the TXT backend searches the app document's own text, the frame backend turns the
// reader's actions into the three messages the frame is sent, and the PDF page text and search read a page the way the text layer holds it.
// All of it without a page: the DOM parts (marking, scrolling) are the browser journey's (AC-003-6).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppToFrameMessage, SearchDone, SearchEntry, SearchProgress } from '../src/lib/contracts.ts';
import { createFrameSearch } from '../src/features/search/frame-search.ts';
import { createTxtSearch } from '../src/features/search/txt-search.ts';
import type { SearchSink } from '../src/features/search/use-search.ts';
import { createPdfSearch } from '../src/features/reader/adapters/pdf-search.ts';
import { pageTextOf, type PageText } from '../src/features/reader/adapters/pdf-text.ts';

/**
 * Replaces the page's timer (what the PDF search yields to the page with) by one the test turns by hand, for as long as `body` runs, and gives
 * `body` a `drive` that goes on until the search has nothing left to do but wait for something the test holds back (a gate) or has ended.
 * No wait on real time decides anything the tests assert.
 */
async function withHandTimers<T>(body: (drive: () => Promise<void>) => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  const queued: (() => void)[] = [];
  globalThis.setTimeout = ((callback: () => void) => {
    queued.push(callback);
    return 0;
  }) as unknown as typeof setTimeout;
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const drive = async (): Promise<void> => {
    for (let i = 0; i < 5000; i += 1) {
      await settle(); // every promise that can go on has gone on
      const go = queued.splice(0);
      if (go.length === 0) return;
      for (const callback of go) callback();
    }
  };
  try {
    return await body(drive);
  } finally {
    globalThis.setTimeout = real;
  }
}

type Reported = { kind: 'progress' | 'done'; id: number; count: number; capped: boolean; results: SearchEntry[]; failed?: boolean };

function sinkOf(): { sink: SearchSink; reported: Reported[] } {
  const reported: Reported[] = [];
  return {
    reported,
    sink: {
      progress: (id, count, capped, results) => reported.push({ kind: 'progress', id, count, capped, results }),
      done: (id, count, capped, results, failed) => reported.push({ kind: 'done', id, count, capped, results, failed }),
    },
  };
}

test('the TXT backend searches its own text, reports the matches, and shows a result by its offsets in the text', async () => {
  const text = 'The old keeper lit the lamp.\n\nThe OLD   KEEPER slept.';
  const shown: [number, number][] = [];
  let cleared = 0;
  const hand = turns();
  const backend = createTxtSearch({ text, show: (start, end) => shown.push([start, end]), clearMark: () => (cleared += 1), yieldToPage: hand.yieldToPage });
  const { sink, reported } = sinkOf();
  backend.start(1, 'old keeper', sink);
  await hand.finish();
  const done = reported.find((r) => r.kind === 'done');
  assert.ok(done, 'the search ended');
  assert.deepEqual([done.id, done.count, done.capped, done.failed], [1, 2, false, false]);
  assert.deepEqual(done.results.map((r) => r.match), ['old keeper', 'OLD KEEPER']);
  assert.ok(done.results.every((r) => r.label === ''), 'a TXT result has no chapter or page');
  backend.mark(1, 1);
  assert.deepEqual(shown, [[text.indexOf('OLD'), text.indexOf('OLD') + 'OLD   KEEPER'.length]]);
  backend.mark(2, 0);
  backend.mark(1, 7);
  assert.equal(shown.length, 1, 'a result of another search, or that does not exist, shows nothing');
  assert.ok(cleared >= 1, 'a search takes the last mark off when it starts');
});

/** A yield the test turns by hand: `turn` lets every search that is waiting for the page go on one step. */
function turns() {
  const waiting: (() => void)[] = [];
  const hand = {
    yieldToPage: (): Promise<void> => new Promise((resolve) => waiting.push(resolve)),
    async turn(times = 1): Promise<void> {
      for (let i = 0; i < times; i += 1) {
        for (const go of waiting.splice(0)) go();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    async finish(): Promise<void> {
      for (let i = 0; i < 5000; i += 1) {
        await hand.turn();
        if (waiting.length === 0) return;
      }
    },
  };
  return hand;
}

test('the TXT backend: cancelling reports nothing more and takes the mark off; a new search replaces the one running', async () => {
  const text = 'abcdefghij '.repeat(3000);
  let cleared = 0;
  const hand = turns();
  const backend = createTxtSearch({ text, show: () => undefined, clearMark: () => (cleared += 1), chunk: 1000, budgetMs: 0, yieldToPage: hand.yieldToPage });
  const first = sinkOf();
  backend.start(1, 'zebra', first.sink);
  await hand.turn(5);
  backend.cancel(1);
  assert.equal(cleared, 2, 'the mark is taken off when the search starts and again when it is cancelled');
  await hand.finish();
  assert.equal(first.reported.length, 0, 'a cancelled search reports nothing more, and never says it is done');

  const second = sinkOf();
  const third = sinkOf();
  backend.start(2, 'zebra', second.sink);
  await hand.turn(3);
  backend.start(3, 'abcdefghij', third.sink);
  await hand.finish();
  assert.equal(second.reported.length, 0, 'the search that was replaced never reports');
  const done = third.reported.find((r) => r.kind === 'done');
  assert.deepEqual([done?.id, done?.count, done?.capped], [3, 1000, true], 'the new search runs to its end');
});

test('the TXT backend ends a search of a very long text as capped at 1,000 matches', async () => {
  const hand = turns();
  const backend = createTxtSearch({ text: 'needle '.repeat(5000), show: () => undefined, clearMark: () => undefined, yieldToPage: hand.yieldToPage });
  const { sink, reported } = sinkOf();
  backend.start(1, 'needle', sink);
  await hand.finish();
  const total = reported.reduce((n, r) => n + r.results.length, 0);
  const done = reported.find((r) => r.kind === 'done');
  assert.equal(total, 1000);
  assert.deepEqual([done?.count, done?.capped], [1000, true]);
});

test('the frame backend sends the query, the cancel and the mark as the three messages, and nothing else', () => {
  const sent: AppToFrameMessage[] = [];
  const backend = createFrameSearch((message) => sent.push(message));
  const { sink } = sinkOf();
  backend.start(3, 'old keeper', sink);
  backend.mark(3, 7);
  backend.cancel(3);
  backend.cancel(0);
  assert.deepEqual(sent, [
    { type: 'search', id: 3, query: 'old keeper' },
    { type: 'search-mark', id: 3, index: 7 },
    { type: 'search-cancel', id: 3 },
  ]);
});

// ---- the text of a PDF page -------------------------------------------------------------------------------------------------------

const VIEW = [0, 0, 612, 792];
const item = (str: string, y: number, hasEOL = false) => ({ str, hasEOL, transform: [11, 0, 0, 11, 72, y], height: 11 });

test('a PDF page is read as its items, a new line after each line, and an offset maps to the text layer, which has no new lines', () => {
  const page = pageTextOf([item('Chapter 1. The reeds', 740, true), item('1.1 The river kept ', 700), item('its own notebook', 700, true), { str: '', hasEOL: true }, item('1.2 Each morning', 600, true), { hasEOL: false }], VIEW);
  assert.equal(page.text, 'Chapter 1. The reeds\n1.1 The river kept its own notebook\n\n1.2 Each morning\n');
  const at = page.text.indexOf('river');
  assert.equal(page.domOffset(at), 'Chapter 1. The reeds1.1 The '.length);
  assert.equal(page.domOffset(0), 0);
  assert.equal(page.domOffset(page.text.length), 'Chapter 1. The reeds1.1 The river kept its own notebook1.2 Each morning'.length);
  assert.ok(page.offsetY(0) < page.offsetY(at) && page.offsetY(at) < page.offsetY(page.text.indexOf('Each')), 'lower on the page, further down');
  assert.ok(page.offsetY(0) >= 0 && page.offsetY(page.text.length) <= 1);
  assert.equal(pageTextOf([], VIEW).offsetY(0), 0);
});

function pdfHost(pages: string[][], gate?: Promise<void>) {
  const events: { progress: SearchProgress[]; done: SearchDone[] } = { progress: [], done: [] };
  const shown: { page: number; start: number; end: number }[] = [];
  const asked: number[] = [];
  let cleared = 0;
  const host = {
    pageCount: () => pages.length,
    async pageText(page: number): Promise<PageText | null> {
      asked.push(page);
      if (page === 2 && gate !== undefined) await gate;
      const lines = pages[page - 1];
      return lines === undefined ? null : pageTextOf(lines.map((line, i) => item(line, 700 - i * 22, true)), VIEW);
    },
    async show(place: { page: number }, start: number, end: number) {
      shown.push({ page: place.page, start, end });
    },
    clearMark: () => {
      cleared += 1;
    },
    events: { progress: (p: SearchProgress) => events.progress.push(p), done: (d: SearchDone) => events.done.push(d) },
  };
  return { host, events, shown, asked, cleared: () => cleared };
}

const RIVER = [['Chapter 1. The reeds', '1.1 The river kept its own notebook'], ['Chapter 2. The ferry', '2.1 Each morning'], ['Chapter 3. The bend']];

test('a PDF is searched page by page: each result has its page as the label and place, and a mark goes to the match in the text layer', async () => {
  const { host, events, shown } = pdfHost(RIVER);
  const search = createPdfSearch(host);
  await withHandTimers(async (drive) => {
    search.start(1, 'chapter');
    await drive();
  });
  assert.equal(events.done.length, 1, 'the search ended');
  const results = [...events.progress.flatMap((p) => p.results), ...events.done.flatMap((d) => d.results)];
  assert.deepEqual(results.map((r) => [r.label, r.match, 'page' in r.place ? r.place.page : null]), [['Page 1', 'Chapter', 1], ['Page 2', 'Chapter', 2], ['Page 3', 'Chapter', 3]]);
  assert.deepEqual(results.map((r) => r.after), [' 1. The reeds 1.1 The river kept its own notebook', ' 2. The ferry 2.1 Each morning', ' 3. The bend']);
  assert.deepEqual([events.done[0].id, events.done[0].count, events.done[0].failed], [1, 3, false]);
  await search.mark(1, 1);
  assert.deepEqual(shown, [{ page: 2, start: 0, end: 'Chapter'.length }]);
  await search.mark(2, 0);
  assert.equal(shown.length, 1, 'a result of another search shows nothing');
});

test('a PDF search whose page cannot be read ends as failed, with the results before it', async () => {
  const { host, events } = pdfHost([['needle'], ['needle']]);
  const search = createPdfSearch({ ...host, pageCount: () => 3 });
  await withHandTimers(async (drive) => {
    search.start(1, 'needle');
    await drive();
  });
  assert.equal(events.done.length, 1, 'the search ended');
  const results = [...events.progress.flatMap((p) => p.results), ...events.done.flatMap((d) => d.results)];
  assert.equal(results.length, 2);
  assert.deepEqual([events.done[0].failed, events.done[0].count], [true, 2]);
});

test('cancelling a PDF search, or starting a new one, ends the first: it reports nothing more, and the mark is taken off', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { host, events, asked, cleared } = pdfHost(RIVER, gate);
  const search = createPdfSearch(host);
  await withHandTimers(async (drive) => {
    search.start(1, 'chapter');
    await drive(); // the search is at the gate, reading page 2
    assert.deepEqual(asked, [1, 2], 'the search was reading page 2 when it was cancelled');
    search.cancel(1);
    assert.ok(cleared() >= 2, 'the mark is taken off by the new search and by the cancel');
    release();
    await drive(); // the work is driven to its end before anything is said not to have happened
  });
  assert.deepEqual(asked, [1, 2], 'a cancelled search reads no more pages');
  assert.equal(events.done.length, 0, 'the cancelled search never says it is done');
  assert.equal(events.progress.flatMap((p) => p.results).filter((r) => 'page' in r.place && r.place.page > 1).length, 0, 'and finds nothing after the cancel');

  const second = pdfHost(RIVER);
  const again = createPdfSearch(second.host);
  await withHandTimers(async (drive) => {
    again.start(1, 'chapter');
    again.start(2, 'bend');
    await drive();
  });
  assert.deepEqual(second.events.done.map((d) => [d.id, d.count]), [[2, 1]], 'only the latest search reports');
  await withHandTimers(async (drive) => {
    again.dispose();
    again.start(3, 'bend');
    await drive();
  });
  assert.equal(second.events.done.length, 1, 'a disposed search starts nothing');
});

// ---- the page field follows a shown result (T-0019, fix after AC-003-6 failed on the PDF page field) --------------------------------------

test('showing a result tells the reader which one before the frame is sent the message that moves the view, so the page field does not trail the page on screen', () => {
  const log: string[] = [];
  const backend = createFrameSearch(
    (message) => log.push(`send ${message.type}`),
    (id, index) => log.push(`shown ${id}/${index}`),
  );
  backend.start(2, 'chapter', sinkOf().sink);
  backend.mark(2, 2);
  backend.cancel(2);
  assert.deepEqual(log, ['send search', 'shown 2/2', 'send search-mark', 'send search-cancel']);
});

test('a PDF result asked for after another is the one shown, even when the earlier one reads its page more slowly', async () => {
  const { host, events, shown } = pdfHost(RIVER);
  let release: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gating = false;
  const search = createPdfSearch({
    ...host,
    async pageText(page: number) {
      if (page === 2 && gating) await slow; // page 2's text arrives after page 3's: the reader pressed Next twice
      return host.pageText(page);
    },
  });
  await withHandTimers(async (drive) => {
    search.start(1, 'chapter');
    await drive();
  });
  assert.equal(events.done[0]?.count, 3);
  gating = true;
  const older = search.mark(1, 1);
  const newer = search.mark(1, 2);
  await newer;
  release();
  await older;
  assert.deepEqual(shown.map((s) => s.page), [3], 'only page 3, the latest result asked for, is shown; page 2 does not take the view back');
});

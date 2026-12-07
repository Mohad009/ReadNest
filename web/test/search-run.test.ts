// The search engine (DES-0003, Behaviour 6; T-0019): it searches a book's units one after the other in steps that give the page back, keeps
// at most 1,000 matches and says when there were more, reports in batches, ends as failed when a unit cannot be read (the matches found
// before stay), and stops at once when it is cancelled: a cancelled search reports nothing more and loads nothing more.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_LIMIT, runSearch, type Found, type SearchSource, type SearchUnit } from '../src/features/search/run-search.ts';

type Place = { unit: number; start: number };

function unitOf(index: number, text: string, label = `Chapter ${index + 1}`): SearchUnit<Place> {
  return { text, label, place: (start) => ({ unit: index, start }) };
}

function sourceOf(texts: string[], onLoad?: (index: number) => void): SearchSource<Place> {
  return {
    count: texts.length,
    async load(index) {
      onLoad?.(index);
      return unitOf(index, texts[index]);
    },
  };
}

/** A clock that moves by `tick` milliseconds each time it is read, and a yield that counts the turns it gives the page. */
function harness(options: { tick?: number; cancelAfterYields?: number } = {}) {
  let time = 0;
  const state = { yields: 0, cancelled: false, progress: [] as { batch: Found<Place>[]; count: number; capped: boolean }[] };
  return {
    state,
    run: {
      cancelled: () => state.cancelled,
      yieldToPage: async () => {
        state.yields += 1;
        if (options.cancelAfterYields !== undefined && state.yields >= options.cancelAfterYields) state.cancelled = true;
      },
      now: () => {
        time += options.tick ?? 0;
        return time;
      },
      budgetMs: 8,
      flushMs: 120,
      chunk: 65_536,
      limit: SEARCH_LIMIT,
      progress: (batch: Found<Place>[], count: number, capped: boolean) => state.progress.push({ batch, count, capped }),
    },
  };
}

test('every unit is searched in order, and each match has its context, its label and its place', async () => {
  const { run, state } = harness();
  const texts = ['Nothing here.', 'The old keeper lit the lamp. The OLD KEEPER slept.', 'No match.', 'An old   keeper again.'];
  const outcome = await runSearch({ ...run, query: '  old keeper ', source: sourceOf(texts) });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.count, 3);
  assert.equal(outcome.capped, false);
  const all = [...state.progress.flatMap((p) => p.batch), ...outcome.batch];
  assert.deepEqual(
    all.map((f) => [f.unit, f.start, f.exact, f.entry.label]),
    [
      [1, 4, 'old keeper', 'Chapter 2'],
      [1, 33, 'OLD KEEPER', 'Chapter 2'],
      [3, 3, 'old   keeper', 'Chapter 4'],
    ],
  );
  assert.deepEqual(all[0].entry, { before: 'The ', match: 'old keeper', after: ' lit the lamp. The OLD KEEPER slept.', label: 'Chapter 2' });
  assert.deepEqual(all[2].entry, { before: 'An ', match: 'old keeper', after: ' again.', label: 'Chapter 4' });
  assert.deepEqual(all[2].place, { unit: 3, start: 3 });
});

test('Arabic diacritics and tatweel are ignored in both the text and the query', async () => {
  const { run } = harness();
  const text = 'كَانَ عَلَى الرَّفِّ كِتَابٌ قَدِيمٌ، وَعَلَى غِلَافِهِ صُورَةُ الـمـنـارة.';
  const books = await runSearch({ ...run, query: 'كتاب', source: sourceOf([text]) });
  assert.equal(books.count, 1);
  assert.equal(books.batch[0].exact, 'كِتَابٌ');
  const lighthouse = await runSearch({ ...run, query: 'المنارة', source: sourceOf([text]) });
  assert.equal(lighthouse.batch[0].exact, 'الـمـنـارة');
  const none = await runSearch({ ...run, query: 'ـ', source: sourceOf([text]) });
  assert.deepEqual([none.status, none.count], ['done', 0], 'a query of nothing but ignored characters finds nothing');
});

test('at most 1,000 matches are kept, and one more makes the search capped', async () => {
  const { run, state } = harness();
  const chapters = Array.from({ length: 5 }, () => 'needle '.repeat(300));
  let loads = 0;
  const outcome = await runSearch({ ...run, query: 'needle', source: sourceOf(chapters, () => (loads += 1)) });
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.count, SEARCH_LIMIT);
  assert.equal(outcome.capped, true);
  assert.equal(state.progress.flatMap((p) => p.batch).length + outcome.batch.length, SEARCH_LIMIT);
  assert.equal(loads, 4, 'the fifth chapter is never needed: the 1,001st match is in the fourth');

  const exact = await runSearch({ ...run, query: 'needle', source: sourceOf(['needle '.repeat(SEARCH_LIMIT)]) });
  assert.deepEqual([exact.count, exact.capped], [SEARCH_LIMIT, false], 'exactly 1,000 is not capped');
});

test('a long text is searched in pieces, with a turn given to the page between them, and finds a match that crosses a cut', async () => {
  const { run, state } = harness({ tick: 5 });
  const text = `${'abcdefghij '.repeat(40)}needle in the haystack ${'klmnopqrst '.repeat(40)}`;
  const outcome = await runSearch({ ...run, chunk: 7, budgetMs: 8, query: 'needle in the', source: sourceOf([text]) });
  assert.equal(outcome.count, 1);
  assert.equal([...state.progress.flatMap((p) => p.batch), ...outcome.batch][0].exact, 'needle in the');
  assert.ok(state.yields > 10, `the page was given a turn many times (${state.yields})`);
});

test('matches are reported in batches while the search runs; the last batch is in the outcome', async () => {
  const { run, state } = harness({ tick: 100 });
  const outcome = await runSearch({ ...run, flushMs: 120, query: 'a', source: sourceOf(['a', 'a', 'a', 'a', 'a', 'a']) });
  assert.ok(state.progress.length >= 2, 'reported more than once');
  assert.equal(state.progress[0].count, state.progress[0].batch.length);
  const reported = state.progress.reduce((n, p) => n + p.batch.length, 0);
  assert.equal(reported + outcome.batch.length, 6);
  assert.equal(outcome.count, 6);
});

test('cancelling stops the search at once: nothing more is loaded or reported', async () => {
  const { run, state } = harness();
  const loaded: number[] = [];
  const source: SearchSource<Place> = {
    count: 50,
    async load(index) {
      loaded.push(index);
      if (index === 2) state.cancelled = true; // the reader typed a new query while chapter 3 loaded
      return unitOf(index, 'needle needle');
    },
  };
  const outcome = await runSearch({ ...run, query: 'needle', source });
  assert.equal(outcome.status, 'canceled');
  assert.deepEqual(loaded, [0, 1, 2], 'no chapter after the one that was loading');
  assert.equal(outcome.batch.some((f) => f.unit === 2), false, 'what the cancelled chapter held is not kept');
});

test('cancelling while a long text is being searched stops it at the next turn given to the page', async () => {
  const { run, state } = harness({ tick: 10, cancelAfterYields: 3 });
  const text = 'needle '.repeat(100_000);
  const outcome = await runSearch({ ...run, chunk: 50, query: 'needle', source: sourceOf([text]) });
  assert.equal(outcome.status, 'canceled');
  assert.equal(state.yields, 3, 'it gave the page its turns and stopped at the third');
  assert.ok(outcome.count < SEARCH_LIMIT, 'it did not run on to the end');
});

test('a unit that cannot be read ends the search as failed, and the matches found before stay', async () => {
  const { run } = harness();
  const refused: SearchSource<Place> = {
    count: 3,
    async load(index) {
      if (index === 1) throw new Error('the resource did not load');
      return unitOf(index, 'a needle');
    },
  };
  const thrown = await runSearch({ ...run, query: 'needle', source: refused });
  assert.equal(thrown.status, 'failed');
  assert.equal(thrown.count, 1);
  assert.equal(thrown.batch.length, 1, 'the match of the first chapter is in the outcome');

  const empty: SearchSource<Place> = { count: 2, load: async (index) => (index === 0 ? unitOf(0, 'needle') : null) };
  const missing = await runSearch({ ...run, query: 'needle', source: empty });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.count, 1);
});

test('a book with nothing in it, or no unit, is searched to a clean end with no matches', async () => {
  const { run } = harness();
  assert.deepEqual((({ status, count }) => ({ status, count }))(await runSearch({ ...run, query: 'x', source: sourceOf([]) })), { status: 'done', count: 0 });
  assert.deepEqual((({ status, count }) => ({ status, count }))(await runSearch({ ...run, query: 'x', source: sourceOf(['', '']) })), { status: 'done', count: 0 });
});

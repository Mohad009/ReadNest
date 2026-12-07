// What the search panel shows (DES-0003, Interfaces: UI states; T-0019): idle, running with its count so far, done, no results, canceled and
// failed with Retry; typing cancels a running search; only the latest search counts; the count line; Previous and Next wrap round.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_RESULTS_MAX, type SearchEntry } from '../src/lib/contracts.ts';
import { countLabel, initialSearch, searchQuery, searchReducer, stepResult, type SearchAction, type SearchState } from '../src/features/search/search-model.ts';

const entry = (n: number): SearchEntry => ({ before: `before ${n} `, match: 'needle', after: ` after ${n}`, label: '' });
const run = (actions: SearchAction[], from: SearchState = initialSearch): SearchState => actions.reduce(searchReducer, from);

test('a query is 1 to 200 characters after trimming', () => {
  assert.equal(searchQuery('  needle  '), 'needle');
  assert.equal(searchQuery('   '), null);
  assert.equal(searchQuery(''), null);
  assert.equal(searchQuery('x'.repeat(200)), 'x'.repeat(200));
  assert.equal(searchQuery(`  ${'x'.repeat(200)}  `), 'x'.repeat(200));
  assert.equal(searchQuery('x'.repeat(201)), null);
});

test('a search goes from running, with its count so far, to done', () => {
  let state = run([{ type: 'draft', text: 'needle' }, { type: 'start', id: 1, query: 'needle' }]);
  assert.deepEqual([state.phase, state.count, state.results.length], ['running', 0, 0]);
  state = run([{ type: 'progress', id: 1, count: 2, capped: false, results: [entry(1), entry(2)] }], state);
  assert.deepEqual([state.phase, state.count, state.results.length], ['running', 2, 2]);
  state = run([{ type: 'done', id: 1, count: 3, capped: false, results: [entry(3)], failed: false }], state);
  assert.deepEqual([state.phase, state.count, state.results.length, state.capped], ['done', 3, 3, false]);
  assert.equal(state.query, 'needle');
});

test('a search with no match is done with a count of 0, which the panel says as "No matches for …"', () => {
  const state = run([{ type: 'start', id: 1, query: 'quokka lantern' }, { type: 'done', id: 1, count: 0, capped: false, results: [], failed: false }]);
  assert.deepEqual([state.phase, state.count, state.results.length, state.query], ['done', 0, 0, 'quokka lantern']);
});

test('messages of a search that was replaced or canceled are ignored: only the latest search counts', () => {
  let state = run([{ type: 'start', id: 1, query: 'old' }, { type: 'start', id: 2, query: 'new' }]);
  state = run([{ type: 'progress', id: 1, count: 5, capped: false, results: [entry(1)] }, { type: 'done', id: 1, count: 5, capped: false, results: [], failed: false }], state);
  assert.deepEqual([state.run, state.phase, state.count, state.results.length], [2, 'running', 0, 0], 'the first search no longer reports');
  state = run([{ type: 'cancel' }, { type: 'done', id: 2, count: 1, capped: false, results: [entry(1)], failed: false }], state);
  assert.deepEqual([state.phase, state.results.length], ['canceled', 0], 'nor does one that was canceled');
});

test('typing a new query cancels the running search and shows nothing of what it had found; emptying the field clears everything', () => {
  let state = run([{ type: 'start', id: 1, query: 'old' }, { type: 'progress', id: 1, count: 1, capped: false, results: [entry(1)] }]);
  state = run([{ type: 'draft', text: 'ol' }], state);
  assert.deepEqual([state.phase, state.count, state.results.length, state.draft], ['canceled', 0, 0, 'ol']);
  state = run([{ type: 'start', id: 2, query: 'ol' }, { type: 'done', id: 2, count: 1, capped: false, results: [entry(1)], failed: false }, { type: 'mark', index: 0 }], state);
  assert.equal(state.current, 0);
  state = run([{ type: 'draft', text: 'o' }], state);
  assert.deepEqual([state.phase, state.results.length, state.current], ['done', 1, 0], 'editing the field after a search ended leaves its results where they are');
  state = run([{ type: 'draft', text: '  ' }], state);
  assert.deepEqual([state.phase, state.results.length, state.current, state.draft, state.run], ['idle', 0, null, '  ', 2]);
});

test('a search that fails keeps the results found before and says so, and a new search starts clean', () => {
  let state = run([{ type: 'start', id: 1, query: 'needle' }, { type: 'progress', id: 1, count: 2, capped: false, results: [entry(1), entry(2)] }]);
  state = run([{ type: 'done', id: 1, count: 2, capped: false, results: [], failed: true }], state);
  assert.deepEqual([state.phase, state.count, state.results.length], ['failed', 2, 2]);
  state = run([{ type: 'start', id: 2, query: state.query }], state);
  assert.deepEqual([state.phase, state.count, state.results.length, state.current], ['running', 0, 0, null]);
});

test('no more than 1,000 results are held, and a capped count is 1,000+', () => {
  const many = Array.from({ length: 600 }, (_, i) => entry(i));
  let state = run([{ type: 'start', id: 1, query: 'needle' }, { type: 'progress', id: 1, count: 600, capped: false, results: many }]);
  state = run([{ type: 'done', id: 1, count: 1000, capped: true, results: [...many, ...many], failed: false }], state);
  assert.equal(state.results.length, SEARCH_RESULTS_MAX);
  assert.deepEqual([state.count, state.capped], [SEARCH_RESULTS_MAX, true]);
  assert.equal(countLabel(state.count, state.capped), '1,000+ matches');
});

test('the count line reads 1 match, 12 matches and 1,000+ matches', () => {
  assert.equal(countLabel(1, false), '1 match');
  assert.equal(countLabel(12, false), '12 matches');
  assert.equal(countLabel(0, false), '0 matches');
  assert.equal(countLabel(1000, false), '1,000 matches');
  assert.equal(countLabel(1000, true), '1,000+ matches');
});

test('marking a result that is not in the list is ignored, and Previous and Next wrap round', () => {
  const state = run([{ type: 'start', id: 1, query: 'needle' }, { type: 'done', id: 1, count: 3, capped: false, results: [entry(1), entry(2), entry(3)], failed: false }]);
  assert.equal(run([{ type: 'mark', index: 3 }], state).current, null);
  assert.equal(run([{ type: 'mark', index: -1 }], state).current, null);
  assert.equal(run([{ type: 'mark', index: 2 }, { type: 'mark', index: null }], state).current, null);
  assert.equal(stepResult(null, 3, 1), 0, 'Next from nothing is the first');
  assert.equal(stepResult(null, 3, -1), 2, 'Previous from nothing is the last');
  assert.equal(stepResult(0, 3, 1), 1);
  assert.equal(stepResult(2, 3, 1), 0, 'Next after the last wraps to the first');
  assert.equal(stepResult(0, 3, -1), 2, 'Previous before the first wraps to the last');
  assert.equal(stepResult(1, 3, -1), 0);
  assert.equal(stepResult(null, 0, 1), null);
});

test('closing the search resets it but keeps the count of searches, so a late message of an earlier one is still ignored', () => {
  const state = run([{ type: 'start', id: 4, query: 'needle' }, { type: 'reset' }, { type: 'done', id: 4, count: 1, capped: false, results: [entry(1)], failed: false }]);
  assert.deepEqual([state.phase, state.run, state.results.length, state.draft], ['idle', 4, 0, '']);
});

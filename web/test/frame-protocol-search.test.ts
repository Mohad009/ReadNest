// The search messages between the app and the frame (DES-0003, Business rules: frame messages; T-0019): read strictly, from fixed type lists.
// `search-progress` and `search-done` go frame to app; `search`, `search-cancel` and `search-mark` go app to frame. Anything else, or a field
// of the wrong kind or size, reads as null.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_TO_FRAME_TYPES, FRAME_TO_APP_TYPES, SEARCH_CONTEXT_MAX, SEARCH_LABEL_MAX, SEARCH_MATCH_MAX, SEARCH_QUERY_MAX, SEARCH_RESULTS_MAX } from '../src/lib/contracts.ts';
import { readAppMessage, readFrameMessage } from '../src/features/reader/frame-protocol.ts';

const epubResult = { before: 'the ', match: 'old keeper', after: ' lit the lamp', label: 'Chapter 2. The hilltop', place: { href: 'OEBPS/chapter-2.xhtml', progression: 0.25 } };
const pdfResult = { before: '', match: 'Chapter', after: ' 1. The reeds', label: 'Page 1', place: { page: 1, offset_y: 0.05 } };
const progress = { type: 'search-progress', id: 3, count: 2, capped: false, results: [epubResult, pdfResult] };

test('the new types are on the lists', () => {
  for (const type of ['search-progress', 'search-done']) assert.ok((FRAME_TO_APP_TYPES as readonly string[]).includes(type), type);
  for (const type of ['search', 'search-cancel', 'search-mark']) assert.ok((APP_TO_FRAME_TYPES as readonly string[]).includes(type), type);
});

test('the app reads search-progress and search-done: the id, the count, whether it is capped, and each result with its place', () => {
  assert.deepEqual(readFrameMessage({ ...progress, extra: 1, results: [{ ...epubResult, extra: 1 }, pdfResult] }), progress);
  assert.deepEqual(readFrameMessage({ type: 'search-progress', id: 1, count: 0, capped: false, results: [] }), { type: 'search-progress', id: 1, count: 0, capped: false, results: [] });
  const done = { type: 'search-done', id: 3, count: 1000, capped: true, failed: false, results: [{ ...epubResult, before: '', after: '', label: '' }] };
  assert.deepEqual(readFrameMessage(done), done);
  assert.deepEqual(readFrameMessage({ ...done, failed: true }), { ...done, failed: true });
  assert.deepEqual(readFrameMessage({ type: 'search-done', id: 9, count: 5, capped: false, failed: false, results: [] }), { type: 'search-done', id: 9, count: 5, capped: false, failed: false, results: [] }, 'the count is the total, the results the last ones');
});

test('a search-progress or search-done with a field of the wrong kind or size is not read', () => {
  const bad: Record<string, unknown>[] = [
    { ...progress, id: 0 },
    { ...progress, id: -1 },
    { ...progress, id: 1.5 },
    { ...progress, id: '3' },
    { ...progress, id: undefined },
    { ...progress, count: -1 },
    { ...progress, count: 1001 },
    { ...progress, count: 1.5 },
    { ...progress, count: 1 }, // more results than the count says there are
    { ...progress, capped: 'yes' },
    { ...progress, capped: undefined },
    { ...progress, results: 'none' },
    { ...progress, results: null },
    { ...progress, count: 1000, results: Array.from({ length: 1001 }, () => epubResult) },
    { ...progress, results: [epubResult, null] },
    { ...progress, results: [{ ...epubResult, before: 'x'.repeat(SEARCH_CONTEXT_MAX + 1) }, pdfResult] },
    { ...progress, results: [{ ...epubResult, after: 'x'.repeat(SEARCH_CONTEXT_MAX + 1) }, pdfResult] },
    { ...progress, results: [{ ...epubResult, before: 5 }, pdfResult] },
    { ...progress, results: [{ ...epubResult, match: '' }, pdfResult] },
    { ...progress, results: [{ ...epubResult, match: 'x'.repeat(SEARCH_MATCH_MAX + 1) }, pdfResult] },
    { ...progress, results: [{ ...epubResult, label: 'x'.repeat(SEARCH_LABEL_MAX + 1) }, pdfResult] },
    { ...progress, results: [{ ...epubResult, label: undefined }, pdfResult] },
    { ...progress, results: [{ ...epubResult, place: undefined }, pdfResult] },
    { ...progress, results: [{ ...epubResult, place: { href: '', progression: 0.1 } }, pdfResult] },
    { ...progress, results: [{ ...epubResult, place: { href: 'a.xhtml', progression: 2 } }, pdfResult] },
    { ...progress, results: [{ ...epubResult, place: { href: 'x'.repeat(1025), progression: 0.1 } }, pdfResult] },
    { ...progress, results: [epubResult, { ...pdfResult, place: { page: 0, offset_y: 0 } }] },
    { ...progress, results: [epubResult, { ...pdfResult, place: { page: 1.5, offset_y: 0 } }] },
    { ...progress, results: [epubResult, { ...pdfResult, place: { page: 1, offset_y: 1.5 } }] },
    { ...progress, results: [epubResult, { ...pdfResult, place: { page: 1_000_001, offset_y: 0 } }] },
  ];
  for (const message of bad) assert.equal(readFrameMessage(message), null, JSON.stringify(message).slice(0, 160));
  for (const message of bad) assert.equal(readFrameMessage({ ...message, type: 'search-done', failed: false }), null, `done: ${JSON.stringify(message).slice(0, 160)}`);
  assert.equal(readFrameMessage({ type: 'search-done', id: 3, count: 0, capped: false, results: [] }), null, 'search-done says whether it failed');
  assert.equal(readFrameMessage({ type: 'search-done', id: 3, count: 0, capped: false, failed: 'no', results: [] }), null);
});

test('the frame reads search with a query of 1 to 200 characters after trimming, and the trimmed query is what it gets', () => {
  assert.deepEqual(readAppMessage({ type: 'search', id: 4, query: 'old keeper' }), { type: 'search', id: 4, query: 'old keeper' });
  assert.deepEqual(readAppMessage({ type: 'search', id: 4, query: '  old keeper \n' }), { type: 'search', id: 4, query: 'old keeper' });
  assert.deepEqual(readAppMessage({ type: 'search', id: 1, query: 'x'.repeat(SEARCH_QUERY_MAX) }), { type: 'search', id: 1, query: 'x'.repeat(SEARCH_QUERY_MAX) });
  assert.deepEqual(readAppMessage({ type: 'search', id: 1, query: `  ${'x'.repeat(SEARCH_QUERY_MAX)}  `, extra: true }), { type: 'search', id: 1, query: 'x'.repeat(SEARCH_QUERY_MAX) });
  assert.deepEqual(readAppMessage({ type: 'search', id: 1, query: 'كتاب' }), { type: 'search', id: 1, query: 'كتاب' });
  const bad: Record<string, unknown>[] = [
    { type: 'search', id: 4, query: '' },
    { type: 'search', id: 4, query: '   \t ' },
    { type: 'search', id: 4, query: 'x'.repeat(SEARCH_QUERY_MAX + 1) },
    { type: 'search', id: 4, query: `${' '.repeat(2 * SEARCH_QUERY_MAX)}x` },
    { type: 'search', id: 4, query: 5 },
    { type: 'search', id: 4, query: null },
    { type: 'search', id: 4 },
    { type: 'search', id: 0, query: 'x' },
    { type: 'search', id: 1.5, query: 'x' },
    { type: 'search', id: '4', query: 'x' },
    { type: 'search', query: 'x' },
  ];
  for (const message of bad) assert.equal(readAppMessage(message), null, JSON.stringify(message).slice(0, 120));
});

test('the frame reads search-cancel and search-mark with a whole-number id and, for a mark, a result index below 1,000', () => {
  assert.deepEqual(readAppMessage({ type: 'search-cancel', id: 4, extra: 1 }), { type: 'search-cancel', id: 4 });
  assert.deepEqual(readAppMessage({ type: 'search-mark', id: 4, index: 0 }), { type: 'search-mark', id: 4, index: 0 });
  assert.deepEqual(readAppMessage({ type: 'search-mark', id: 4, index: SEARCH_RESULTS_MAX - 1 }), { type: 'search-mark', id: 4, index: 999 });
  const bad: Record<string, unknown>[] = [
    { type: 'search-cancel', id: 0 },
    { type: 'search-cancel', id: '4' },
    { type: 'search-cancel' },
    { type: 'search-mark', id: 4, index: -1 },
    { type: 'search-mark', id: 4, index: 1000 },
    { type: 'search-mark', id: 4, index: 1.5 },
    { type: 'search-mark', id: 4, index: '1' },
    { type: 'search-mark', id: 4 },
    { type: 'search-mark', id: 0, index: 1 },
    { type: 'search-mark', index: 1 },
  ];
  for (const message of bad) assert.equal(readAppMessage(message), null, JSON.stringify(message));
});

test('search messages go only in their own direction: the frame does not read what it sends, and the app does not read what it sends', () => {
  assert.equal(readAppMessage(progress), null);
  assert.equal(readAppMessage({ type: 'search-done', id: 1, count: 0, capped: false, failed: false, results: [] }), null);
  assert.equal(readFrameMessage({ type: 'search', id: 1, query: 'x' }), null);
  assert.equal(readFrameMessage({ type: 'search-cancel', id: 1 }), null);
  assert.equal(readFrameMessage({ type: 'search-mark', id: 1, index: 0 }), null);
});

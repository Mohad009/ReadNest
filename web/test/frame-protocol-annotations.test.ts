// The highlight messages between the app and the frame (DES-0003, Business rules: frame messages; T-0018): read strictly, from fixed
// type lists. `selection`, `highlight-activated` and `decorations-status` go frame to app; `decorations`, `go-range` and
// `clear-selection` go app to frame. Anything else, or a field of the wrong kind or size, reads as null.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_TO_FRAME_TYPES, FRAME_TO_APP_TYPES } from '../src/lib/contracts.ts';
import { readAppMessage, readFrameMessage, readHighlightRange } from '../src/features/reader/frame-protocol.ts';

const place = {
  href: 'OEBPS/chapter-2.xhtml',
  progression: 0.25,
  range: { start: 10, end: 30 },
  quote: { exact: 'the old keeper lit it', prefix: 'when ', suffix: ' again' },
};

test('the new types are on the lists', () => {
  for (const type of ['selection', 'highlight-activated', 'decorations-status']) assert.ok((FRAME_TO_APP_TYPES as readonly string[]).includes(type), type);
  for (const type of ['decorations', 'go-range', 'clear-selection']) assert.ok((APP_TO_FRAME_TYPES as readonly string[]).includes(type), type);
});

test('the app reads a selection, its clearing, an activated highlight and the unresolved ids', () => {
  assert.deepEqual(readFrameMessage({ type: 'selection', selection: place, extra: 1 }), { type: 'selection', selection: place });
  assert.deepEqual(readFrameMessage({ type: 'selection', selection: null }), { type: 'selection', selection: null });
  assert.deepEqual(readFrameMessage({ type: 'highlight-activated', id: 'id-abc_123' }), { type: 'highlight-activated', id: 'id-abc_123' });
  assert.deepEqual(readFrameMessage({ type: 'decorations-status', unresolved: ['a1', 'b2'] }), { type: 'decorations-status', unresolved: ['a1', 'b2'] });
  assert.deepEqual(readFrameMessage({ type: 'decorations-status', unresolved: [] }), { type: 'decorations-status', unresolved: [] });
});

test('a selection or place with a field of the wrong kind or size is not read', () => {
  const bad: unknown[] = [
    { ...place, href: '' },
    { ...place, href: 'x'.repeat(1025) },
    { ...place, progression: 1.5 },
    { ...place, range: { start: 5, end: 5 } },
    { ...place, range: { start: -1, end: 5 } },
    { ...place, range: { start: 0, end: 4001 } },
    { ...place, range: { start: 0.5, end: 5 } },
    { ...place, quote: { ...place.quote, exact: '' } },
    { ...place, quote: { ...place.quote, exact: 'x'.repeat(4001) } },
    { ...place, quote: { ...place.quote, prefix: 'x'.repeat(65) } },
    { ...place, quote: { ...place.quote, suffix: 5 } },
    { ...place, quote: null },
    null,
    'text',
  ];
  for (const selection of bad) {
    assert.equal(readHighlightRange(selection), null, JSON.stringify(selection)?.slice(0, 60));
    assert.deepEqual(readFrameMessage({ type: 'selection', selection }), selection === null ? { type: 'selection', selection: null } : null);
  }
  assert.equal(readFrameMessage({ type: 'selection' }), null, 'a selection message names its selection, or null');
  for (const id of ['', 'has space', '<script>', 'x'.repeat(129), 7, null]) assert.equal(readFrameMessage({ type: 'highlight-activated', id }), null, String(id));
  assert.equal(readFrameMessage({ type: 'decorations-status', unresolved: ['ok', '<b>'] }), null);
  assert.equal(readFrameMessage({ type: 'decorations-status', unresolved: 'ok' }), null);
});

test('the frame reads decorations (id, colour and place, no note), a go-range and a clear-selection', () => {
  const highlight = { id: 'id-1', color: 'green', ...place };
  assert.deepEqual(readAppMessage({ type: 'decorations', highlights: [highlight], note: 'dropped' }), { type: 'decorations', highlights: [highlight] });
  assert.deepEqual(readAppMessage({ type: 'decorations', highlights: [{ ...highlight, note: 'secret' }] }), { type: 'decorations', highlights: [highlight] }, 'a note is never kept, even if sent');
  assert.deepEqual(readAppMessage({ type: 'decorations', highlights: [] }), { type: 'decorations', highlights: [] });
  assert.deepEqual(readAppMessage({ type: 'go-range', target: place }), { type: 'go-range', target: place });
  assert.deepEqual(readAppMessage({ type: 'clear-selection' }), { type: 'clear-selection' });
  assert.equal(readAppMessage({ type: 'decorations', highlights: [{ ...highlight, color: 'red' }] }), null, 'only the three colours');
  assert.equal(readAppMessage({ type: 'decorations', highlights: [{ ...highlight, id: '' }] }), null);
  assert.equal(readAppMessage({ type: 'decorations', highlights: [{ ...highlight, range: { start: 3, end: 2 } }] }), null);
  assert.equal(readAppMessage({ type: 'decorations', highlights: 'all' }), null);
  assert.equal(readAppMessage({ type: 'decorations', highlights: new Array(5001).fill(highlight) }), null, 'at most 5,000 highlights');
  assert.equal(readAppMessage({ type: 'go-range', target: { ...place, href: '' } }), null);
  assert.equal(readAppMessage({ type: 'go-range' }), null);
});

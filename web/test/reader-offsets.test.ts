// The reading position's arithmetic (DES-0001, Interfaces: TxtLocatorV1 offsets are UTF-16 code units of the normalised text).
// These are the offset measurement and the restore mapping the reader uses; the DOM only supplies rectangles and caret offsets.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { normaliseTxtV1 } from '../src/lib/contracts.ts';
import {
  absoluteOffset,
  anchorOffset,
  locateOffset,
  measureOffset,
  percentRead,
  quoteAt,
  snapOffset,
  splitParagraphs,
  type Paragraph,
} from '../src/features/reader/offsets.ts';

const fixture = (name: string): string => normaliseTxtV1(readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'txt', name), 'utf8'));

test('splitParagraphs: a paragraph is a run of non-blank lines and keeps its single line breaks', () => {
  const text = 'One\ntwo\n\nThree\n\n\n  \nFour';
  const paragraphs = splitParagraphs(text);
  assert.deepEqual(
    paragraphs.map((p) => text.slice(p.start, p.end)),
    ['One\ntwo', 'Three', 'Four'],
  );
  assert.deepEqual(paragraphs[0], { start: 0, end: 7 });
});

test('splitParagraphs: leading and trailing blank lines, an empty text and a text of spaces have no empty paragraph', () => {
  assert.deepEqual(splitParagraphs(''), []);
  assert.deepEqual(splitParagraphs('\n\n  \n'), []);
  const text = '\n\nAlpha\n\n';
  assert.deepEqual(splitParagraphs(text).map((p) => text.slice(p.start, p.end)), ['Alpha']);
});

test('splitParagraphs: paragraphs are in order, never overlap, and their slices are exactly the text between offsets', () => {
  for (const name of ['the-quiet-tide.txt', 'arabic-sample.txt', 'mixed-direction.txt']) {
    const text = fixture(name);
    const paragraphs = splitParagraphs(text);
    assert.ok(paragraphs.length >= 3, name);
    let previousEnd = -1;
    for (const p of paragraphs) {
      assert.ok(p.start > previousEnd, `${name}: ordered`);
      assert.ok(p.end > p.start, `${name}: not empty`);
      assert.notEqual(text.slice(p.start, p.end).trim(), '', `${name}: not blank`);
      previousEnd = p.end;
    }
  }
});

test('locateOffset: an offset inside a paragraph maps to that paragraph and the offset in its text node, and back', () => {
  const text = fixture('arabic-sample.txt');
  const paragraphs = splitParagraphs(text);
  for (const [index, p] of paragraphs.entries()) {
    for (const offset of [p.start, p.start + 1, Math.floor((p.start + p.end) / 2), p.end - 1]) {
      const location = locateOffset(paragraphs, offset);
      assert.deepEqual(location, { index, inner: offset - p.start });
      assert.equal(absoluteOffset(paragraphs[location!.index], location!.inner), offset);
    }
  }
});

test('locateOffset: a blank gap maps to the next paragraph, past the end to the end of the last, below zero to the start', () => {
  const text = 'First\n\nSecond';
  const paragraphs = splitParagraphs(text); // [0,5] and [7,13]
  assert.deepEqual(locateOffset(paragraphs, 5), { index: 0, inner: 5 });
  assert.deepEqual(locateOffset(paragraphs, 6), { index: 1, inner: 0 });
  assert.deepEqual(locateOffset(paragraphs, 7), { index: 1, inner: 0 });
  assert.deepEqual(locateOffset(paragraphs, 13), { index: 1, inner: 6 });
  assert.deepEqual(locateOffset(paragraphs, 99), { index: 1, inner: 6 });
  assert.deepEqual(locateOffset(paragraphs, -4), { index: 0, inner: 0 });
  assert.deepEqual(locateOffset(paragraphs, Number.NaN), { index: 0, inner: 0 });
  assert.equal(locateOffset([], 3), null);
});

// Paragraphs 40 px tall with 24 px between them, the first at y = 100 (viewport coordinates).
const stack = (count: number, scrolled = 0) => {
  const paragraphs: Paragraph[] = Array.from({ length: count }, (_, i) => ({ start: i * 100, end: i * 100 + 80 }));
  const rectOf = (i: number) => ({ top: 100 + i * 64 - scrolled, bottom: 140 + i * 64 - scrolled });
  return { paragraphs, rectOf };
};

test('measureOffset: the first paragraph whose bottom is below the reading line gives the position', () => {
  const { paragraphs, rectOf } = stack(50);
  // The line at 100 + 10 * 64 = 740 is exactly the top of paragraph 10, which starts at 1000.
  assert.equal(measureOffset({ paragraphs, rectOf, lineY: 740, textLength: 5000, caretOffsetIn: () => null }), 1000);
  // Paragraph 9 ends at 100 + 9 * 64 + 40 = 716; a line at 716 is the gap above paragraph 10.
  assert.equal(measureOffset({ paragraphs, rectOf, lineY: 716, textLength: 5000, caretOffsetIn: () => null }), 1000);
});

test('measureOffset: a line inside a paragraph uses the caret offset in that paragraph, and the start when the caret is unknown', () => {
  const { paragraphs, rectOf } = stack(50);
  const lineY = 100 + 3 * 64 + 20; // inside paragraph 3 (starts at 300)
  assert.equal(measureOffset({ paragraphs, rectOf, lineY, textLength: 5000, caretOffsetIn: (i) => (i === 3 ? 25 : null) }), 325);
  assert.equal(measureOffset({ paragraphs, rectOf, lineY, textLength: 5000, caretOffsetIn: () => null }), 300);
  // A caret beyond the paragraph's text is held inside it.
  assert.equal(measureOffset({ paragraphs, rectOf, lineY, textLength: 5000, caretOffsetIn: () => 9999 }), 380);
});

test('measureOffset: above the first paragraph is the start, below every paragraph is the end of the text, and it works scrolled', () => {
  const { paragraphs, rectOf } = stack(10);
  assert.equal(measureOffset({ paragraphs, rectOf, lineY: 10, textLength: 950, caretOffsetIn: () => 7 }), 0);
  assert.equal(measureOffset({ paragraphs, rectOf, lineY: 5000, textLength: 950, caretOffsetIn: () => 7 }), 950);
  assert.equal(measureOffset({ paragraphs: [], rectOf, lineY: 5, textLength: 0, caretOffsetIn: () => 7 }), 0);
  const scrolled = stack(10, 300);
  // Scrolling 300 px brings paragraph 4 (top at 100 + 256 - 300 = 56) under a line at 70.
  assert.equal(measureOffset({ paragraphs: scrolled.paragraphs, rectOf: scrolled.rectOf, lineY: 70, textLength: 950, caretOffsetIn: () => 12 }), 412);
});

test('restore mapping: the offset measured at a line maps back to the same line (measure then locate)', () => {
  const { paragraphs, rectOf } = stack(30);
  for (const lineY of [120, 400, 1000, 1500]) {
    const offset = measureOffset({ paragraphs, rectOf, lineY, textLength: 3000, caretOffsetIn: () => 10 });
    const location = locateOffset(paragraphs, offset);
    assert.ok(location !== null);
    assert.equal(absoluteOffset(paragraphs[location.index], location.inner), offset);
  }
});

test('snapOffset: clamps into the text and never splits a surrogate pair', () => {
  const text = 'a😀b'; // a, high, low, b
  assert.equal(snapOffset(text, 2), 1);
  assert.equal(snapOffset(text, 1), 1);
  assert.equal(snapOffset(text, 3), 3);
  assert.equal(snapOffset(text, -5), 0);
  assert.equal(snapOffset(text, 99), text.length);
  assert.equal(snapOffset(text, 1.9), 1);
});

test('quoteAt: at most 200 characters from the offset, none at the end, never ending in half a surrogate pair', () => {
  const text = `${'x'.repeat(300)}`;
  assert.equal(quoteAt(text, 10).length, 200);
  assert.equal(quoteAt(text, 250), 'x'.repeat(50));
  assert.equal(quoteAt(text, 300), '');
  const emoji = `${'x'.repeat(199)}😀tail`; // the pair straddles the 200 limit
  const quote = quoteAt(emoji, 0);
  assert.equal(quote.length, 199);
  assert.doesNotMatch(quote, /[\ud800-\udbff]$/);
  assert.equal(quoteAt('a😀b', 2), '😀b');
});

test('anchorOffset: the saved offset when the quote matches there, the nearest place the quote occurs when it does not', () => {
  const text = 'alpha beta gamma beta delta';
  assert.equal(anchorOffset(text, 6, 'beta'), 6);
  assert.equal(anchorOffset(text, 6), 6);
  assert.equal(anchorOffset(text, 8, 'beta'), 6);
  assert.equal(anchorOffset(text, 13, 'beta'), 17);
  assert.equal(anchorOffset(text, 3, 'missing'), 3);
  assert.equal(anchorOffset(text, 999, 'delta'), 22);
  assert.equal(anchorOffset(text, 999), text.length);
});

test('percentRead: a whole percentage that reaches 100 only at the end', () => {
  assert.equal(percentRead(0, 1000), 0);
  assert.equal(percentRead(455, 1000), 45);
  assert.equal(percentRead(1000, 1000), 99);
  assert.equal(percentRead(1000, 1000, true), 100);
  assert.equal(percentRead(5, 0), 0);
  assert.equal(percentRead(-3, 100), 0);
});

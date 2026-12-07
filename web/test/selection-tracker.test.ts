// A selection in a chapter that has left the screen is told to be gone (DES-0003, Behaviour 2; T-0018's review). Readium removes a
// chapter's frame when the reader jumps far (FramePoolManager's UPPER_BOUNDARY), and the frame's own `selectionchange` report, which
// waits in a timer of that frame, is lost with it: the app then kept its range, showed the highlight bar and saved a highlight for a
// chapter the reader no longer saw. Seen in Chrome with a 14-chapter EPUB and a jump from chapter 1 to chapter 12 through Contents.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { FrameSelection } from '../src/lib/contracts.ts';
import { createSelectionTracker } from '../src/features/reader/adapters/selection-tracker.ts';

const selection = (start: number): FrameSelection => ({
  href: 'OEBPS/chapter-1.xhtml',
  progression: 0.1,
  range: { start, end: start + 5 },
  quote: { exact: 'hello', prefix: '', suffix: '' },
});

test('a selection whose document is no longer on screen is reported as cleared, once', () => {
  const sent: (FrameSelection | null)[] = [];
  const tracker = createSelectionTracker((value) => sent.push(value));
  const chapter1 = {};
  const chapter2 = {};
  tracker.report(selection(10), chapter1);
  tracker.report(selection(10), chapter1);
  assert.equal(sent.length, 1, 'the same selection is reported once');
  tracker.keepLive([chapter1, chapter2]);
  assert.equal(sent.length, 1, 'a selection in a document still on screen stays, as the reader scrolls');
  tracker.keepLive([chapter2]);
  assert.deepEqual(sent, [selection(10), null], 'a jump that leaves the document tells the app the selection is gone');
  tracker.keepLive([]);
  assert.equal(sent.length, 2, 'and it is told once');
});

test('a selection read again, cleared by the app or collapsed by the reader is tracked as before', () => {
  const sent: (FrameSelection | null)[] = [];
  const tracker = createSelectionTracker((value) => sent.push(value));
  const doc = {};
  tracker.report(selection(1), doc);
  tracker.report(null, doc);
  tracker.keepLive([]);
  assert.deepEqual(sent, [selection(1), null], 'a collapsed selection is reported by its own document, and nothing more is said when the document goes');
  tracker.report(selection(1), doc);
  tracker.cleared();
  tracker.keepLive([]);
  assert.equal(sent.length, 3, 'a selection the app cleared is not reported cleared again');
  tracker.report(selection(1), doc);
  assert.equal(sent.length, 4, 'the next selection is reported even if it is the same range');
});

test('the frame adapter asks the tracker whenever the reader moves or a chapter loads', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'src', 'features', 'reader', 'adapters', 'epub-annotations.ts'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(/refresh\(\) \{\s*selection\.keepLive\(host\.live\(\)\.map\(\(entry\) => entry\.win\.document\)\);/.test(source), 'refresh keeps only a selection in a live document');
  const epub = readFileSync(path.join(import.meta.dirname, '..', 'src', 'features', 'reader', 'adapters', 'epub.ts'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(/positionChanged: \(locator\) => \{\s*report\(locator\);\s*annotations\.refresh\(\);/.test(epub), 'a position change refreshes the annotations');
});

// Findings 2 and 3 of T-0018's review (DES-0003, Behaviour 2, 4 and 10): what choosing a Notes entry does to the sheet, and what the
// highlight bar says about the 4,000-character limit. The readers and their bars are React; here the rule they share is tested, and
// the source is checked to use it in the TXT and the EPUB reader. The browser journeys are the acceptance tests'.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { goToOutcome, NARROW_LAYOUT } from '../src/features/annotations/go-to-highlight.ts';

const root = path.join(import.meta.dirname, '..', 'src', 'features');
const source = (file: string): string => readFileSync(path.join(root, file), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

test('below 1024 px an entry whose passage is shown closes the sheet; one not found stays; from 1024 px the panel stays', () => {
  assert.equal(NARROW_LAYOUT, '(max-width: 1023px)', 'the width at which the Bookmarks panel is a sheet');
  assert.equal(goToOutcome(true, true), 'close-sheet');
  assert.equal(goToOutcome(false, true), 'stay', 'Passage not found has nothing to show: it stays with its actions');
  assert.equal(goToOutcome(true, false), 'stay');
  assert.equal(goToOutcome(false, false), 'stay');
});

test('the TXT and the EPUB reader close the sheet by that rule and offer the highlight actions in the bar at the bottom', () => {
  for (const file of ['reader/reader-page.tsx', 'reader/epub-reader.tsx']) {
    const code = source(file);
    assert.ok(/goToOutcome\([\s\S]*?matchMedia\(NARROW_LAYOUT\)/.test(code), `${file} decides by goToOutcome at the narrow width`);
    assert.ok(/'close-sheet'\) \{\s*setPanel\(null\);\s*controls\.showActions\(item\.key\);/.test(code), `${file} closes the sheet and shows the actions of the entry`);
    assert.ok(code.includes('hideActions()'), `${file} takes the actions bar away when a panel opens`);
  }
});

test('the bar tells the limit as text in the app document, before the reader chooses, and the actions bar offers the three actions', () => {
  const ui = source('annotations/highlight-ui.tsx');
  assert.ok(ui.includes('LIMIT_NOTICE') && ui.includes('limited ?'), 'the highlight bar shows LIMIT_NOTICE when limited');
  assert.ok(source('annotations/highlight-controls.tsx').includes('limited={mayBeCutAtLimit(selection.range)}'), 'limited comes from the range the app received');
  assert.ok(/aria-label="Highlight actions"[\s\S]*<HighlightActions/.test(ui), 'the actions bar offers Change colour, Edit note and Delete');
  assert.ok(/<button[^>]*onClick=\{\(\) => controller\.undo\(notice\.id\)\}>\s*Undo\s*<\/button>/.test(ui), 'Undo is a named button, not a toast');
});

test('R-0009/F1: the notice says that a change needs attention wherever the reader is, with Retry and Discard, and so does the highlight dialog', () => {
  const ui = source('annotations/highlight-ui.tsx');
  assert.ok(ui.includes('needsAttention(state)'), 'the notice lists the changes that need attention, not only the last notice');
  assert.ok(ui.includes('`Needs attention: ${subject.problem'), 'the notice of a failed change says Needs attention, whatever the reader is doing');
  assert.ok(/data-highlight-attention[\s\S]*controller\.retry\(subject\.key\)[\s\S]*onShow\(subject\.key\)/.test(ui), 'the notice offers Retry and Show (R-0010/3: Discard is left to the dialog Show opens and to the Notes panel)');
  assert.ok(/item\.status !== "attention" \? null : [\s\S]*Needs attention[\s\S]*controller\.retry\(item\.key\)[\s\S]*controller\.discard\(item\.key\)[\s\S]*<HighlightActions/.test(ui), 'the dialog says so, with Retry and Discard, above its actions');
});

test('R-0009/F2: a TXT selection with a page break offers no highlight and says why', () => {
  assert.ok(source('reader/txt-highlights.ts').includes('txtSelection('), 'the TXT selection is read by the rule that tells a page break');
  assert.ok(/pageBreak:\s*highlights\.pageBreak/.test(source('reader/reader-page.tsx')), 'the reader gives the highlight controls the page break');
  assert.ok(/PAGE_BREAK_NOTICE/.test(source('annotations/highlight-controls.tsx')), 'the controls say it as text');
});

test('R-0010/3: the bar names the highlight by the start of its quote, bidi-safe, is keyed by it and does not discard; the dialog it opens and the panel do', () => {
  const ui = source('annotations/highlight-ui.tsx');
  const notice = ui.slice(ui.indexOf('export function HighlightNotice'), ui.indexOf('export function NoteEditor'));
  assert.ok(/quoteStart\(quoteOf\(subject\)/.test(notice) && /<bdi[^>]*>\{`“\$\{name\}”`\}<\/bdi>/.test(notice), 'the start of the quote is in a bdi');
  assert.ok(/key=\{subject\.key\}/.test(notice), 'the bar is keyed by its item');
  assert.equal(notice.includes('controller.discard'), false, 'a double click cannot drop two changes: the bar has no Discard');
  assert.ok(/controller\.discard\(item\.key\)/.test(ui), 'the dialog keeps Discard');
  assert.ok(/onShow=\{setActive\}/.test(source('annotations/highlight-controls.tsx')), 'Show opens the dialog of the item, drawn or not');
});

test('R-0010/4: notice and bar are one element that says Saving after Retry and keeps keyboard focus', () => {
  const ui = source('annotations/highlight-ui.tsx');
  const notice = ui.slice(ui.indexOf('export function HighlightNotice'), ui.indexOf('export function NoteEditor'));
  assert.equal(notice.split('data-highlight-attention').length, 2, 'one element, not a notice and a bar');
  assert.ok(notice.includes('Saving…') && notice.includes('setRetrying('), 'Saving… after Retry in the bar');
  assert.ok(/showRef\.current\?\.focus\(\)/.test(notice), 'focus goes to Show when Retry leaves');
});

test('R-0010/2: the readers leave room under the text while the attention bar shows', () => {
  assert.ok(/ResizeObserver/.test(source('annotations/highlight-ui.tsx')), 'the height of the bar is measured');
  for (const file of ['reader/reader-page.tsx', 'reader/epub-reader.tsx']) assert.ok(/height:\s*controls\.room/.test(source(file)), `${file} leaves that room`);
});

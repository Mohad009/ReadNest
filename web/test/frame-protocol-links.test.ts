// The footnote and internal-link messages between the frame and the app (DES-0003, Behaviour 7 and 8, Business rules: frame messages;
// T-0020): read strictly, from fixed type lists. `footnote` and `internal-link` go frame to app, `restore-focus` app to frame. The
// note is untrusted text of 1 to 4,000 characters; anything else, or a field of the wrong kind or size, reads as null.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_TO_FRAME_TYPES, BACK_PLACES_MAX, FOOTNOTE_MAX, FRAME_TO_APP_TYPES } from '../src/lib/contracts.ts';
import { readAppMessage, readFrameMessage } from '../src/features/reader/frame-protocol.ts';

test('the new types are on the lists, and the limits are the design record\'s', () => {
  for (const type of ['footnote', 'internal-link']) assert.ok((FRAME_TO_APP_TYPES as readonly string[]).includes(type), type);
  assert.ok((APP_TO_FRAME_TYPES as readonly string[]).includes('restore-focus'));
  assert.equal(FOOTNOTE_MAX, 4000);
  assert.equal(BACK_PLACES_MAX, 20);
});

test('the app reads a footnote: its text, and only that', () => {
  assert.deepEqual(readFrameMessage({ type: 'footnote', text: 'A second note.' }), { type: 'footnote', text: 'A second note.' });
  assert.deepEqual(readFrameMessage({ type: 'footnote', text: 'A note.', extra: '<b>x</b>', href: 'x' }), { type: 'footnote', text: 'A note.' }, 'a field that is not the text is dropped');
  assert.deepEqual(readFrameMessage({ type: 'footnote', text: 'ملاحظة\nسطر ثان' }), { type: 'footnote', text: 'ملاحظة\nسطر ثان' }, 'right-to-left text and a line break are kept');
  const longest = 'n'.repeat(FOOTNOTE_MAX);
  assert.deepEqual(readFrameMessage({ type: 'footnote', text: longest }), { type: 'footnote', text: longest }, '4,000 characters are read');
});

test('a footnote that is not 1 to 4,000 characters of text is not read', () => {
  const bad: unknown[] = ['n'.repeat(FOOTNOTE_MAX + 1), '', ' ', ' \n\t ', undefined, null, 5, true, ['a note'], { text: 'a note' }];
  for (const text of bad) assert.equal(readFrameMessage({ type: 'footnote', text }), null, JSON.stringify(text)?.slice(0, 40));
  assert.equal(readFrameMessage({ type: 'footnote' }), null, 'no text');
});

test('the app reads an internal link: the place the reader left, as an href and a progression', () => {
  const from = { href: 'OEBPS/chapter-1.xhtml', progression: 0.4 };
  assert.deepEqual(readFrameMessage({ type: 'internal-link', from }), { type: 'internal-link', from });
  assert.deepEqual(readFrameMessage({ type: 'internal-link', from: { ...from, progression: 0 }, extra: 1 }), { type: 'internal-link', from: { ...from, progression: 0 } });
  assert.deepEqual(readFrameMessage({ type: 'internal-link', from: { ...from, progression: 1, quote: 'not kept' } }), { type: 'internal-link', from: { ...from, progression: 1 } });
});

test('an internal link without a proper place is not read', () => {
  const bad: unknown[] = [
    undefined,
    null,
    'OEBPS/chapter-1.xhtml',
    [],
    {},
    { href: 'OEBPS/chapter-1.xhtml' },
    { progression: 0.5 },
    { href: '', progression: 0.5 },
    { href: 5, progression: 0.5 },
    { href: 'x'.repeat(1025), progression: 0.5 },
    { href: 'OEBPS/chapter-1.xhtml', progression: -0.1 },
    { href: 'OEBPS/chapter-1.xhtml', progression: 1.1 },
    { href: 'OEBPS/chapter-1.xhtml', progression: Number.NaN },
    { href: 'OEBPS/chapter-1.xhtml', progression: '0.5' },
  ];
  for (const from of bad) assert.equal(readFrameMessage({ type: 'internal-link', from }), null, JSON.stringify(from));
});

test('the frame reads restore-focus, which carries nothing', () => {
  assert.deepEqual(readAppMessage({ type: 'restore-focus' }), { type: 'restore-focus' });
  assert.deepEqual(readAppMessage({ type: 'restore-focus', selector: 'a' }), { type: 'restore-focus' }, 'no selector or id is read: the frame knows which reference it gave');
});

test('a footnote or internal link is not an app message, and restore-focus is not a frame message', () => {
  assert.equal(readAppMessage({ type: 'footnote', text: 'a note' }), null);
  assert.equal(readAppMessage({ type: 'internal-link', from: { href: 'a.xhtml', progression: 0 } }), null);
  assert.equal(readFrameMessage({ type: 'restore-focus' }), null);
});

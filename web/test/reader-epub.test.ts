// The EPUB reader's pure parts (DES-0002, Behaviour 4, 6 and 7; Locators; I13): the contents list, the reported position and
// overall progression, next and previous chapter, the Readium preferences an appearance becomes, the direction override's
// stylesheet, where a book opens, and the EPUB locator a save sends (DES-0001's save states, unchanged).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PREFERENCES, type EpubLocatorV1, type TxtLocatorV1 } from '../src/lib/contracts.ts';
import { asEpubManifest, bookDirection, chapterTitle, directionStylesheet, EPUB_PROFILE, flattenContents, framePosition, neighbour, readiumPreferences } from '../src/features/reader/adapters/epub-model.ts';
import { appIsDark, frameAppearance, READING_THEMES, resolvedTheme, roundLineHeight, clampFontSize, txtAppearanceStyle } from '../src/features/reader/appearance.ts';
import { percentOf, startOf } from '../src/features/reader/epub-position.ts';
import { locatorOf, pendingKey, readPending } from '../src/features/reader/save-controller.ts';
import { epubOrdinal, initialState, start, step } from '../src/features/reader/save-machine.ts';

const HASH = 'b'.repeat(64);
const ORDER = ['OEBPS/chapter-1.xhtml', 'OEBPS/chapter-2.xhtml', 'OEBPS/chapter-3.xhtml', 'OEBPS/chapter-4.xhtml'];

test('the contents are flattened in order with their depth; untitled or href-less entries are skipped, their children kept', () => {
  const { entries, hrefs } = flattenContents([
    { href: 'OEBPS/chapter-1.xhtml', title: '  Chapter 1.\n The harbour steps ' },
    { title: 'Part two', children: [{ href: 'OEBPS/chapter-2.xhtml#s1', title: 'Chapter 2' }] },
    { href: 'OEBPS/chapter-3.xhtml', title: '' },
    'nonsense',
    { href: 'OEBPS/chapter-4.xhtml', title: 'Chapter 4', children: [{ href: 'OEBPS/chapter-4.xhtml#a', title: 'Deep', children: [] }] },
  ]);
  assert.deepEqual(entries, [
    { id: '0', title: 'Chapter 1. The harbour steps', depth: 0 },
    { id: '1', title: 'Chapter 2', depth: 1 },
    { id: '2', title: 'Chapter 4', depth: 0 },
    { id: '3', title: 'Deep', depth: 1 },
  ]);
  assert.equal(hrefs.get('1'), 'OEBPS/chapter-2.xhtml#s1');
  assert.deepEqual(flattenContents(undefined).entries, []);
  assert.deepEqual(flattenContents({ not: 'a list' }).entries, []);
});

test('a position gives the chapter, the progression within it and an overall progression for display', () => {
  const position = framePosition(ORDER, 'OEBPS/chapter-3.xhtml', 0.5, '  The lantern   swung. ');
  assert.deepEqual(position, { href: 'OEBPS/chapter-3.xhtml', progression: 0.5, total_progression: 0.625, chapter_index: 2, chapter_count: 4, quote: 'The lantern swung.' });
  assert.equal(framePosition(ORDER, 'OEBPS/elsewhere.xhtml', 0.5), null, 'an href outside the reading order is not a position');
  assert.equal(framePosition(ORDER, 'OEBPS/chapter-1.xhtml', 7)?.progression, 1, 'progression is clamped to 0..1');
  assert.equal(framePosition(ORDER, 'OEBPS/chapter-1.xhtml', Number.NaN)?.progression, 0);
  assert.equal(framePosition(ORDER, 'OEBPS/chapter-1.xhtml', 0, 'x'.repeat(500))?.quote?.length, 200, 'the quote is at most 200 characters');
});

test('next and previous chapter follow the reading order and stop at either end', () => {
  assert.equal(neighbour(ORDER, ORDER[1], 1), ORDER[2]);
  assert.equal(neighbour(ORDER, ORDER[1], -1), ORDER[0]);
  assert.equal(neighbour(ORDER, ORDER[0], -1), null);
  assert.equal(neighbour(ORDER, ORDER[3], 1), null);
  assert.equal(neighbour(ORDER, 'missing', 1), null);
});

test('an appearance becomes Readium preferences in scroll mode', () => {
  const appearance = frameAppearance({ theme: 'sepia', font_size: 24, font_family: 'sans', line_height: 1.8, page_width: 'wide' }, false);
  const prefs = readiumPreferences(appearance);
  assert.equal(prefs.scroll, true);
  assert.equal(prefs.fontSize, 1.5, 'text size in Readium scale, 16 px is 1');
  assert.equal(prefs.lineHeight, 1.8);
  assert.match(prefs.fontFamily ?? '', /sans-serif/);
  assert.equal(prefs.optimalLineLength, 85);
  assert.equal(prefs.backgroundColor, READING_THEMES.sepia.canvas);
  assert.equal(prefs.textColor, READING_THEMES.sepia.text);
  assert.equal(readiumPreferences(frameAppearance(DEFAULT_PREFERENCES, false)).fontFamily, null, '"Original" keeps the publisher font');
});

test('"Follow app" resolves to the shell theme; the controls stay within their ranges', () => {
  assert.equal(resolvedTheme('follow', true), 'dark');
  assert.equal(resolvedTheme('follow', false), 'light');
  assert.equal(resolvedTheme('sepia', true), 'sepia');
  assert.equal(appIsDark({ getAttribute: () => 'dark' }, false), true);
  assert.equal(appIsDark({ getAttribute: () => 'light' }, true), false);
  assert.equal(appIsDark({ getAttribute: () => null }, true), true);
  assert.equal(roundLineHeight(1.6500000000000001), 1.65);
  assert.equal(roundLineHeight(2.4), 2);
  assert.equal(roundLineHeight(1.1), 1.3);
  assert.equal(clampFontSize(40), 36);
  assert.equal(clampFontSize(15.4), 16);
  const style = txtAppearanceStyle(frameAppearance({ ...DEFAULT_PREFERENCES, page_width: 'narrow' }, false));
  assert.deepEqual([style.fontSize, style.lineHeight, style.maxWidth], ['22px', '1.65', '50ch']);
  assert.match(style.fontFamily, /serif/, 'TXT "Original" is the platform serif');
});

test('a direction override sets the root direction; "Book" adds nothing; the package direction is read from the manifest', () => {
  assert.equal(directionStylesheet('book'), null);
  assert.match(directionStylesheet('ltr') ?? '', /direction: ltr !important/);
  assert.match(directionStylesheet('rtl') ?? '', /direction: rtl !important/);
  assert.equal(bookDirection({ metadata: { readingProgression: 'rtl' } }), 'rtl');
  assert.equal(bookDirection({ metadata: {} }), 'ltr');
  assert.equal(bookDirection(null), 'ltr');
});

test('a book opens at this tab’s pending save, else at the saved EPUB locator of the same content, else at the start', () => {
  const saved: EpubLocatorV1 = { format: 'epub', schema_version: 1, content_version: HASH, position: { href: ORDER[2], progression: 0.4 } };
  assert.deepEqual(startOf(HASH, saved, null), { href: ORDER[2], progression: 0.4 });
  assert.deepEqual(startOf(HASH, saved, { epub: { href: ORDER[1], progression: 0.1 } }), { href: ORDER[1], progression: 0.1 });
  assert.equal(startOf('c'.repeat(64), saved, null), null, 'a locator of another version of the book is not used');
  const txt: TxtLocatorV1 = { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 4 } };
  assert.equal(startOf(HASH, txt, null), null, 'a locator of another format is not used');
  assert.equal(startOf(HASH, null, null), null);
  assert.equal(percentOf(0.629), 62);
  assert.equal(percentOf(1), 100);
  assert.equal(percentOf(Number.NaN), 0);
});

test('an EPUB save sends an EPUB locator with the href, progression, overall progression and quote', () => {
  const locator = locatorOf({ operation_id: 'op-1-abcdef', expected_revision: 2, offset: epubOrdinal(2, 0.5), quote: 'The lantern', epub: { href: ORDER[2], progression: 0.5, total_progression: 0.625 } }, HASH);
  assert.deepEqual(locator, { format: 'epub', schema_version: 1, content_version: HASH, position: { href: ORDER[2], progression: 0.5 }, total_progression: 0.625, quote: 'The lantern' });
  const txt = locatorOf({ operation_id: 'op-2-abcdef', expected_revision: 0, offset: 12 }, HASH);
  assert.deepEqual(txt, { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 12 } });
});

test('passages compare by an ordinal that orders chapters, then progression; the machine carries the passage to the save', () => {
  assert.ok(epubOrdinal(1, 0) > epubOrdinal(0, 1));
  assert.ok(epubOrdinal(1, 0.5) > epubOrdinal(1, 0.4));
  assert.equal(epubOrdinal(1, 0.5), epubOrdinal(1, 0.5000000001));
  const deps = { newOperationId: () => 'op-9-abcdef' };
  const s0 = start(initialState({ revision: 3, savedOffset: null, pending: null }), 0, deps).state;
  const epub = { href: ORDER[1], progression: 0.25, total_progression: 0.3125 };
  const sent = step(s0, { type: 'position', at: 10_000, position: { offset: epubOrdinal(1, 0.25), epub } }, deps);
  const send = sent.effects.find((effect) => effect.type === 'send');
  assert.ok(send && send.type === 'send');
  assert.deepEqual(send.save.epub, epub);
  assert.equal(send.save.expected_revision, 3);
});

test('a pending EPUB save left in sessionStorage is read back with its passage; a malformed one is dropped', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const book = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
  const epub = { href: ORDER[0], progression: 0.75, total_progression: 0.1875 };
  store.set(pendingKey(book), JSON.stringify({ operation_id: 'op-1-abcdef', expected_revision: 1, offset: epubOrdinal(0, 0.75), epub, content_version: HASH }));
  assert.deepEqual(readPending(storage, book, HASH)?.epub, epub);
  store.set(pendingKey(book), JSON.stringify({ operation_id: 'op-1-abcdef', expected_revision: 1, offset: 1, epub: { href: '', progression: 2 }, content_version: HASH }));
  assert.equal(readPending(storage, book, HASH), null);
});

test('the manifest is read as an EPUB in a reflowable layout, so the navigator honours scroll mode', () => {
  const read = asEpubManifest({ metadata: { title: 'T', readingProgression: 'rtl' }, readingOrder: [] }) as { metadata: Record<string, unknown>; readingOrder: unknown[] };
  assert.deepEqual(read.metadata.conformsTo, [EPUB_PROFILE]);
  assert.equal(read.metadata.layout, 'reflowable');
  assert.equal(read.metadata.readingProgression, 'rtl', 'the rest of the metadata is kept');
  assert.deepEqual(read.readingOrder, []);
  const twice = asEpubManifest(read) as { metadata: { conformsTo: string[] } };
  assert.deepEqual(twice.metadata.conformsTo, [EPUB_PROFILE]);
  assert.equal(asEpubManifest(null), null);
});

test('a position carries the chapter title the contents give: the first entry in that resource, else the nearest one before it', () => {
  const { entries, hrefs } = flattenContents([
    { href: 'OEBPS/chapter-1.xhtml', title: 'Chapter 1' },
    { href: 'OEBPS/chapter-2.xhtml#top', title: 'Chapter 2' },
    { href: 'OEBPS/chapter-2.xhtml#later', title: 'Chapter 2, later' },
    { href: 'OEBPS/chapter-4.xhtml', title: 'Chapter 4' },
  ]);
  assert.equal(chapterTitle(ORDER, entries, hrefs, 'OEBPS/chapter-1.xhtml'), 'Chapter 1');
  assert.equal(chapterTitle(ORDER, entries, hrefs, 'OEBPS/chapter-2.xhtml'), 'Chapter 2', 'the first entry that points into the resource');
  assert.equal(chapterTitle(ORDER, entries, hrefs, 'OEBPS/chapter-3.xhtml'), 'Chapter 2', 'an unnamed resource belongs to the chapter before it');
  assert.equal(chapterTitle(ORDER, [], new Map(), 'OEBPS/chapter-1.xhtml'), undefined);
  assert.equal(chapterTitle(ORDER, entries, hrefs, 'OEBPS/elsewhere.xhtml'), undefined);
  assert.equal(framePosition(ORDER, 'OEBPS/chapter-2.xhtml', 0.5, undefined, 'Chapter 2')?.chapter_title, 'Chapter 2');
});

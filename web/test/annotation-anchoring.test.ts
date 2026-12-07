// Re-anchoring (DES-0003, Data: ranges; I19; T-0018): a highlight is drawn where re-anchoring step 1 or 2 finds its quote, never
// anywhere else; a passage whose quote is not in the text is unresolved. Also what a selection becomes (white space trimmed, 4,000
// characters at most, a quote with 64 characters of context) and the search matching the Notes panel's filter shares with
// in-book search (features/search/match.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMIT_NOTICE, mayBeCutAtLimit, PAGE_BREAK_NOTICE, quoteFor, resolveRange, trimSelection, txtSelection } from '../src/features/annotations/anchoring.ts';
import { fold, findMatches, foldQuery, includesQuery, matchesAny } from '../src/features/search/match.ts';

const TEXT = 'The lantern walked. Passage 2. The old keeper lit the lantern. Passage 3. The old keeper lit the lantern again.';

test('a selection is the passage without white space at its ends, and at most 4,000 characters', () => {
  assert.deepEqual(trimSelection('  hello world  ', 0, 15), { start: 2, end: 13 });
  assert.equal(trimSelection('   \n  ', 0, 6), null, 'only white space is no passage');
  assert.equal(trimSelection('abc', 2, 2), null);
  const long = 'x'.repeat(5000);
  assert.deepEqual(trimSelection(long, 10, 4999), { start: 10, end: 4010 }, 'the first 4,000 characters are kept');
  const pair = `${'x'.repeat(3999)}\u{1F600}tail`;
  assert.deepEqual(trimSelection(pair, 0, pair.length), { start: 0, end: 3999 }, 'never ends in half a surrogate pair');
});

test('a quote holds the passage and up to 64 characters of context each side, in NFC', () => {
  const start = TEXT.indexOf('Passage 3.');
  const quote = quoteFor(TEXT, start, start + 10);
  assert.equal(quote.exact, 'Passage 3.');
  assert.equal(quote.prefix, TEXT.slice(Math.max(0, start - 64), start));
  assert.equal(quote.suffix, TEXT.slice(start + 10, start + 74));
  assert.ok(quote.prefix.length <= 64 && quote.suffix.length <= 64);
  assert.deepEqual(quoteFor('abc', 0, 3), { exact: 'abc', prefix: '', suffix: '' });
  assert.equal(quoteFor('éx', 0, 2).exact, 'é', 'the server stores NFC, so the quote is NFC');
});

test('step 1: the text at the stored range equals the quote, and the highlight is drawn there', () => {
  const start = TEXT.indexOf('Passage 3.');
  const quote = quoteFor(TEXT, start, start + 10);
  assert.deepEqual(resolveRange(TEXT, { start, end: start + 10 }, quote), { start, end: start + 10, step: 1 });
});

test('step 2: the quote is found elsewhere in the same text, by the occurrence whose context matches', () => {
  const lantern = 'the lantern';
  const first = TEXT.indexOf(lantern);
  const second = TEXT.indexOf(lantern, first + 1);
  assert.ok(first >= 0 && second > first);
  // Stored with offsets that now name other text (the book changed before them): the quote is found by its context.
  const quote = quoteFor(TEXT, second, second + lantern.length);
  const found = resolveRange(TEXT, { start: 3, end: 3 + lantern.length }, quote);
  assert.deepEqual(found, { start: second, end: second + lantern.length, step: 2 }, 'the occurrence whose prefix and suffix match, not the nearest');
  // Only the suffix is exact: still accepted, since one of the two matches exactly.
  const partial = { exact: lantern, prefix: 'something else entirely', suffix: quote.suffix };
  assert.equal(resolveRange(TEXT, { start: 0, end: 5 }, partial)?.start, second);
});

test('step 3: a quote that is not in the text, or only where neither context matches, is unresolved and drawn nowhere (I19)', () => {
  const lostExact = 'Words that are nowhere in this book: quokka, zebra and wombat.';
  assert.equal(resolveRange(TEXT, { start: 0, end: lostExact.length }, { exact: lostExact, prefix: 'a', suffix: 'b' }), null, 'not in the book, whatever text is at its stored offsets');
  const wrongContext = { exact: 'the lantern', prefix: 'zzzzzz', suffix: 'qqqqqq' };
  assert.equal(resolveRange(TEXT, { start: 0, end: 11 }, wrongContext), null, 'the words occur, but neither prefix nor suffix matches exactly');
  assert.equal(resolveRange(TEXT, { start: 0, end: 0 }, { exact: '', prefix: '', suffix: '' }), null);
  assert.equal(resolveRange('short', { start: 0, end: 99 }, { exact: 'long', prefix: '', suffix: '' }), null, 'a range past the end of the text');
});

test('a quote stored in NFC finds a text that is not', () => {
  const text = 'café au lait';
  assert.deepEqual(resolveRange(text, { start: 0, end: 5 }, { exact: 'café', prefix: '', suffix: '' }), { start: 0, end: 5, step: 1 });
});

test('search matching ignores case, folds white space and NFC, and ignores Arabic diacritics and tatweel', () => {
  assert.ok(includesQuery('The Old   Keeper\nlit it', foldQuery('old keeper')));
  assert.ok(includesQuery('café', foldQuery('café')), 'NFC on both sides');
  assert.ok(includesQuery('كِتَاب', foldQuery('كتاب')), 'a query without diacritics finds the same word written with them');
  assert.ok(includesQuery('كتاب', foldQuery('كِتَاب')), 'and the other way round');
  assert.ok(includesQuery('كتــاب', foldQuery('كتاب')), 'tatweel is ignored');
  assert.ok(!includesQuery('The old keeper', foldQuery('keeper old')));
  assert.ok(includesQuery('anything', foldQuery('   ')), 'an empty query holds everything');
  assert.ok(matchesAny(['No match here', 'Zinnia: ask Tomas'], 'ZINNIA'), 'the filter is case-insensitive over quote and note');
  assert.ok(!matchesAny(['No match here', ''], 'zinnia'));
});

test('a match maps back to offsets in the original text', () => {
  const source = '  The   Old   keeper كِتَاب lit';
  const folded = fold(source);
  const [match] = findMatches(folded, foldQuery('old keeper'));
  assert.equal(source.slice(match.start, match.end), 'Old   keeper', 'a run of white space inside the match stays inside it');
  const [arabic] = findMatches(folded, foldQuery('كتاب'));
  assert.equal(source.slice(arabic.start, arabic.end), 'كِتَاب');
  assert.deepEqual(findMatches(fold('aaaa'), 'a', 2).length, 2, 'at most `limit` matches');
  assert.deepEqual(findMatches(fold('abc'), ''), []);
});

test('a selection cut at the 4,000-character limit is told to the reader before they choose, however the cut ends', () => {
  const long = 'x'.repeat(5000);
  const cut = trimSelection(long, 0, 5000)!;
  assert.equal(mayBeCutAtLimit(cut), true, 'a plain cut keeps exactly 4,000');
  const pair = `${'x'.repeat(3999)}\u{1F600}tail`;
  assert.equal(mayBeCutAtLimit(trimSelection(pair, 0, pair.length)!), true, 'a cut that leaves out half a surrogate pair keeps 3,999');
  const spaced = `${'x'.repeat(3995)}${' '.repeat(20)}${'y'.repeat(100)}`;
  const trimmed = trimSelection(spaced, 0, spaced.length)!;
  assert.equal(trimmed.end, 3995, 'white space at the cut is left out');
  assert.equal(mayBeCutAtLimit(trimmed), true, 'so a cut that ends in white space is told too');
  assert.equal(mayBeCutAtLimit({ start: 10, end: 400 }), false, 'a short passage is told nothing');
  assert.equal(mayBeCutAtLimit({ start: 0, end: 3899 }), false);
  assert.match(LIMIT_NOTICE, /limited to 4,000 characters/);
  assert.match(LIMIT_NOTICE, /only the first 4,000 are highlighted/);
});

// ---- R-0009/F2: a control character the server refuses (a form feed ends each page of a TXT made from a PDF) ----

// What the server refuses in a quote (records.ts, plainText): C0 controls but tab and line feed.
const REFUSED = /[\u0000-\u0008\u000b-\u001f]/;
const PAGES ='Page one ends here.\n\n\fPage two starts here, and goes on for a while, then it stops.\n\u000bPage three.';

test('R-0009/F2: the prefix and the suffix of a quote are cut at a control character the server refuses, so a passage next to a page break can be saved', () => {
  const start = PAGES.indexOf('Page two');
  const quote = quoteFor(PAGES, start, start + 8);
  assert.equal(quote.exact, 'Page two');
  assert.equal(quote.prefix, '', 'nothing of the page before the form feed');
  assert.equal(quote.suffix, ' starts here, and goes on for a while, then it stops.\n');
  assert.doesNotMatch(`${quote.prefix}${quote.exact}${quote.suffix}`, REFUSED);
  const near = PAGES.indexOf('here, and');
  const inner = quoteFor(PAGES, near, near + 4);
  assert.equal(inner.prefix, 'Page two starts ', 'context after the form feed is kept');
  const before = quoteFor(PAGES, 0, 4);
  assert.equal(before.exact, 'Page');
  assert.equal(before.suffix, ' one ends here.\n\n', 'the suffix stops before the form feed');
  assert.deepEqual(quoteFor('a\tb\nc', 1, 4), { exact: '\tb\n', prefix: 'a', suffix: 'c' }, 'a tab and a line feed are allowed');
});

test('R-0009/F2: a TXT selection on one side of a page break is a highlight; one that contains a refused control character is not, and says why', () => {
  const start = PAGES.indexOf('Page two');
  const ok = txtSelection(PAGES, start, start + 8);
  assert.ok(typeof ok === 'object' && ok !== null);
  assert.deepEqual(ok.range, { start, end: start + 8 });
  assert.equal(ok.quote.prefix, '');
  const across = PAGES.indexOf('here.\n\n') + 2;
  assert.equal(txtSelection(PAGES, across, start + 8), 'page-break', 'the selection itself holds the form feed');
  assert.equal(txtSelection('abc\u0001def', 0, 7), 'page-break');
  assert.equal(PAGE_BREAK_NOTICE, 'Select text on one side of the page break.');
  const edge = PAGES.indexOf('\f');
  const trimmed = txtSelection(PAGES, edge, start + 8);
  assert.ok(typeof trimmed === 'object' && trimmed !== null && trimmed.range.start === start, 'a form feed at the end of a selection is white space and is trimmed, as before');
  assert.equal(txtSelection('   ', 0, 3), null);
  assert.equal(txtSelection('éx', 0, 2), null, 'a text not in NFC cannot be a quote the server holds to the text, as before');
});

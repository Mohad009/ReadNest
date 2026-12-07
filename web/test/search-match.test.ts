// In-book search matching (DES-0003, Behaviour 6; T-0019): the normalising matcher and its mapping back to offsets in the text that was
// searched, with Arabic, mixed-direction and white-space cases, the context shown with a result, and the stepwise scanner that searches a
// long text in pieces and must find what searching the whole text finds. The Notes panel's filter uses the same module.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_CONTEXT_MAX, SEARCH_MATCH_MAX } from '../src/lib/contracts.ts';
import { contextOf, createScanner, findMatches, fold, foldQuery, safeCut } from '../src/features/search/match.ts';

/** What the book writes at each match of `query` in `text`, found the way the reader finds it. */
function written(text: string, query: string): string[] {
  return findMatches(fold(text), foldQuery(query)).map((m) => text.slice(m.start, m.end));
}

function scanned(text: string, query: string, piece: number): { start: number; end: number }[] {
  const scanner = createScanner(foldQuery(query), 1_000_000);
  for (let at = 0; at < text.length; ) {
    const end = safeCut(text, at + piece);
    scanner.push(text.slice(at, end), at);
    at = end;
  }
  return scanner.matches;
}

test('a match ignores case and maps back to the original characters', () => {
  const text = 'The Old   Keeper lit it. THE OLD KEEPER slept.';
  const found = findMatches(fold(text), foldQuery('old keeper'));
  assert.deepEqual(found, [
    { start: 4, end: 16 },
    { start: 29, end: 39 },
  ]);
  assert.deepEqual(written(text, 'old keeper'), ['Old   Keeper', 'OLD KEEPER']);
});

test('runs of white space, of every kind, are one space in the text and in the query', () => {
  const text = 'one  \n\t two,  one two, one\r\n\r\ntwo';
  assert.deepEqual(written(text, 'one two'), ['one  \n\t two', 'one two', 'one\r\n\r\ntwo']);
  assert.deepEqual(written(text, '  one   \t two  '), ['one  \n\t two', 'one two', 'one\r\n\r\ntwo'], 'the query is trimmed and folded the same way');
  assert.deepEqual(written('a b', 'a  b'), ['a b']);
  assert.deepEqual(written('end\n', 'end'), ['end']);
});

test('text is compared in NFC: a decomposed letter in the book finds the composed one in the query, and the other way round', () => {
  const decomposed = 'café au lait';
  assert.deepEqual(written(decomposed, 'café'), ['café'], 'the match covers the whole decomposed character');
  assert.deepEqual(written('café au lait', 'café'), ['café']);
  assert.deepEqual(findMatches(fold(decomposed), foldQuery('café')), [{ start: 0, end: 5 }]);
});

test('Arabic: a query without diacritics finds the word written with them, and the other way round', () => {
  const text = 'كَانَ عَلَى الرَّفِّ كِتَابٌ قَدِيمٌ، وَفَتَحَتْ مَهَا الكِتَابَ.';
  assert.deepEqual(written(text, 'كتاب'), ['كِتَابٌ', 'كِتَابَ'], 'the match includes the marks on its last letter');
  assert.deepEqual(written(text, 'الرف'), ['الرَّفِّ']);
  assert.deepEqual(written('كتاب جديد', 'كِتَابٌ'), ['كتاب'], 'diacritics in the query are ignored too');
  assert.deepEqual(written(text, 'كان على'), ['كَانَ عَلَى'], 'a phrase over a space');
  for (const mark of ['ً', 'ُ', 'ّ', 'ٟ', 'ٰ']) {
    assert.deepEqual(written(`ك${mark}تاب`, 'كتاب'), [`ك${mark}تاب`], `U+${mark.codePointAt(0)!.toString(16).toUpperCase()} is ignored`);
  }
});

test('Arabic: tatweel is ignored in the text and in the query, and a match covers the tatweel inside it', () => {
  const text = 'صُورَةُ الـمـنـارة. المنارة تضيء.';
  assert.deepEqual(written(text, 'المنارة'), ['الـمـنـارة', 'المنارة']);
  assert.deepEqual(written('كتــاب', 'كتاب'), ['كتــاب']);
  assert.deepEqual(written('كتاب', 'كتـــاب'), ['كتاب']);
});

test('mixed-direction text: Latin and Arabic in one line are matched and mapped alike', () => {
  const text = 'Chapter 3: الفصل الأول (the opening) و Chapter 4';
  assert.deepEqual(written(text, 'chapter 3'), ['Chapter 3']);
  assert.deepEqual(written(text, 'الفصل  الأول'), ['الفصل الأول']);
  assert.deepEqual(written(text, '3: الفصل'), ['3: الفصل']);
  assert.deepEqual(written(text, 'الأول (THE'), ['الأول (the']);
  const [one] = findMatches(fold(text), foldQuery('الفصل الأول'));
  assert.equal(text.slice(one.start, one.end), 'الفصل الأول');
  assert.equal(one.start, 'Chapter 3: '.length);
});

test('a query of nothing but ignored characters, or empty, finds nothing; trailing ignored characters do not leave a space behind', () => {
  assert.equal(foldQuery('ـ'), '');
  assert.equal(foldQuery('َُ'), '');
  assert.equal(foldQuery('abc ـ'), 'abc');
  assert.deepEqual(findMatches(fold('anything'), foldQuery('ـ')), []);
  assert.deepEqual(findMatches(fold('anything'), ''), []);
});

test('matches do not overlap, at most `limit` are returned, and a match straddling nothing is kept whole', () => {
  assert.deepEqual(findMatches(fold('aaaaa'), 'aa'), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
  assert.equal(findMatches(fold('a '.repeat(50)), 'a', 3).length, 3);
  assert.deepEqual(written('😀 smile 😀', 'smile'), ['smile']);
  assert.deepEqual(findMatches(fold('😀 smile'), 'smile'), [{ start: 3, end: 8 }]);
});

test('a result shows the match with at most 60 characters of the text either side, white space collapsed and no half characters', () => {
  const left = 'x'.repeat(100);
  const right = 'y'.repeat(100);
  const text = `${left} needle ${right}`;
  const start = text.indexOf('needle');
  const around = contextOf(text, start, start + 6);
  assert.equal(around.match, 'needle');
  assert.ok(around.before.length <= SEARCH_CONTEXT_MAX && around.after.length <= SEARCH_CONTEXT_MAX);
  assert.equal(around.before, `${'x'.repeat(59)} `, 'sixty characters before the match');
  assert.equal(around.after, ` ${'y'.repeat(59)}`.trimEnd(), 'and sixty after');

  const loose = 'one \n\n two  three\tneedle  four\n\nfive';
  const spaced = contextOf(loose, loose.indexOf('needle'), loose.indexOf('needle') + 6);
  assert.deepEqual(spaced, { before: 'one two three ', match: 'needle', after: ' four five' });

  // a pair cut by the window of 60 characters either side: its second half starts the window before, its first half ends the one after
  const pair = `${'a'.repeat(10)}😀${'b'.repeat(59)}needle${'c'.repeat(59)}😀d`;
  const at = pair.indexOf('needle');
  const split = contextOf(pair, at, at + 6);
  assert.equal(split.before, 'b'.repeat(59), 'the half pair at the start of the window is left out');
  assert.equal(split.after, 'c'.repeat(59), 'and the one at its end');

  assert.equal(contextOf('y'.repeat(1000), 0, 1000).match.length, SEARCH_MATCH_MAX, 'the match text itself is capped');
  assert.deepEqual(contextOf('needle', 0, 6), { before: '', match: 'needle', after: '' });
});

test('safeCut does not cut inside a surrogate pair or before a combining mark', () => {
  const text = 'ab😀cd';
  assert.equal(safeCut(text, 3), 4, 'between the halves of the pair: after it');
  assert.equal(safeCut(text, 2), 2);
  assert.equal(safeCut('é́x', 1), 3, 'before combining marks: after them');
  assert.equal(safeCut('كِتَاب', 1), 2, 'Arabic diacritics belong to the letter before them');
  assert.equal(safeCut('abc', 0), 0);
  assert.equal(safeCut('abc', 99), 3);
});

test('searching in pieces finds exactly what searching the whole text finds, wherever the pieces are cut', () => {
  const alphabet = ['a', 'B', ' ', '  ', '\n', 'é', 'é', 'َ', 'ـ', 'ب', 'ك', 'ِ', '😀', 'ab', 'AB ab'];
  let seed = 12345;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const queries = ['ab', 'ab ab', 'a b', 'كب', 'é ', 'é a', 'ب ب', '😀 a', 'b'];
  for (let round = 0; round < 40; round += 1) {
    let text = '';
    for (let i = 0; i < 120; i += 1) text += alphabet[next() % alphabet.length];
    for (const query of queries) {
      const whole = findMatches(fold(text), foldQuery(query));
      for (const piece of [1, 2, 3, 5, 8, 13, 64, 1000]) {
        assert.deepEqual(scanned(text, query, piece), whole, `piece ${piece}, query ${JSON.stringify(query)}, text ${JSON.stringify(text)}`);
      }
    }
  }
});

test('the scanner keeps only the end of the folded text between pieces, and stops at its limit', () => {
  const text = 'needle '.repeat(5000);
  assert.equal(scanned(text, 'needle', 4096).length, 5000);
  const limited = createScanner(foldQuery('needle'), 3);
  for (let at = 0; at < text.length; at += 100) limited.push(text.slice(at, at + 100), at);
  assert.equal(limited.matches.length, 3);
  // a match that crosses the cut between two pieces, and a run of white space that does
  const split = createScanner(foldQuery('one two'), 10);
  split.push('xx one ', 0);
  split.push(' \n two yy', 7);
  assert.deepEqual(split.matches, [{ start: 3, end: 13 }]);
});

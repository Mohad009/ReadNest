// The library's progress words for every format (DES-0002, Interfaces: GET /api/books reports TXT offsets, an EPUB's overall
// progression and a PDF's page; T-0011's review, F2): each shows a percentage, never NaN; and the words of a row's status and last opened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookPercent, lastOpenedLabel, progressLabel, statusLabel, type LibraryBook } from '../src/features/library/format.ts';

function book(format: LibraryBook['format'], progress: LibraryBook['progress'], last_opened_at: string | null = '2026-11-01T00:00:00.000Z'): LibraryBook {
  return {
    id: `${format}-${last_opened_at}`,
    title: 'A book',
    author: null,
    language: null,
    has_cover: false,
    direction_override: null,
    format,
    state: 'ready',
    reading_status: 'reading',
    favorite: false,
    revision: 0,
    collection_ids: [],
    content_hash: 'a'.repeat(64),
    added_at: '2026-10-01T00:00:00.000Z',
    last_opened_at,
    progress,
  };
}

test('each format shows its percentage, and nothing that is not a number', () => {
  assert.equal(bookPercent(book('txt', { text_offset: 50, text_length: 200 })), 25);
  assert.equal(bookPercent(book('epub', { total_progression: 0.629 })), 62);
  assert.equal(bookPercent(book('epub', { total_progression: 1 })), 100);
  assert.equal(bookPercent(book('pdf', { page: 3, page_count: 12 })), 25);
  assert.equal(bookPercent(book('epub', { total_progression: null })), null, 'an EPUB locator without an overall progression');
  assert.equal(bookPercent(book('pdf', { page: 1, page_count: 0 })), null);
  assert.equal(bookPercent(book('epub', null)), null);
  // A shape that does not match the format is not read as another format's.
  assert.equal(bookPercent(book('epub', { text_offset: 5, text_length: 10 })), null);
  for (const entry of [book('epub', { total_progression: 0.5 }), book('pdf', { page: 2, page_count: 4 }), book('epub', { total_progression: null })]) {
    assert.doesNotMatch(progressLabel(entry), /NaN/);
  }
  assert.equal(progressLabel(book('epub', { total_progression: 0.5 })), '50% read');
  assert.equal(progressLabel(book('epub', { total_progression: null })), 'Started');
  assert.equal(progressLabel(book('pdf', null)), 'Not started');
});

test('a status and the time a book was last opened are worded for the shelf rows', () => {
  assert.deepEqual([statusLabel('to_read'), statusLabel('reading'), statusLabel('finished')], ['To Read', 'Reading', 'Finished']);
  assert.equal(lastOpenedLabel(null), 'Never opened');
  assert.equal(lastOpenedLabel('not a time'), 'Never opened');
  assert.match(lastOpenedLabel('2026-11-05T12:00:00.000Z', 'en'), /^Opened (Nov 5|5 Nov), 2026$|^Opened 5 Nov 2026$/);
});

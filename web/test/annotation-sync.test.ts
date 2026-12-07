// The channel the tabs of a book use to hear of each other's changes (DES-0003, Behaviour 9): `readnest-annotations`, `{book_id}`
// and nothing else; the tab itself hears only the others, and a tab shown again reloads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANNOTATION_CHANNEL, createAnnotationSync, isAnnouncementFor } from '../src/features/annotations/annotation-sync.ts';

test('an announcement is {book_id} for this book and has no other member', () => {
  assert.equal(ANNOTATION_CHANNEL, 'readnest-annotations');
  assert.equal(isAnnouncementFor('b1', { book_id: 'b1' }), true);
  assert.equal(isAnnouncementFor('b1', { book_id: 'b2' }), false);
  assert.equal(isAnnouncementFor('b1', { book_id: 'b1', note: 'x' }), false);
  assert.equal(isAnnouncementFor('b1', null), false);
  assert.equal(isAnnouncementFor('b1', ['b1']), false);
  assert.equal(isAnnouncementFor('b1', 'b1'), false);
});

test('another tab of the book is heard, this tab and other books are not, and a tab shown again reloads', async () => {
  const listeners = new Map<string, Set<() => void>>();
  const doc = {
    visibilityState: 'hidden',
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  (globalThis as { document?: unknown }).document = doc;
  const mine = createAnnotationSync('book-1');
  const theirs = createAnnotationSync('book-1');
  const elsewhere = createAnnotationSync('book-2');
  let heardHere = 0;
  let heardThere = 0;
  const stopHere = mine.subscribe(() => (heardHere += 1));
  const stopElsewhere = elsewhere.subscribe(() => (heardThere += 1));
  try {
    theirs.announce();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(heardHere, 1, 'the other tab of the book was heard');
    assert.equal(heardThere, 0, 'a change to another book is not');
    mine.announce();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(heardHere, 1, 'a tab does not hear itself');

    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    assert.equal(heardHere, 1, 'a tab that is hidden reloads nothing');
    doc.visibilityState = 'visible';
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    assert.equal(heardHere, 2, 'a tab that is shown reloads its list');
  } finally {
    stopHere();
    stopElsewhere();
    theirs.subscribe(() => {})();
    delete (globalThis as { document?: unknown }).document;
  }
  assert.equal(listeners.get('visibilitychange')?.size, 0, 'stopping removes the listener');
});

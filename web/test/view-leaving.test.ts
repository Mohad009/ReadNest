// A view chosen in the sidebar empties the shelf from the click on (DES-0004, Behaviour 1; AC-004-6 reads the shelf right after
// choosing Favorites and must never see the view it came from): the pure parts. The page itself is in library-screen-browser.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLeaving, isPlainClick, leavingBy, scopeOf } from '../src/features/library/view-leaving.ts';

const PLAIN = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };
const COLLECTION = '9f8e7d6c-1111-4222-8333-444455556666';

test('a scope is the view, and the collection of a collection view', () => {
  assert.equal(scopeOf('all'), 'all:');
  assert.equal(scopeOf('favorites', null), 'favorites:');
  assert.equal(scopeOf('collection', COLLECTION), `collection:${COLLECTION}`);
  assert.notEqual(scopeOf('collection', COLLECTION), scopeOf('collection', '1f8e7d6c-1111-4222-8333-444455556666'));
});

test('only a plain click on a link leaves a view: a modifier key or another button opens a tab or window, and a click already handled is not ours', () => {
  assert.equal(isPlainClick(PLAIN), true);
  for (const change of [{ button: 1 }, { button: 2 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) {
    assert.equal(isPlainClick({ ...PLAIN, ...change }), false, JSON.stringify(change));
  }
});

test('a click on another view leaves the one shown; a click on the view already shown, or one that opens a tab, leaves nothing', () => {
  assert.deepEqual(leavingBy(scopeOf('finished'), scopeOf('favorites')), { from: 'finished:', to: 'favorites:' });
  assert.deepEqual(leavingBy(scopeOf('all'), scopeOf('collection', COLLECTION)), { from: 'all:', to: `collection:${COLLECTION}` });
  assert.equal(leavingBy(scopeOf('favorites'), scopeOf('favorites')), null, 'the same view');
  assert.equal(leavingBy(scopeOf('favorites'), null), null, 'a click that opens a tab');
});

test('the shelf stays empty while the address is the one the click left, and not a moment after it is any other', () => {
  const leaving = leavingBy(scopeOf('finished'), scopeOf('favorites'));
  assert.equal(isLeaving(leaving, scopeOf('finished')), true, 'the address has not caught up');
  assert.equal(isLeaving(leaving, scopeOf('favorites')), false, 'the address is where the click went');
  assert.equal(isLeaving(leaving, scopeOf('reading')), false, 'the address went somewhere else (Back, another click): the click has been answered');
  assert.equal(isLeaving(null, scopeOf('finished')), false, 'no click');
});

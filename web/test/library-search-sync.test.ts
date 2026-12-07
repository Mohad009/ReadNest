// The search field follows the address (R-0016/1; DES-0004, Behaviour 3): the stale-address render sequence, in the pure rule the
// library page renders with (src/features/library/search-sync.ts), and the same race in a browser (library-screen-browser.test.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { committed, followAddress, followedViewLink, startSearchSync, type SearchSync } from '../src/features/library/search-sync.ts';

/** What the page does on each render: the field is what the person sees; `address` is what useSearchParams gives that render. */
function page(address: string) {
  let sync: SearchSync = startSearchSync(address);
  let field = address;
  const render = (current: string): void => {
    const follow = followAddress(sync, current);
    if (follow.state !== sync) {
      sync = follow.state;
      if (follow.field !== null && follow.field !== field) field = follow.field;
    }
  };
  return {
    render,
    type: (text: string): void => {
      field = text;
    },
    commit: (value: string): void => {
      sync = committed(sync, value);
    },
    /** A view link: the page empties the field and forgets what it committed (T-0062). */
    viewLink: (): void => {
      field = '';
      sync = followedViewLink(sync);
    },
    get field() {
      return field;
    },
  };
}

test('R-0016/1: a keystroke between the commit and the address catching up is kept (the field never takes back an older address value)', () => {
  const p = page('');
  p.type('lan');
  p.commit('lan'); // the 250 ms timer: the state changes now, the address (a transition) later
  p.render(''); // a render with the new commit and the OLD address: the old rule wrote '' into the field here
  assert.equal(p.field, 'lan', 'the old address does not write to the field');
  p.type('lantern'); // the next keystrokes land before the address has caught up
  p.render('');
  assert.equal(p.field, 'lantern');
  p.render('lan'); // the address catches up with the first commit
  assert.equal(p.field, 'lantern', 'the address that is the field\'s own earlier value does not write to the field');
  p.commit('lantern');
  p.render('lan');
  p.render('lantern');
  assert.equal(p.field, 'lantern');
});

test('R-0016/1: an address the field did not commit (Back, a view, a link) is taken by the field, also one it committed before', () => {
  const p = page('');
  p.type('lan');
  p.commit('lan');
  p.render('lan');
  assert.equal(followAddress(startSearchSync('lan'), 'lan').field, null);
  p.render(''); // Back
  assert.equal(p.field, '');
  p.render('lan'); // Forward: 'lan' was committed once, but it was already seen arriving, so it is outside now
  assert.equal(p.field, 'lan');
  p.render('salt');
  assert.equal(p.field, 'salt');
});

test('R-0016/1: committing what the address already holds, or the same value twice, leaves nothing pending', () => {
  const sync = startSearchSync('lan');
  assert.equal(committed(sync, 'lan'), sync);
  const once = committed(sync, 'lant');
  assert.equal(committed(once, 'lant'), once);
  // Clear filters when the search was already empty: no stale entry that would later swallow a Back to that value.
  const p = page('');
  p.commit('');
  p.type('x');
  p.render('x');
  p.render('');
  assert.equal(p.field, '', 'Back to the empty search empties the field');
});

test('T-0062: a search committed just before a view link, and never shown, does not stay pending: a later address with it reaches the field', () => {
  const p = page('');
  p.type('tide');
  p.commit('tide'); // the 250 ms timer writes the search to the address...
  p.viewLink(); // ...and a view link is clicked before the page has shown it
  p.render(''); // the router applies the search and the view in one render: the view's address, no search
  assert.equal(p.field, '', 'the field matches the view');
  p.render('tide'); // Back to the address the search was written to
  assert.equal(p.field, 'tide', 'the forgotten commit is news again, and the field follows it');
  assert.deepEqual(followedViewLink({ address: 'a', pending: [] }), { address: 'a', pending: [] });
});

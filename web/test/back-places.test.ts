// Back to where you were (DES-0003, Behaviour 8): the stack holds up to 20 places, newest last, and drops the oldest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACK_PLACES_MAX, type FrameStart } from '../src/lib/contracts.ts';
import { popPlace, pushPlace } from '../src/features/reader/back-places.ts';

const place = (n: number): FrameStart => ({ href: `OEBPS/chapter-${n}.xhtml`, progression: (n % 10) / 10 });

test('Back returns to the places in the reverse of the order they were left, then to nothing', () => {
  let stack: FrameStart[] = [];
  for (const n of [1, 2, 3]) stack = pushPlace(stack, place(n));
  const seen: (FrameStart | null)[] = [];
  for (let i = 0; i < 4; i += 1) {
    const popped = popPlace(stack);
    seen.push(popped.place);
    stack = popped.rest;
  }
  assert.deepEqual(seen, [place(3), place(2), place(1), null]);
  assert.deepEqual(stack, []);
});

test('the stack holds 20 places: the 21st drops the oldest', () => {
  assert.equal(BACK_PLACES_MAX, 20);
  let stack: FrameStart[] = [];
  for (let n = 1; n <= BACK_PLACES_MAX; n += 1) stack = pushPlace(stack, place(n));
  assert.equal(stack.length, 20);
  assert.deepEqual(stack[0], place(1), 'twenty places keep the first');
  stack = pushPlace(stack, place(21));
  assert.equal(stack.length, 20);
  assert.deepEqual(stack[0], place(2), 'the oldest went');
  assert.deepEqual(stack[19], place(21), 'the newest is on top');
  for (let n = 22; n <= 60; n += 1) stack = pushPlace(stack, place(n));
  assert.equal(stack.length, 20);
  assert.deepEqual(stack.map((p) => p.href), Array.from({ length: 20 }, (_, i) => place(41 + i).href), 'only the last twenty stay, in order');
});

test('pushing and popping leave the stack they were given as it was', () => {
  const stack = Object.freeze([place(1), place(2)]);
  const pushed = pushPlace(stack, place(3));
  const popped = popPlace(stack);
  assert.equal(stack.length, 2);
  assert.equal(pushed.length, 3);
  assert.deepEqual(popped.rest, [place(1)]);
  assert.deepEqual(popPlace([]), { place: null, rest: [] });
});

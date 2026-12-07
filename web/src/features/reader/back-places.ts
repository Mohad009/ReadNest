// Back to where you were (DES-0003, Behaviour 8): the places an internal link left, for one open of a book. The newest is the one
// Back returns to; the stack holds BACK_PLACES_MAX of them and drops the oldest.
import { BACK_PLACES_MAX, type FrameStart } from '../../lib/contracts.ts';

/** The stack with `place` on top; the oldest place goes when there would be more than BACK_PLACES_MAX. */
export function pushPlace(stack: readonly FrameStart[], place: FrameStart): FrameStart[] {
  const next = [...stack, place];
  return next.length > BACK_PLACES_MAX ? next.slice(next.length - BACK_PLACES_MAX) : next;
}

/** The place Back returns to (null when there is none) and the stack without it. */
export function popPlace(stack: readonly FrameStart[]): { place: FrameStart | null; rest: FrameStart[] } {
  if (stack.length === 0) return { place: null, rest: [] };
  return { place: stack[stack.length - 1], rest: stack.slice(0, -1) };
}

// A view chosen in the sidebar, from the click until the address has caught up (DES-0004, Behaviour 1: a new view or collection shows
// nothing of the old one, since its books are not this view's). Next's router commits the new address a moment after the click, and the
// shelf follows the address, so the books of the view just left would stay on screen for that moment and vanish when the address
// came, to be replaced by the new view's. The click says where it goes at once, and the shelf is empty from then on. Pure: no React.
import type { ScreenView } from './library-address.ts';

/** What a shelf's books belong to: the view, and the collection of a collection view. A search or a filter does not change it. */
export const scopeOf = (view: ScreenView, collectionId: string | null = null): string => `${view}:${collectionId ?? ''}`;

/** A click on a link to another view that the address has not caught up with: the scope it left and the one it goes to. */
export type Leaving = { from: string; to: string };

/** A click that is the browser's own plain navigation: a click with a modifier key or another button opens a tab or window instead. */
export function isPlainClick(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.defaultPrevented;
}

/** What a click leaves behind: nothing when it is not a plain click or goes to the view already shown. */
export function leavingBy(current: string, to: string | null): Leaving | null {
  return to === null || to === current ? null : { from: current, to };
}

/** True while the address is still the one the click left; once it is anything else the click has been answered, whichever way. */
export const isLeaving = (leaving: Leaving | null, current: string): boolean => leaving !== null && leaving.from === current;

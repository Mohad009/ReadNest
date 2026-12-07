// What a reader tab held for a book that was deleted is dropped (DES-0004, Behaviour 8): the position, bookmark and highlight changes
// that sessionStorage keeps for an unacknowledged save. Nothing of it is saved again. No React imports.
import { annotationsPendingKey } from '../annotations/annotation-controller.ts';
import { pendingKey as bookmarksPendingKey } from '../annotations/bookmark-controller.ts';
import { pendingKey as positionPendingKey } from './save-controller.ts';

export function dropPendingChanges(storage: Storage | null, bookId: string): void {
  if (storage === null) return;
  for (const key of [positionPendingKey(bookId), bookmarksPendingKey(bookId), annotationsPendingKey(bookId)]) {
    try {
      storage.removeItem(key);
    } catch {
      // sessionStorage may be refused; the book is gone from the runtime either way.
    }
  }
}

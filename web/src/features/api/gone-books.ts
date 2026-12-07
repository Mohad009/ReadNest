// The books this tab knows were deleted (DES-0004, Behaviour 8; invariant I21). Once a tab learns of a deletion (the `deleted` message
// of the `readnest-library` channel, a 404 on a request about the book, or the check when the tab becomes visible) it asks the
// runtime nothing more about the book: the client answers 404 `not_found` itself for every path under `/api/books/<id>`, and the
// controllers that keep unsaved changes drop them instead of storing them again. A book's ID is never used again, so the set is
// never emptied (a test may clear it). No React imports.

const gone = new Set<string>();

export function markBookGone(bookId: string): void {
  gone.add(bookId);
}

export function isBookGone(bookId: string): boolean {
  return gone.has(bookId);
}

/** For tests only: a tab does not forget a deleted book. */
export function forgetGoneBooks(): void {
  gone.clear();
}

/** The book an API path is about: `/api/books/<id>` and everything under it; null for any other path (the list `/api/books?…` included). */
export function bookOfPath(path: string): string | null {
  const match = /^\/api\/books\/([^/?#]+)/.exec(path);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

type NotFoundListener = (path: string) => void;
const listeners = new Set<NotFoundListener>();

/** Calls `listener` with the path of every request the runtime answered 404; returns the way to stop. */
export function onApiNotFound(listener: NotFoundListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The client calls this for a 404 answer. */
export function reportNotFound(path: string): void {
  for (const listener of [...listeners]) listener(path);
}

// How a reader tab learns that its book was deleted (DES-0004, Behaviour 8 and Interfaces), apart from React so it can be tested: the
// `deleted` message of the `readnest-library` channel, or its `restored` message (DES-0005, Behaviour 6: the library was replaced
// from a backup, and every book with it); a 404 from the runtime on a request about the book (a 404 under
// `/api/books/<id>` is the book itself; one on a bookmark or highlight is checked against the book, since such a record can be
// missing on its own); and, when the tab becomes visible, a read of the book. `onDeleted` is called once, and the tab then asks the
// runtime nothing more about the book (gone-books.ts). No React imports.
import type { LibraryChange } from '../library/library-sync.ts';
import { bookOfPath, markBookGone } from '../api/gone-books.ts';

export interface WatchDeps {
  bookId: string;
  /** The channel's `subscribe`. */
  subscribe: (onChange: (change: LibraryChange) => void) => () => void;
  /** The client's `onApiNotFound`. */
  onNotFound: (listener: (path: string) => void) => () => void;
  /** Reads the book from the runtime; resolves with the HTTP status it was answered with (404 means deleted), rejects when there was no answer. */
  statusOfBook: () => Promise<number>;
  /** The page's visibility, and the way to hear it change. */
  visibility: { state: () => string; listen: (onChange: () => void) => () => void };
  /** `replaced` when the whole library was replaced from a backup, `deleted` otherwise. */
  onDeleted: (why: GoneReason) => void;
}

export type GoneReason = 'deleted' | 'replaced';

export function watchDeletedBook(deps: WatchDeps): () => void {
  let alive = true;
  let checking = false;
  let learned = false;
  const learn = (why: GoneReason = 'deleted'): void => {
    if (!alive || learned) return;
    learned = true;
    markBookGone(deps.bookId);
    deps.onDeleted(why);
  };
  const check = (): void => {
    if (checking || learned) return;
    checking = true;
    deps.statusOfBook().then(
      (status) => {
        checking = false;
        if (status === 404) learn();
      },
      () => {
        checking = false;
      },
    );
  };

  const stopChannel = deps.subscribe((change) => {
    if (change.change === 'restored') learn('replaced');
    else if (change.book_id === deps.bookId && change.change === 'deleted') learn();
  });
  const stopNotFound = deps.onNotFound((path) => {
    if (bookOfPath(path) === deps.bookId) learn();
    else if (path.startsWith('/api/bookmarks/') || path.startsWith('/api/annotations/')) check();
  });
  const stopVisibility = deps.visibility.listen(() => {
    if (deps.visibility.state() === 'visible') check();
  });
  return () => {
    alive = false;
    stopChannel();
    stopNotFound();
    stopVisibility();
  };
}

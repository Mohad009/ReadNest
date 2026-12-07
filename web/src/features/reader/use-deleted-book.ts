'use client';
// Whether the book this reader shows was deleted (DES-0004, Behaviour 8): watch-deleted-book.ts says how a tab learns of it, and the
// caller shows the deleted-book state (or, after another tab restored a backup, the replaced-library state). `armed` is false until the book has been shown once: a book that was never in the library is a
// failure to open, not a deletion.
import { useEffect, useState } from 'react';
import { api, toFailure } from '../api/client.ts';
import { isBookGone, onApiNotFound } from '../api/gone-books.ts';
import { createLibrarySync } from '../library/library-sync.ts';
import { watchDeletedBook, type GoneReason } from './watch-deleted-book.ts';

export function useDeletedBook(bookId: string, armed: boolean): GoneReason | null {
  const [deleted, setDeleted] = useState<GoneReason | null>(() => (isBookGone(bookId) ? 'deleted' : null));

  useEffect(() => {
    if (!armed) return;
    return watchDeletedBook({
      bookId,
      subscribe: (onChange) => createLibrarySync().subscribe(onChange),
      onNotFound: onApiNotFound,
      statusOfBook: () =>
        api.getBook(bookId).then(
          () => 200,
          (error: unknown) => {
            const failure = toFailure(error);
            if (failure.status === 0) throw failure;
            return failure.status;
          },
        ),
      visibility: {
        state: () => document.visibilityState,
        listen: (onChange) => {
          document.addEventListener('visibilitychange', onChange);
          return () => document.removeEventListener('visibilitychange', onChange);
        },
      },
      onDeleted: (why) => setDeleted(why),
    });
  }, [bookId, armed]);

  return deleted;
}

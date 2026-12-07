'use client';
// The title the reader's toolbar shows (DES-0004, Behaviour 6): the book's shown title, which is the reader's own when they edited
// it. A reader tab that hears of a change to its book from another tab (`readnest-library`, `updated`) reads the book again, so the
// edited title shows without reopening the book.
import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { createLibrarySync } from '../library/library-sync.ts';

export function useShownTitle(book: { id: string; title: string }): string {
  const [read, setRead] = useState<{ id: string; title: string } | null>(null);
  useEffect(() => {
    let alive = true;
    const stop = createLibrarySync().subscribe((change) => {
      if (change.change !== 'updated' || change.book_id !== book.id) return;
      api.getBook(book.id).then(
        (now) => {
          if (alive) setRead({ id: book.id, title: now.title });
        },
        () => {
          // The book could not be read just now: the title shown stays as it was.
        },
      );
    });
    return () => {
      alive = false;
      stop();
    };
  }, [book.id]);
  return read !== null && read.id === book.id ? read.title : book.title;
}

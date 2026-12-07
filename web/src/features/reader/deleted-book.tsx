'use client';
// The reader when its book was deleted (DES-0004, Behaviour 8): the book's reader is gone from the page, so nothing more is loaded from
// the book and nothing is saved for it, whatever the tab held that was not yet saved is dropped, and Back to library is the way on.
// When another tab replaced the whole library from a backup (DES-0005, Behaviour 6), it says so instead.
import Link from 'next/link';
import { useEffect } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ArrowLeftIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import { dropPendingChanges } from './drop-pending.ts';
import { pageStorage } from './use-frame-save.ts';
import type { GoneReason } from './watch-deleted-book.ts';

export function DeletedBook({ bookId, why = 'deleted' }: { bookId: string; why?: GoneReason }) {
  const replaced = why === 'replaced';
  useEffect(() => {
    // After the reader's own cleanup (which tried to send what it held and was refused), so nothing is left behind.
    dropPendingChanges(pageStorage(), bookId);
    document.title = replaced ? 'Library replaced — Readnest' : 'Book deleted — Readnest';
  }, [bookId, replaced]);
  return (
    <main className="mx-auto max-w-xl px-4 py-12">
      <Notice
        tone="warning"
        title={replaced ? 'Your library was replaced from a backup.' : 'This book was deleted from your library.'}
        actions={
          <Link href="/" className={buttonClass.primary}>
            <ArrowLeftIcon />
            Back to library
          </Link>
        }
      >
        {replaced
          ? 'The book open here is from the library as it was before. Nothing more is saved for it; open it again from the library.'
          : 'Its reading position, bookmarks, highlights and notes were removed from this PC. Nothing more is saved for it.'}
      </Notice>
    </main>
  );
}

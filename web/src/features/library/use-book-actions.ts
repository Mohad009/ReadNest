'use client';
// The status, favourite and collection choices of the cards' and rows' menus (DES-0004, Behaviour 4 and 5). Each choice is a job
// for one saver, so they are sent in order, and a job that gets no answer keeps its operation ID and revision for Retry. When the
// runtime has the change the other tabs are told (`readnest-library`) and the library reads its list again. Saving…, Saved to this PC
// (for a few seconds) and Needs attention come from `view`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReadingStatus } from '../../lib/contracts.ts';
import { api } from '../api/client.ts';
import { SerialSaver, announceBookUpdated, bookFieldsJob, membershipJob, type SaverView } from './book-changes.ts';
import type { BookActions } from './book-menu.tsx';
import type { LibraryBook } from './format.ts';

const SAVED_SHOWN_MS = 4000;
const IDLE: SaverView = { state: 'idle', failure: null, retryable: false };

/** The menu's changes; its downloads are the library page's (`useBookDownload`). */
export type BookChanges = Omit<BookActions, 'download'>;

export type BookActionsHandle = { actions: BookChanges; view: SaverView; retry(): void };

export function useBookActions(onChanged: () => void): BookActionsHandle {
  const [view, setView] = useState<SaverView>(IDLE);
  const saver = useRef<SerialSaver | null>(null);
  const fade = useRef<number | null>(null);
  const changed = useRef(onChanged);
  useEffect(() => {
    changed.current = onChanged;
  });

  useEffect(() => {
    const next = new SerialSaver((now) => {
      setView(now);
      if (fade.current !== null) window.clearTimeout(fade.current);
      fade.current = now.state === 'saved' ? window.setTimeout(() => setView((was) => (was.state === 'saved' ? IDLE : was)), SAVED_SHOWN_MS) : null;
    });
    saver.current = next;
    return () => {
      next.dispose();
      saver.current = null;
      if (fade.current !== null) window.clearTimeout(fade.current);
    };
  }, []);

  const send = useCallback((bookId: string, job: () => Promise<void>): void => {
    saver.current?.enqueue(async () => {
      await job();
      announceBookUpdated(bookId);
      changed.current();
    });
  }, []);

  const actions = useMemo<BookChanges>(() => {
    // The menu shows the book as the list last read it. Each choice captures the revision of that list entry when it is made and moves it
    // on as its own answer comes in (`adopt`); a book changed again before the list is read, or by another tab, is answered with a
    // revision conflict, which the job resolves by sending again on the current revision.
    const field = (book: LibraryBook, patch: { reading_status?: ReadingStatus; favorite?: boolean }): void => {
      let revision = book.revision;
      send(book.id, bookFieldsJob(api, book.id, patch, { current: () => revision, adopt: (saved) => (revision = saved.revision) }));
    };
    return {
      setStatus: (book, status) => field(book, { reading_status: status }),
      setFavorite: (book, favorite) => field(book, { favorite }),
      setMember: (book, collectionId, member) => send(book.id, membershipJob(api, collectionId, book.id, member)),
    };
  }, [send]);

  return { actions, view, retry: () => saver.current?.retry() };
}

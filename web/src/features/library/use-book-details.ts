'use client';
// The book of the Details view and what the reader changes on it (DES-0004, Behaviour 4 to 6, Failure). The book and the collections
// are read when the view opens and again when another tab announces a change to this book (`readnest-library`). A status, a
// favourite mark or a collection is shown as changed at once and sent in order, one request at a time (`SerialSaver`), each on the
// revision the one before left; Saving…, Saved to this PC or Needs attention with Retry follow it. A title or author change is sent
// by `useTextChange`, after the queue is empty.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Collection, ReadingStatus } from '../../lib/contracts.ts';
import { api, toFailure } from '../api/client.ts';
import { markBookGone } from '../api/gone-books.ts';
import { failureMessage } from '../api/messages.ts';
import { SerialSaver, announceBookUpdated, bookFieldsJob, membershipJob, type Book, type FieldPatch, type SaverView } from './book-changes.ts';
import { createLibrarySync } from './library-sync.ts';

export type DetailsLoad = { kind: 'loading' } | { kind: 'failed'; message: string; gone: boolean } | { kind: 'ready' };

/** What the reader has asked for that the runtime has not yet confirmed. */
type Overlay = { status?: ReadingStatus; favorite?: boolean; members: Record<string, boolean> };
const NO_OVERLAY: Overlay = { members: {} };

export type BookDetailsHandle = {
  load: DetailsLoad;
  /** The book as it is shown: the runtime's, with the changes not yet confirmed. */
  book: Book | null;
  collections: Collection[] | null;
  isMember(collectionId: string): boolean;
  save: SaverView;
  setStatus(status: ReadingStatus): void;
  setFavorite(favorite: boolean): void;
  setMember(collectionId: string, member: boolean): void;
  retrySave(): void;
  reload(): void;
  /** For `useTextChange`. */
  revision(): number;
  adopt(book: Book): void;
  settle(): Promise<void>;
  announce(): void;
};

export function useBookDetails(bookId: string): BookDetailsHandle {
  const [load, setLoad] = useState<DetailsLoad>({ kind: 'loading' });
  const [held, setHeld] = useState<Book | null>(null);
  const [collections, setCollections] = useState<Collection[] | null>(null);
  const [overlay, setOverlay] = useState<Overlay>(NO_OVERLAY);
  const [save, setSave] = useState<SaverView>({ state: 'idle', failure: null, retryable: false });
  const [tick, setTick] = useState(0);
  const latest = useRef<Book | null>(null);
  const saver = useRef<SerialSaver | null>(null);

  const adopt = useCallback((book: Book): void => {
    // A book older than the one held is not taken (an answer that arrives out of order).
    if (latest.current !== null && book.revision < latest.current.revision) return;
    latest.current = book;
    setHeld(book);
  }, []);
  const revisions = useMemo(() => ({ current: () => latest.current?.revision ?? 0, adopt }), [adopt]);

  const reload = useCallback((): void => setTick((now) => now + 1), []);

  useEffect(() => {
    const next = new SerialSaver((view) => {
      setSave(view);
      if (view.state === 'saved') setOverlay(NO_OVERLAY);
      // A change the runtime refused is not kept on screen: the book shows what the runtime has.
      if (view.state === 'attention' && !view.retryable) {
        setOverlay(NO_OVERLAY);
        reload();
      }
    });
    saver.current = next;
    return () => {
      next.dispose();
      saver.current = null;
    };
  }, [reload]);

  useEffect(() => {
    let current = true;
    Promise.all([api.getBook(bookId), api.listCollections()]).then(
      ([book, list]) => {
        if (!current) return;
        // A reload after another tab's change takes the runtime's book, whatever revision it holds.
        latest.current = null;
        adopt(book);
        setCollections(list);
        setLoad({ kind: 'ready' });
      },
      (error: unknown) => {
        if (!current) return;
        const failure = toFailure(error);
        setLoad({ kind: 'failed', gone: failure.status === 404, message: failure.status === 404 ? 'This book is not in your library.' : failureMessage(failure) });
      },
    );
    return () => {
      current = false;
    };
  }, [bookId, tick, adopt]);

  // Another tab changed this book: its version is read, unless this tab has changes of its own on their way.
  useEffect(
    () =>
      createLibrarySync().subscribe((change) => {
        // Another tab replaced the library from a backup: every book has a new ID, so this one is no longer in the library.
        if (change.change === 'restored') {
          markBookGone(bookId);
          setLoad({ kind: 'failed', gone: true, message: 'Your library was replaced from a backup.' });
          return;
        }
        if (change.book_id !== bookId) return;
        // Another tab deleted this book: the view says so, as it does for a book that was never there.
        if (change.change === 'deleted') {
          markBookGone(bookId);
          setLoad({ kind: 'failed', gone: true, message: 'This book was deleted from your library.' });
          return;
        }
        if (saver.current !== null && saver.current.view.state === 'saving') return;
        reload();
      }),
    [bookId, reload],
  );

  const enqueue = useCallback(
    (job: () => Promise<void>): void => {
      saver.current?.enqueue(async () => {
        await job();
        announceBookUpdated(bookId);
      });
    },
    [bookId],
  );

  const field = useCallback(
    (patch: FieldPatch, shown: Partial<Overlay>): void => {
      setOverlay((now) => ({ ...now, ...shown }));
      enqueue(bookFieldsJob(api, bookId, patch, revisions));
    },
    [bookId, enqueue, revisions],
  );

  const setStatus = useCallback((status: ReadingStatus): void => field({ reading_status: status }, { status }), [field]);
  const setFavorite = useCallback((favorite: boolean): void => field({ favorite }, { favorite }), [field]);
  const setMember = useCallback(
    (collectionId: string, member: boolean): void => {
      setOverlay((now) => ({ ...now, members: { ...now.members, [collectionId]: member } }));
      const job = membershipJob(api, collectionId, bookId, member);
      enqueue(async () => {
        await job();
        // Membership does not change the book's revision, so the answer to it carries no book: the held one is updated here.
        const now = latest.current;
        if (now !== null) adopt({ ...now, collection_ids: member ? [...new Set([...now.collection_ids, collectionId])] : now.collection_ids.filter((id) => id !== collectionId) });
      });
    },
    [adopt, bookId, enqueue],
  );

  const book = useMemo<Book | null>(() => {
    if (held === null) return null;
    return { ...held, reading_status: overlay.status ?? held.reading_status, favorite: overlay.favorite ?? held.favorite };
  }, [held, overlay]);

  const isMember = useCallback((collectionId: string): boolean => overlay.members[collectionId] ?? held?.collection_ids.includes(collectionId) ?? false, [held, overlay]);

  return {
    load,
    book,
    collections,
    isMember,
    save,
    setStatus,
    setFavorite,
    setMember,
    retrySave: () => saver.current?.retry(),
    reload,
    revision: revisions.current,
    adopt,
    settle: () => saver.current?.drain() ?? Promise.resolve(),
    // A title or author change the runtime has saved: the other tabs are told, and the view says Saved to this PC.
    announce: () => {
      announceBookUpdated(bookId);
      setSave({ state: 'saved', failure: null, retryable: false });
    },
  };
}

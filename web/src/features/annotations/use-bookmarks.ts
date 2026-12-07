'use client';
// A book's bookmarks for a reader (DES-0003, Behaviour 1): the controller of bookmark-controller.ts, started when the reader opens
// and stopped when it goes, with the state the panel shows and the short notice of the last change.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../api/client.ts';
import { pageStorage } from '../reader/use-frame-save.ts';
import { createAnnotationSync } from './annotation-sync.ts';
import { createBookmarkController, type BookmarkController, type BookmarkNotice, type BookmarksState } from './bookmark-controller.ts';
import { tabId } from './tab.ts';
import { useNoticeTimeout } from './use-notice-timeout.ts';

const LOADING: BookmarksState = { phase: 'loading', failure: null, refreshFailure: null, items: [], notice: null };

/** How long a notice stays: Undo is offered for 8 seconds (DES-0003, Behaviour 1). */
const NOTICE_MS: Record<BookmarkNotice['kind'], number> = { added: 4000, deleted: 8000, failed: 8000 };

export type Bookmarks = { state: BookmarksState; controller: BookmarkController; reload: () => void };

export function useBookmarks(bookId: string): Bookmarks {
  const [sync] = useState(() => createAnnotationSync(bookId));
  const [controller] = useState<BookmarkController>(() =>
    createBookmarkController({ bookId, tabId: tabId(), api, storage: pageStorage(), newOperationId: () => crypto.randomUUID(), announce: sync.announce }),
  );

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  // Another tab of the book saved a change, or this tab is shown again: read the list again (what this tab is changing is kept).
  useEffect(() => sync.subscribe(() => void controller.load()), [sync, controller]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    () => LOADING,
  );

  const dismissNotice = useCallback((id: number) => controller.dismissNotice(id), [controller]);
  useNoticeTimeout(state.notice, NOTICE_MS, dismissNotice);

  const reload = useCallback(() => {
    void controller.load();
  }, [controller]);

  return { state, controller, reload };
}

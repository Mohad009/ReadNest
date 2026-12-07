'use client';
// The deleted books still being removed from this PC, for the sidebar's storage line (DES-0004, Behaviour 9): read when the library
// opens, again while a cleanup is pending, when the tab becomes visible and when another tab deletes a book (`reload`).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.ts';
import { INITIAL_VIEW, createDeletionsWatch, type DeletionsView, type DeletionsWatch } from './deletions-watch.ts';

export type DeletionsHandle = {
  view: DeletionsView;
  /** Reads the list again now. */
  reload(): void;
  /** Tries the failed deletions again. */
  retry(): void;
};

export function useDeletions(): DeletionsHandle {
  const [view, setView] = useState<DeletionsView>(INITIAL_VIEW);
  const watch = useRef<DeletionsWatch | null>(null);

  useEffect(() => {
    const next = createDeletionsWatch({ api, onView: setView });
    watch.current = next;
    next.refresh();
    const visible = (): void => {
      if (document.visibilityState === 'visible') next.refresh();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      next.dispose();
      watch.current = null;
    };
  }, []);

  const reload = useCallback((): void => watch.current?.refresh(), []);
  const retry = useCallback((): void => void watch.current?.retry(), []);
  return { view, reload, retry };
}

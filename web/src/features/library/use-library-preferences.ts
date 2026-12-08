'use client';
// The grid or list and the sort of the library, saved to this PC as preferences (DES-0004, Behaviour 2 and Interfaces: GET and PUT
// /api/preferences with `library_view` and `library_sort`). A change shows at once and is sent on the revision this tab last saw;
// a stale revision gets 409 with the record saved meanwhile, whose revision the tab adopts before it sends its change again (the
// latest tab wins, as for the reader's preferences). A change that gets no answer keeps its request and shows Needs attention with
// Retry; the retry sends the same operation ID.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_LIBRARY_PREFERENCES, type LibraryPreferences } from '../../lib/contracts.ts';
import { api, isApiFailure } from '../api/client.ts';
import { useDemo } from '../demo/demo-mode.tsx';

/** Conflicts answered in a row before the tab stops sending (another tab keeps changing them). */
const MAX_CONFLICTS = 3;

export type SaveState = 'idle' | 'saving' | 'saved' | 'attention';

export type LibraryPreferencesHandle = {
  preferences: LibraryPreferences;
  /** True once the saved preferences have been read, or could not be (the defaults stand then). */
  loaded: boolean;
  change(patch: Partial<LibraryPreferences>): void;
  saveState: SaveState;
  retry(): void;
};

type Pending = { operation_id: string; patch: Partial<LibraryPreferences> };

export function useLibraryPreferences(): LibraryPreferencesHandle {
  const [preferences, setPreferences] = useState<LibraryPreferences>(DEFAULT_LIBRARY_PREFERENCES);
  const demo = useDemo();
  const [loaded, setLoaded] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const revision = useRef(0);
  const changed = useRef(false);
  const pending = useRef<Pending | null>(null);
  const sending = useRef(false);
  const alive = useRef(true);
  const fade = useRef<number | null>(null);

  useEffect(() => {
    alive.current = true;
    let current = true;
    api.getPreferences().then(
      (record) => {
        if (!current) return;
        revision.current = record.revision;
        // A change made before the saved preferences arrived wins over them.
        if (!changed.current) setPreferences({ library_view: record.library_view, library_sort: record.library_sort });
        setLoaded(true);
      },
      () => {
        if (current) setLoaded(true);
      },
    );
    return () => {
      current = false;
      alive.current = false;
      if (fade.current !== null) window.clearTimeout(fade.current);
    };
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    // The hosted demo applies a view or sort on screen and saves nothing (milestone review at e269d49).
    if (demo) {
      pending.current = null;
      return;
    }
    if (sending.current) return;
    sending.current = true;
    setSaveState('saving');
    try {
      for (let conflicts = 0; pending.current !== null; ) {
        const request = pending.current;
        try {
          const saved = await api.putPreferences({ operation_id: request.operation_id, expected_revision: revision.current, ...request.patch });
          revision.current = saved.revision;
          // A change made while this one was on its way stays pending with its own operation ID.
          if (pending.current === request) pending.current = null;
        } catch (error) {
          if (isApiFailure(error) && error.kind === 'conflict' && error.current !== null && conflicts < MAX_CONFLICTS) {
            conflicts += 1;
            revision.current = error.current.revision;
            // Another revision is another request: it gets its own operation ID.
            request.operation_id = crypto.randomUUID();
            continue;
          }
          if (alive.current) setSaveState('attention');
          return;
        }
      }
      if (!alive.current) return;
      setSaveState('saved');
      if (fade.current !== null) window.clearTimeout(fade.current);
      fade.current = window.setTimeout(() => setSaveState((state) => (state === 'saved' ? 'idle' : state)), 4000);
    } finally {
      sending.current = false;
    }
  }, [demo]);

  const change = useCallback(
    (patch: Partial<LibraryPreferences>): void => {
      changed.current = true;
      setPreferences((now) => ({ ...now, ...patch }));
      // Changes made before the last one is acknowledged go in one request under a new operation ID.
      pending.current = { operation_id: crypto.randomUUID(), patch: { ...pending.current?.patch, ...patch } };
      void flush();
    },
    [flush],
  );

  const retry = useCallback((): void => {
    void flush();
  }, [flush]);

  return { preferences, loaded, change, saveState, retry };
}

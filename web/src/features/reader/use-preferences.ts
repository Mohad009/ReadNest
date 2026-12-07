'use client';
// The reader preferences of the Appearance panel (DES-0002, Behaviour 6; Interfaces: GET and PUT /api/preferences), shared by
// the TXT and EPUB readers. A change applies at once and is saved shortly after, on the revision this tab last saw; a stale
// revision gets 409 with the record saved meanwhile, whose revision the tab adopts before sending its own change on top of it
// (the latest tab wins, as for positions).
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_PREFERENCES, type ReaderPreferences } from '../../lib/contracts.ts';
import { api, isApiFailure } from '../api/client.ts';
import { appIsDark } from './appearance.ts';
import { useDemo } from '../demo/demo-mode.tsx';

/** How long after the last change the preferences are saved (a held arrow key sends one request, not twenty). */
const SAVE_DELAY_MS = 400;
/** Conflicts answered in a row before the tab stops re-sending (another tab keeps changing them). */
const MAX_CONFLICTS = 3;

export type PreferencesHandle = {
  preferences: ReaderPreferences;
  /** True once the saved preferences have been read (until then the defaults show). */
  loaded: boolean;
  change(patch: Partial<ReaderPreferences>): void;
  /** Whether the shell shows dark, for "Follow app". */
  dark: boolean;
};

const pick = (record: ReaderPreferences): ReaderPreferences => ({
  theme: record.theme,
  font_size: record.font_size,
  font_family: record.font_family,
  line_height: record.line_height,
  page_width: record.page_width,
});

export function usePreferences(): PreferencesHandle {
  const [preferences, setPreferences] = useState<ReaderPreferences>(DEFAULT_PREFERENCES);
  const demo = useDemo();
  const [loaded, setLoaded] = useState(false);
  const [dark, setDark] = useState(false);
  const revision = useRef(0);
  const latest = useRef<ReaderPreferences>(DEFAULT_PREFERENCES);
  const timer = useRef<number | null>(null);
  const changed = useRef(false);

  useEffect(() => {
    let current = true;
    api.getPreferences().then(
      (record) => {
        if (!current) return;
        revision.current = record.revision;
        // A change made before the saved preferences arrived wins over them.
        if (!changed.current) {
          latest.current = pick(record);
          setPreferences(latest.current);
        }
        setLoaded(true);
      },
      () => {
        if (current) setLoaded(true);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = (): void => setDark(appIsDark(document.documentElement, media.matches));
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const save = useCallback(async (): Promise<void> => {
    // The hosted demo applies a change on screen and saves nothing (milestone review at e269d49).
    if (demo) return;
    for (let conflicts = 0; conflicts <= MAX_CONFLICTS; conflicts += 1) {
      const values = latest.current;
      try {
        const saved = await api.putPreferences({ operation_id: crypto.randomUUID(), expected_revision: revision.current, ...values });
        revision.current = saved.revision;
        return;
      } catch (error) {
        if (isApiFailure(error) && error.kind === 'conflict' && error.current !== null) {
          revision.current = error.current.revision;
          continue;
        }
        // Not saved this time (a stopped runtime, an expired session); the next change tries again.
        return;
      }
    }
  }, [demo]);

  useEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        void save();
      }
    },
    [save],
  );

  const change = useCallback(
    (patch: Partial<ReaderPreferences>): void => {
      changed.current = true;
      latest.current = { ...latest.current, ...patch };
      setPreferences(latest.current);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        void save();
      }, SAVE_DELAY_MS);
    },
    [save],
  );

  return { preferences, loaded, change, dark };
}

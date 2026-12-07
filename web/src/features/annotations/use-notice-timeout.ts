'use client';
// How long the note on the last change of a bookmark or a highlight stays (DES-0003, Behaviour 1 and 2): shared by use-bookmarks.ts
// and use-annotations.ts so that a delete offers Undo for the same 8 seconds in both.
import { useEffect } from 'react';

/** Calls `dismiss` with the notice's id once its time, by kind, is over; a newer notice starts its own time. */
export function useNoticeTimeout<Kind extends string>(notice: { id: number; kind: Kind } | null, durations: Record<Kind, number>, dismiss: (id: number) => void): void {
  useEffect(() => {
    if (notice === null) return undefined;
    const timer = window.setTimeout(() => dismiss(notice.id), durations[notice.kind]);
    return () => window.clearTimeout(timer);
  }, [notice, durations, dismiss]);
}

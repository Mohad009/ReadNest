'use client';
// The save side shared by the readers that show their book in the content frame (epub-reader.tsx, pdf-reader.tsx): one save
// controller per open book, saving as DES-0001 says (at most every 5 s when changed, on `visibilitychange` hidden and on
// `pagehide`), and the read grant closed when the reader goes (DES-0002, rule 3).
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../api/client.ts';
import { createSaveController, type SaveController } from './save-controller.ts';
import { initialState, readOnlyInitial, type InitialSave, type SaveState } from './save-machine.ts';

export function pageStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function useFrameSave({
  bookId,
  contentHash,
  grant,
  initial,
  readOnly = false,
}: {
  bookId: string;
  contentHash: string;
  grant: string;
  /** Fixed for the life of the reader (held in state by the caller). */
  initial: InitialSave;
  /** The hosted demo (T-0081, N6): no save is sent and the grant is not closed (the demo refuses both; the grant ends with its session). */
  readOnly?: boolean;
}): { save: SaveState; controllerRef: RefObject<SaveController | null> } {
  const [save, setSave] = useState<SaveState>(() => initialState(readOnly ? readOnlyInitial(initial) : initial));
  const controllerRef = useRef<SaveController | null>(null);

  useEffect(() => {
    const controller = createSaveController(
      {
        bookId,
        contentVersion: contentHash,
        storage: pageStorage(),
        now: () => Date.now(),
        setTimer: (callback, ms) => window.setTimeout(callback, ms),
        clearTimer: (handle) => window.clearTimeout(handle as number),
        newOperationId: () => crypto.randomUUID(),
        put: (request, options) => api.putProgress(bookId, request, options),
        onChange: setSave,
        readOnly,
      },
      initial,
    );
    controllerRef.current = controller;
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') controller.flush();
    };
    const onHide = (): void => {
      controller.flush();
      if (!readOnly) void api.closeGrant(grant, { keepalive: true }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      controller.flush();
      controller.dispose();
      controllerRef.current = null;
      if (!readOnly) void api.closeGrant(grant, { keepalive: true }).catch(() => undefined);
    };
  }, [bookId, contentHash, initial, grant, readOnly]);

  return { save, controllerRef };
}

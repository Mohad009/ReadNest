'use client';
// A book's highlights for a reader (DES-0003, Behaviours 2-4 and 9): the controller of annotation-controller.ts, started when the
// reader opens and stopped when it goes. Another tab of the book saving a change, or this tab becoming visible, reloads the list.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../api/client.ts';
import { pageStorage } from '../reader/use-frame-save.ts';
import { ANNOTATION_NOTICE_MS, createAnnotationController, type AnnotationController, type AnnotationsState } from './annotation-controller.ts';
import { createAnnotationSync } from './annotation-sync.ts';
import { tabId } from './tab.ts';
import { useNoticeTimeout } from './use-notice-timeout.ts';

const LOADING: AnnotationsState = { phase: 'loading', failure: null, refreshFailure: null, items: [], notice: null };

export type Annotations = { state: AnnotationsState; controller: AnnotationController; reload: () => void };

export function useAnnotations(bookId: string): Annotations {
  const [sync] = useState(() => createAnnotationSync(bookId));
  const [controller] = useState<AnnotationController>(() =>
    createAnnotationController({ bookId, tabId: tabId(), api, storage: pageStorage(), newOperationId: () => crypto.randomUUID(), announce: sync.announce }),
  );

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  // Another tab of the book saved a change, or this tab is shown again: read the list again (what this tab is changing is kept).
  useEffect(() => sync.subscribe(() => void controller.load()), [sync, controller]);

  const state = useSyncExternalStore(controller.subscribe, controller.getState, () => LOADING);
  const dismissNotice = useCallback((id: number) => controller.dismissNotice(id), [controller]);
  useNoticeTimeout(state.notice, ANNOTATION_NOTICE_MS, dismissNotice);
  const reload = useCallback(() => void controller.load(), [controller]);
  return { state, controller, reload };
}

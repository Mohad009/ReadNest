'use client';
// Imports from the library page: each file goes in its own request (a few at a time), then its job is polled until the book is
// ready, failed, canceled or found to be a duplicate. Every row can be canceled while it waits, uploads or is processed; a
// failure that is not a verdict on the file can be retried with the kept original or discarded (DES-0002, Behaviour 2); a
// request that got no answer, or a canceled import, can be sent again. An upload is never aborted: Cancel while it is being sent
// waits for its answer and cancels the import the runtime made, if it made one (canceledUploadStep).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, toFailure, type ApiFailure } from '../api/client.ts';
import { failureMessage, importFailureMessage } from '../api/messages.ts';
import {
  CANCELED_MESSAGE,
  canceledUploadStep,
  DISCARDED_MESSAGE,
  phaseOfBookState,
  pollDelayMs,
  isSettled,
  refusalBeforeSending,
  rowChangeForStatus,
  rowsForNewFiles,
  waitingRow,
  type ImportRow,
  type UploadAnswer,
} from './import-rows.ts';

const PARALLEL_UPLOADS = 3;
const GONE_MESSAGE = 'Readnest no longer tracks this import. Try it again.';

let rowCounter = 0;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function useImports(onBookReady: () => void) {
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [runtimeProblem, setRuntimeProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const waiting = useRef<string[]>([]);
  const running = useRef(0);
  const files = useRef(new Map<string, File>());
  /** The import id of each row the runtime accepted (read by Cancel, Retry and Discard without waiting for a render). */
  const importIds = useRef(new Map<string, string>());
  /** Each row's current run: a poll or upload of an older run changes nothing (a cancel, retry or resend starts a new one). */
  const runs = useRef(new Map<string, number>());
  /** The rows whose file is being sent; Cancel marks such a row canceling and acts on the upload's answer. */
  const sending = useRef(new Set<string>());
  const readyCallback = useRef(onBookReady);
  const upload = useRef<(key: string) => Promise<void>>(async () => {});
  const pumpAgain = useRef<() => void>(() => {});

  useEffect(() => {
    readyCallback.current = onBookReady;
  }, [onBookReady]);

  const patch = useCallback((key: string, change: Partial<ImportRow>): void => {
    if (!alive.current) return;
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));
  }, []);

  const newRun = useCallback((key: string): number => {
    const run = (runs.current.get(key) ?? 0) + 1;
    runs.current.set(key, run);
    return run;
  }, []);
  const isCurrent = useCallback((key: string, run: number): boolean => alive.current && runs.current.get(key) === run, []);

  /** A request of this row that failed: a stopped runtime or ended session is also said above the rows. */
  const noteProblem = useCallback((failure: ApiFailure): void => {
    if (failure.kind === 'runtime_stopped' || failure.kind === 'session_expired') setRuntimeProblem(failureMessage(failure));
  }, []);

  const pump = useCallback((): void => {
    while (running.current < PARALLEL_UPLOADS && waiting.current.length > 0) {
      const key = waiting.current.shift() as string;
      running.current += 1;
      void upload.current(key).finally(() => {
        running.current -= 1;
        pumpAgain.current();
      });
    }
  }, []);

  useEffect(() => {
    pumpAgain.current = pump;
  }, [pump]);

  /** Poll an accepted import until its job settles. A stopped runtime or an ended session is reported and polling goes on. */
  const track = useCallback(
    async (key: string, importId: string, run: number): Promise<void> => {
      for (let attempt = 0; isCurrent(key, run); attempt += 1) {
        await wait(pollDelayMs(attempt));
        if (!isCurrent(key, run)) return;
        try {
          const status = await api.getImportStatus(importId);
          if (!isCurrent(key, run)) return;
          setRuntimeProblem(null);
          patch(key, rowChangeForStatus(status));
          const phase = phaseOfBookState(status.state);
          if (phase === 'ready') readyCallback.current();
          if (isSettled(phase)) return;
        } catch (error) {
          if (!isCurrent(key, run)) return;
          const failure = toFailure(error);
          if (failure.kind === 'runtime_stopped' || failure.kind === 'session_expired') {
            noteProblem(failure);
            continue;
          }
          patch(key, { phase: 'failed', message: failure.status === 404 ? GONE_MESSAGE : importFailureMessage(failure.code), recovery: 'resend' });
          return;
        }
      }
    },
    [patch, isCurrent, noteProblem],
  );

  /**
   * Ask the runtime to cancel or discard an accepted import; a job that finished first shows how it ended. False when the runtime
   * did not answer: the row stays as it was, and Cancel can be pressed again.
   */
  const cancelAccepted = useCallback(
    async (key: string, importId: string, message: string): Promise<boolean> => {
      patch(key, { busy: true });
      try {
        await api.cancelImport(importId);
        newRun(key); // the poll of this import stops
        patch(key, { phase: 'canceled', message, recovery: 'resend', busy: false });
        return true;
      } catch (error) {
        const failure = toFailure(error);
        noteProblem(failure);
        if (failure.code === 'not_cancelable') {
          // It finished first: show how, once.
          const run = newRun(key);
          try {
            const status = await api.getImportStatus(importId);
            if (isCurrent(key, run)) {
              patch(key, { ...rowChangeForStatus(status), busy: false });
              if (phaseOfBookState(status.state) === 'ready') readyCallback.current();
            }
          } catch {
            patch(key, { phase: 'failed', message: importFailureMessage('not_cancelable'), recovery: 'none', busy: false });
          }
          return true;
        }
        if (failure.status === 404) {
          newRun(key);
          patch(key, { phase: 'failed', message: GONE_MESSAGE, recovery: 'resend', busy: false });
          return true;
        }
        patch(key, { busy: false });
        return false;
      }
    },
    [patch, newRun, isCurrent, noteProblem],
  );

  useEffect(() => {
    upload.current = async (key: string): Promise<void> => {
      const file = files.current.get(key);
      if (file === undefined || !alive.current) return;
      const run = runs.current.get(key) ?? 0;
      if (!isCurrent(key, run)) return;
      sending.current.add(key);
      patch(key, { phase: 'uploading', message: null });
      let answer: UploadAnswer;
      try {
        const outcome = await api.postImport(file);
        setRuntimeProblem(null);
        answer = 'duplicate_of' in outcome ? { kind: 'duplicate', bookId: outcome.duplicate_of } : { kind: 'accepted', importId: outcome.import_id, bookId: outcome.book_id, state: outcome.state };
      } catch (error) {
        const failure = toFailure(error);
        noteProblem(failure);
        answer = { kind: 'failed', answered: failure.status > 0, message: failureMessage(failure, true) };
      } finally {
        sending.current.delete(key);
      }
      if (answer.kind === 'accepted') importIds.current.set(key, answer.importId);

      if (runs.current.get(key) !== run) {
        // Canceled while it was being sent. The import the runtime made, if any, is canceled by id, even if the page has been left
        // since (a page that was only left is not a cancel: its import goes on, and the book appears when it is ready).
        const step = canceledUploadStep(answer);
        patch(key, step.change);
        if (step.kind === 'cancel' && !(await cancelAccepted(key, step.importId, CANCELED_MESSAGE)) && alive.current) {
          // The runtime did not answer the cancel: the row shows the import, which is followed again, and Cancel can be pressed.
          await track(key, step.importId, newRun(key));
        }
        return;
      }
      if (!alive.current) return;
      switch (answer.kind) {
        case 'duplicate':
          patch(key, { phase: 'duplicate', bookId: answer.bookId });
          return;
        case 'failed':
          patch(key, { phase: 'failed', message: answer.message, recovery: 'resend' });
          return;
        case 'accepted':
          patch(key, { phase: phaseOfBookState(answer.state), importId: answer.importId, bookId: answer.bookId });
          await track(key, answer.importId, run);
      }
    };
  }, [patch, track, isCurrent, noteProblem, cancelAccepted, newRun]);

  const add = useCallback(
    (list: readonly File[]): void => {
      const { rows: added, queued } = rowsForNewFiles(list, () => `import-${(rowCounter += 1)}`);
      if (added.length === 0) return;
      for (const row of added) {
        files.current.set(row.key, row.file);
        runs.current.set(row.key, 1);
      }
      waiting.current.push(...queued);
      setRows((current) => [...added, ...current]);
      pump();
    },
    [pump],
  );

  /** Send the file again as a new import (the runtime replaces a canceled or failed import of the same bytes). */
  const resend = useCallback(
    (key: string): void => {
      const file = files.current.get(key);
      if (file === undefined || refusalBeforeSending(file) !== null) return;
      newRun(key);
      importIds.current.delete(key);
      setRows((current) => current.map((row) => (row.key === key ? waitingRow(key, file) : row)));
      waiting.current.push(key);
      pump();
    },
    [pump, newRun],
  );

  const cancel = useCallback(
    (key: string): void => {
      const queuedAt = waiting.current.indexOf(key);
      if (queuedAt !== -1) {
        // Not sent yet: it just leaves the queue.
        waiting.current.splice(queuedAt, 1);
        newRun(key);
        patch(key, { phase: 'canceled', message: CANCELED_MESSAGE, recovery: 'resend' });
        return;
      }
      const importId = importIds.current.get(key);
      if (importId !== undefined) {
        void cancelAccepted(key, importId, CANCELED_MESSAGE);
        return;
      }
      if (sending.current.has(key)) {
        // Being sent: the upload is not stopped, since the runtime may already have the whole file and keep it. The row says it is
        // canceling, and the upload's answer is handled as a cancel (canceledUploadStep).
        newRun(key);
        patch(key, { busy: true });
      }
    },
    [patch, cancelAccepted, newRun],
  );

  const discard = useCallback(
    (key: string): void => {
      const importId = importIds.current.get(key);
      if (importId !== undefined) void cancelAccepted(key, importId, DISCARDED_MESSAGE);
    },
    [cancelAccepted],
  );

  /** Run a retryable failure's job again with its kept original (same book, fresh attempts). */
  const retry = useCallback(
    async (key: string): Promise<void> => {
      const importId = importIds.current.get(key);
      if (importId === undefined) return;
      patch(key, { busy: true });
      try {
        await api.retryImport(importId);
        setRuntimeProblem(null);
        const run = newRun(key);
        patch(key, { phase: 'checking', message: null, recovery: 'none', busy: false });
        await track(key, importId, run);
      } catch (error) {
        const failure = toFailure(error);
        noteProblem(failure);
        if (failure.code === 'not_retryable' || failure.status === 404) {
          newRun(key);
          patch(key, { phase: 'failed', message: failure.status === 404 ? GONE_MESSAGE : importFailureMessage('not_retryable'), recovery: 'resend', busy: false });
          return;
        }
        patch(key, { busy: false });
      }
    },
    [patch, track, newRun, noteProblem],
  );

  const clearSettled = useCallback((): void => {
    setRows((current) => current.filter((row) => !isSettled(row.phase) || row.busy));
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const startRetry = useCallback((key: string): void => void retry(key), [retry]);

  return { rows, runtimeProblem, add, resend, cancel, discard, retry: startRetry, clearSettled };
}

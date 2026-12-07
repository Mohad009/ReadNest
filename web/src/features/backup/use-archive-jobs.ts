'use client';
// The Backup and restore page's jobs (DES-0005, Behaviour 4 to 6; Interfaces, GET /api/archive-jobs/current): the latest backup and
// restore are read when the page opens, so a job started earlier is found again after a reload or a visit elsewhere, and read again
// every second while one is going or a backup waits to be downloaded (the download happens in the browser, outside the page). Each
// request the page makes keeps its operation ID until it is answered, so Try again after no answer is the same request.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArchiveJob } from '../../lib/contracts.ts';
import { api, toFailure, type ApiFailure } from '../api/client.ts';
import { announceLibraryRestored } from '../library/book-changes.ts';
import { uploadRestore, type RestoreUpload } from './restore-upload.ts';

const POLL_MS = 1000;
const LIVE_BACKUP = new Set(['queued', 'running', 'ready']);
const LIVE_RESTORE = new Set(['validating', 'preparing', 'replacing']);

/** What a part of the page is doing that the runtime does not know of yet: a request on its way, or one that failed. */
export type Asking = { busy: boolean; failure: ApiFailure | null };

export type Uploading = { sent: number; total: number };

export type ArchiveJobsHandle = {
  loaded: boolean;
  /** The jobs could not be read (the page offers Retry). */
  unreadable: ApiFailure | null;
  backup: ArchiveJob | null;
  restore: ArchiveJob | null;
  backupAsking: Asking;
  restoreAsking: Asking;
  uploading: Uploading | null;
  reload: () => void;
  makeBackup: () => void;
  cancelBackup: () => void;
  startRestore: (file: File) => void;
  cancelRestore: () => void;
  /** Resolves true when the library was replaced; false when it was refused (the reason is in `restoreAsking.failure`). */
  confirmRestore: () => Promise<boolean>;
};

const idle: Asking = { busy: false, failure: null };

export function useArchiveJobs(): ArchiveJobsHandle {
  const [loaded, setLoaded] = useState(false);
  const [unreadable, setUnreadable] = useState<ApiFailure | null>(null);
  const [backup, setBackup] = useState<ArchiveJob | null>(null);
  const [restore, setRestore] = useState<ArchiveJob | null>(null);
  const [backupAsking, setBackupAsking] = useState<Asking>(idle);
  const [restoreAsking, setRestoreAsking] = useState<Asking>(idle);
  const [uploading, setUploading] = useState<Uploading | null>(null);
  const [tick, setTick] = useState(0);
  const operations = useRef<Record<string, string>>({});
  const upload = useRef<RestoreUpload | null>(null);
  const canceledUpload = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      upload.current?.abort();
    };
  }, []);

  /** The operation ID of a request, kept until it is answered (`forget`). */
  const operation = (key: string): string => (operations.current[key] ??= crypto.randomUUID());
  const forget = (key: string): void => {
    delete operations.current[key];
  };

  // Read in promise callbacks only, so no state is set while an effect runs.
  const read = useCallback(
    (): Promise<void> =>
      api.currentArchiveJobs().then(
        (jobs) => {
          if (!alive.current) return;
          setBackup(jobs.backup);
          setRestore(jobs.restore);
          setUnreadable(null);
          setLoaded(true);
        },
        (error: unknown) => {
          if (!alive.current) return;
          setUnreadable(toFailure(error));
          setLoaded(true);
        },
      ),
    [],
  );

  useEffect(() => {
    void read();
  }, [read, tick]);

  const live = (backup !== null && LIVE_BACKUP.has(backup.state)) || (restore !== null && LIVE_RESTORE.has(restore.state));
  useEffect(() => {
    // A read that got no answer is tried again on the same beat while a job is going.
    if (!live) return;
    const timer = window.setTimeout(() => void read(), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [live, unreadable, backup, restore, read]);

  const reload = useCallback(() => setTick((n) => n + 1), []);

  const makeBackup = useCallback((): void => {
    setBackupAsking({ busy: true, failure: null });
    api.postBackup({ operation_id: operation('backup') }).then(
      (job) => {
        forget('backup');
        if (!alive.current) return;
        setBackup(job);
        setBackupAsking(idle);
      },
      (error: unknown) => {
        const failure = toFailure(error);
        if (failure.kind !== 'runtime_stopped') forget('backup');
        if (alive.current) setBackupAsking({ busy: false, failure });
      },
    );
  }, []);

  const cancel = useCallback(
    (job: ArchiveJob | null, key: string, set: (asking: Asking) => void): void => {
      if (job === null) return;
      set({ busy: true, failure: null });
      api.cancelArchiveJob(job.id, { operation_id: operation(key) }).then(
        () => {
          forget(key);
          if (!alive.current) return;
          set(idle);
          void read();
        },
        (error: unknown) => {
          const failure = toFailure(error);
          if (failure.kind !== 'runtime_stopped') forget(key);
          if (!alive.current) return;
          set({ busy: false, failure });
          void read();
        },
      );
    },
    [read],
  );

  const cancelBackup = useCallback(() => cancel(backup, `cancel-${backup?.id ?? ''}`, setBackupAsking), [cancel, backup]);

  const startRestore = useCallback((file: File): void => {
    canceledUpload.current = false;
    setRestoreAsking({ busy: true, failure: null });
    setUploading({ sent: 0, total: file.size });
    // A new file is a new request: an earlier upload's operation ID is not reused for different bytes.
    forget('restore');
    const sending = uploadRestore(file, operation('restore'), (sent, total) => {
      if (alive.current) setUploading({ sent, total });
    });
    upload.current = sending;
    sending.done.then(
      (job) => {
        forget('restore');
        upload.current = null;
        if (!alive.current) return;
        setUploading(null);
        setRestore(job);
        setRestoreAsking(idle);
      },
      (error: unknown) => {
        upload.current = null;
        forget('restore');
        if (!alive.current) return;
        setUploading(null);
        setRestoreAsking({ busy: false, failure: canceledUpload.current ? null : toFailure(error) });
        void read();
      },
    );
  }, [read]);

  const cancelRestore = useCallback((): void => {
    if (upload.current !== null) {
      canceledUpload.current = true;
      upload.current.abort();
      return;
    }
    cancel(restore, `cancel-${restore?.id ?? ''}`, setRestoreAsking);
  }, [cancel, restore]);

  const confirmRestore = useCallback(async (): Promise<boolean> => {
    if (restore === null) return false;
    const key = `confirm-${restore.id}`;
    setRestoreAsking({ busy: true, failure: null });
    try {
      const job = await api.confirmRestore(restore.id, { operation_id: operation(key) });
      forget(key);
      // The other tabs learn that every book was replaced: a library tab reads its list again, a reader tab says so.
      announceLibraryRestored();
      if (alive.current) {
        setRestore(job);
        setRestoreAsking(idle);
      }
      return true;
    } catch (error) {
      const failure = toFailure(error);
      if (failure.kind !== 'runtime_stopped') forget(key);
      if (alive.current) {
        setRestoreAsking({ busy: false, failure });
        void read();
      }
      return false;
    }
  }, [restore, read]);

  return { loaded, unreadable, backup, restore, backupAsking, restoreAsking, uploading, reload, makeBackup, cancelBackup, startRestore, cancelRestore, confirmRestore };
}

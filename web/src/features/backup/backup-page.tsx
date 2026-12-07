'use client';
// Backup and restore (DES-0005, Behaviour 3 to 8; UI states): a page of its own, reached from the library's sidebar, with two parts.
// Make a backup starts a background job, shows its progress with Cancel, then Download backup; once the whole file has been sent,
// Readnest keeps no copy. Restore from a backup… picks a file, uploads it, checks it and prepares every book again (with Cancel), then
// shows what the backup holds beside the library now, with Replace library… and Cancel. Nothing in the library changes until the
// confirmation. Each part shows idle, running, ready, done, failed (the plain message and Try again) and expired. The page can be left
// and come back to: the jobs go on, and the page finds them again (use-archive-jobs.ts).
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useDemo } from '../demo/demo-mode.tsx';
import { buttonClass } from '../../components/button.tsx';
import { ArrowLeftIcon, DownloadIcon, RefreshIcon, UploadIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';
import {
  BACKUP_DOWNLOADED,
  BACKUP_EXPIRED,
  BACKUP_NOTE,
  RESTORE_EXPIRED,
  backupFailureLine,
  backupProgressLine,
  backupReadyLine,
  countsLabel,
  requestFailureLine,
  restoreFailureLine,
  restoreProgressLine,
  restoreSummaryOf,
  restoredLine,
  uploadLine,
  whenLabel,
} from './archive-messages.ts';
import { ReplaceLibraryDialog } from './replace-library-dialog.tsx';
import { useArchiveJobs, type ArchiveJobsHandle } from './use-archive-jobs.ts';
import { api } from '../api/client.ts';

function Problem({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div role="alert" className="mt-3 space-y-3 text-base">
      <p>
        <span className="font-semibold text-danger">Needs attention. </span>
        {children}
      </p>
      {action}
    </div>
  );
}

function BackupPart({ jobs, otherBusy }: { jobs: ArchiveJobsHandle; otherBusy: boolean }) {
  const { backup, backupAsking } = jobs;
  const state = backup?.state ?? null;
  const running = state === 'queued' || state === 'running';
  const makeLabel = state === 'failed' ? 'Try again' : 'Make a backup';
  const make = (
    <button type="button" className={buttonClass.primary} disabled={backupAsking.busy || otherBusy} onClick={jobs.makeBackup}>
      {state === 'failed' ? <RefreshIcon /> : null}
      {backupAsking.busy ? 'Starting…' : makeLabel}
    </button>
  );

  let line: string | null = null;
  let actions: React.ReactNode = make;
  if (backup !== null && running) {
    line = backupProgressLine(backup);
    actions = (
      <button type="button" className={buttonClass.secondary} disabled={backupAsking.busy} onClick={jobs.cancelBackup}>
        Cancel
      </button>
    );
  } else if (backup !== null && state === 'ready') {
    line = backupReadyLine(backup);
    actions = (
      // The browser downloads the file itself (a backup can be gigabytes); the page learns it was sent from the job.
      <a href={api.backupFileUrl(backup.id)} download className={buttonClass.primary}>
        <DownloadIcon />
        Download backup
      </a>
    );
  } else if (state === 'downloaded') {
    line = BACKUP_DOWNLOADED;
  } else if (state === 'expired') {
    line = BACKUP_EXPIRED;
  }

  return (
    <section aria-labelledby="make-backup-heading" className="mt-6 rounded-xl border border-border bg-surface p-4">
      <h2 id="make-backup-heading" className="font-serif text-xl font-semibold">
        Make a backup
      </h2>
      <p role="status" className="mt-2 min-h-6 text-base">
        {line}
      </p>
      {backup !== null && state === 'failed' ? <Problem>{backupFailureLine(backup.error_code, backup.error_detail)}</Problem> : null}
      {backupAsking.failure === null ? null : <Problem>{requestFailureLine(backupAsking.failure, 'backup')}</Problem>}
      {otherBusy && !running ? <p className="mt-2 text-base text-text-muted">A restore is in progress. Make a backup once it has ended.</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">{actions}</div>
    </section>
  );
}

function RestorePart({ jobs, otherBusy }: { jobs: ArchiveJobsHandle; otherBusy: boolean }) {
  const { restore, restoreAsking, uploading } = jobs;
  const [confirming, setConfirming] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const replaceButton = useRef<HTMLButtonElement>(null);
  const state = uploading !== null ? 'uploading' : (restore?.state ?? null);
  const summary = restore === null ? null : restoreSummaryOf(restore);
  const checking = state === 'validating' || state === 'preparing';

  const pick = (): void => fileInput.current?.click();
  const chosen = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    setConfirming(false);
    if (file !== undefined) jobs.startRestore(file);
  };
  const confirm = (): void => {
    void jobs.confirmRestore().then((replaced) => {
      if (replaced) {
        setConfirming(false);
        heading.current?.focus();
      }
    });
  };

  const choose = (label: string, retry = false) => (
    <button type="button" className={buttonClass.secondary} disabled={restoreAsking.busy || otherBusy} onClick={pick}>
      {retry ? <RefreshIcon /> : <UploadIcon />}
      {label}
    </button>
  );

  let line: React.ReactNode = null;
  let actions: React.ReactNode = choose('Restore from a backup…');
  if (state === 'uploading' && uploading !== null) {
    line = uploadLine(uploading.sent, uploading.total);
    actions = (
      <button type="button" className={buttonClass.secondary} onClick={jobs.cancelRestore}>
        Cancel
      </button>
    );
  } else if (restore !== null && checking) {
    line = restoreProgressLine(restore);
    actions = (
      <button type="button" className={buttonClass.secondary} disabled={restoreAsking.busy} onClick={jobs.cancelRestore}>
        Cancel
      </button>
    );
  } else if (restore !== null && state === 'staged') {
    line = (
      <>
        <span className="block">{summary === null ? 'The backup is checked and ready to restore.' : `Backup made on ${whenLabel(summary.created_at)}: ${countsLabel(summary.backup)}.`}</span>
        {summary?.library ? <span className="block">{`Your library now: ${countsLabel(summary.library)}.`}</span> : null}
      </>
    );
    actions = (
      <>
        <button ref={replaceButton} type="button" className={`${buttonClass.secondary} border-danger text-danger`} disabled={restoreAsking.busy && !confirming} onClick={() => setConfirming(true)}>
          Replace library…
        </button>
        <button type="button" className={buttonClass.secondary} disabled={restoreAsking.busy} onClick={jobs.cancelRestore}>
          Cancel
        </button>
      </>
    );
  } else if (state === 'replacing') {
    line = 'Replacing your library…';
    actions = null;
  } else if (state === 'done') {
    line = restoredLine(summary);
    actions = (
      <>
        <Link href="/" className={buttonClass.primary}>
          Go to library
        </Link>
        {choose('Restore from another backup…')}
      </>
    );
  } else if (state === 'expired') {
    line = RESTORE_EXPIRED;
  } else if (state === 'failed') {
    actions = choose('Try again', true);
  }

  const askingProblem = restoreAsking.failure === null || confirming ? null : requestFailureLine(restoreAsking.failure, 'restore');

  return (
    <section aria-labelledby="restore-heading" className="mt-6 rounded-xl border border-border bg-surface p-4">
      <h2 ref={heading} id="restore-heading" tabIndex={-1} className="font-serif text-xl font-semibold outline-none">
        Restore from a backup
      </h2>
      <p className="mt-1 text-base text-text-muted">
        Restoring replaces your whole library with the backup. Readnest checks every file and prepares every book first, and changes nothing until you confirm; cancelling at the
        confirmation is a full check of the backup.
      </p>
      <p role="status" className="mt-2 min-h-6 text-base">
        {line}
      </p>
      {restore !== null && state === 'failed' ? (
        <Problem>
          {restoreFailureLine(restore.error_code, restore.error_detail)} Your library was not changed.
        </Problem>
      ) : null}
      {askingProblem === null ? null : <Problem>{askingProblem}</Problem>}
      {otherBusy && state !== 'uploading' && !checking ? <p className="mt-2 text-base text-text-muted">A backup is in progress. Restore once it has ended.</p> : null}
      <input ref={fileInput} type="file" accept=".tar,application/x-tar" className="hidden" tabIndex={-1} aria-hidden="true" onChange={chosen} />
      {actions === null ? null : <div className="mt-3 flex flex-wrap gap-2">{actions}</div>}
      {/* The dialog is there only while the restore waits for the confirmation: one canceled elsewhere or expired closes it. */}
      {confirming && restore !== null && state === 'staged' ? (
        <ReplaceLibraryDialog
          createdAt={summary?.created_at ?? restore.created_at}
          busy={restoreAsking.busy}
          problem={restoreAsking.failure === null ? null : requestFailureLine(restoreAsking.failure, 'restore')}
          onConfirm={confirm}
          onClose={() => setConfirming(false)}
          returnTo={() => replaceButton.current ?? heading.current}
        />
      ) : null}
    </section>
  );
}

export function BackupPage() {
  const demo = useDemo();
  const jobs = useArchiveJobs();
  useEffect(() => {
    document.title = 'Backup and restore — Readnest';
  }, []);

  const backupBusy = jobs.backup !== null && (jobs.backup.state === 'queued' || jobs.backup.state === 'running');
  const restoreBusy = jobs.uploading !== null || (jobs.restore !== null && ['validating', 'preparing', 'staged', 'replacing'].includes(jobs.restore.state));

  if (demo) {
    return (
      <div className="min-h-screen bg-background p-8 text-text">
        <h1 className="font-serif text-2xl font-semibold">Backup and restore</h1>
        <p className="mt-2 text-base text-text-muted">Not available in the read-only demo.</p>
        <Link href="/" className={`${buttonClass.secondary} mt-4`}>
          Back to the library
        </Link>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-text">
      <header className="flex items-center gap-3 border-b border-border bg-surface px-4 py-3 sm:px-8">
        <Link href="/" className={buttonClass.secondary}>
          <ArrowLeftIcon />
          Back to library
        </Link>
      </header>
      <main className="mx-auto max-w-3xl px-4 pb-16 pt-8 sm:px-8">
        <h1 className="font-serif text-[1.75rem] font-semibold leading-tight">Backup and restore</h1>
        <p className="mt-2 text-base text-text-muted">{BACKUP_NOTE}</p>
        {!jobs.loaded ? (
          <p role="status" className="mt-6 text-base text-text-muted">
            Reading your backups…
          </p>
        ) : jobs.unreadable !== null && jobs.backup === null && jobs.restore === null ? (
          <div className="mt-6">
            <Notice
              title="Backups could not be read"
              actions={
                <button type="button" className={buttonClass.secondary} onClick={jobs.reload}>
                  <RefreshIcon />
                  Retry
                </button>
              }
            >
              {jobs.unreadable.kind === 'session_expired' ? SESSION_EXPIRED_MESSAGE : jobs.unreadable.kind === 'runtime_stopped' ? RUNTIME_STOPPED_MESSAGE : 'Readnest could not read your backups. Try again.'}
            </Notice>
          </div>
        ) : (
          <>
            <BackupPart jobs={jobs} otherBusy={restoreBusy} />
            <RestorePart jobs={jobs} otherBusy={backupBusy} />
          </>
        )}
      </main>
    </div>
  );
}

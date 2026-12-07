// What the Backup and restore page says (DES-0005, Behaviour 3 to 7 and UI states), apart from React so it can be tested. Every
// line is plain text: a job's `error_detail` (a book's title, or what is wrong with a backup) is shown as text, never as markup.
// No React imports.
import type { ArchiveJob, ErrorCode, RestoreCounts, RestoreSummary } from '../../lib/contracts.ts';
import type { ApiFailure } from '../api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';

export const BACKUP_NOTE =
  'A backup holds your books, notes, positions, collections and settings in one file. It is not encrypted: keep it somewhere safe. Readnest does not delete or manage the copies you make.';

/** A size the way the page shows it: "1.2 GB", "340 MB", "12 KB" (decimal units, as Windows Explorer's downloads show them). */
export function sizeLabel(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(bytes >= 1e8 ? 0 : 1)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;
  return `${bytes} bytes`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

/** "5 December 2026 at 14:32", in the PC's time zone. */
export function whenLabel(iso: string, locale = 'en-GB'): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return 'an unknown date';
  const day = when.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
  const time = when.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${day} at ${time}`;
}

/** "5 December 2026". */
export function dayLabel(iso: string, locale = 'en-GB'): string {
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? 'an unknown date' : when.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
}

/** "40 books, 212 highlights, 31 bookmarks, 4 collections". */
export function countsLabel(counts: RestoreCounts): string {
  return [plural(counts.books, 'book'), plural(counts.highlights, 'highlight'), plural(counts.bookmarks, 'bookmark'), plural(counts.collections, 'collection')].join(', ');
}

const isCounts = (value: unknown): value is RestoreCounts => {
  if (typeof value !== 'object' || value === null) return false;
  const counts = value as Record<string, unknown>;
  return ['books', 'highlights', 'bookmarks', 'collections'].every((key) => typeof counts[key] === 'number');
};

/** A restore's summary, when the job has one in the shape the runtime writes (DES-0005, Behaviour 5); null otherwise. */
export function restoreSummaryOf(job: ArchiveJob): RestoreSummary | null {
  const summary = job.summary as Partial<RestoreSummary> | null;
  if (summary === null || typeof summary !== 'object' || typeof summary.created_at !== 'string' || !isCounts(summary.backup)) return null;
  return { created_at: summary.created_at, backup: summary.backup, library: isCounts(summary.library) ? summary.library : null };
}

/** "12 of 40 books", or nothing before the count is known. */
const ofBooks = (job: ArchiveJob): string => (job.progress.total > 0 ? ` ${job.progress.done.toLocaleString('en')} of ${plural(job.progress.total, 'book')}` : '');

export const backupProgressLine = (job: ArchiveJob): string => `Preparing your backup…${ofBooks(job)}`;
export const restoreProgressLine = (job: ArchiveJob): string => `Checking the backup…${ofBooks(job)}`;
export const uploadLine = (sent: number, total: number): string => `Uploading… ${total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0}%`;

export const backupReadyLine = (job: ArchiveJob): string => `Your backup is ready${job.byte_size === null ? '' : ` (${sizeLabel(job.byte_size)})`}.`;
// The backup counts as downloaded once its last byte is sent (DES-0005), so a Save As cancelled after that leaves no file anywhere.
export const BACKUP_DOWNLOADED = 'Backup downloaded. Readnest kept no copy. If your browser did not save the file, make the backup again.';
export const BACKUP_EXPIRED = 'Your backup was not downloaded within 24 hours, so Readnest deleted it. Make it again.';
export const RESTORE_EXPIRED = 'This restore was not confirmed within 24 hours, so Readnest deleted it. Your library was not changed. Start it again from the file.';
export const restoredLine = (summary: RestoreSummary | null): string => `Library restored from the backup${summary === null ? '' : ` of ${dayLabel(summary.created_at)}`}.`;

/** Why a backup failed, from its job (DES-0005, Failure). */
export function backupFailureLine(code: ErrorCode | null, detail: string | null): string {
  if (code === 'disk_full') return 'There is not enough free disk space to make the backup. Free some space, then make it again.';
  if (code === 'backup_failed' && detail !== null) return `The file of "${detail}" is not as it was imported, so the backup was not made.`;
  return 'Readnest stopped while making your backup. Make it again.';
}

/** Why a restore failed or was refused, from its job or its refusal (DES-0005, Behaviour 7). The library is unchanged in every case. */
export function restoreFailureLine(code: ErrorCode | null, detail: string | null): string {
  switch (code) {
    case 'restore_invalid':
      return detail === null ? 'This file is not a Readnest backup.' : `This backup is damaged: ${detail}.`;
    case 'restore_incompatible':
      return 'This backup was made by a newer version of Readnest. Update Readnest, then restore it.';
    case 'restore_too_large':
      return `This backup is larger than Readnest can restore (${detail ?? 'about 1 TB'}).`;
    case 'disk_full':
      return detail === null ? 'There is not enough free disk space to restore this backup.' : `There is not enough free disk space to restore this backup: ${detail}.`;
    case 'restore_failed':
      return detail === null ? 'The backup could not be restored, so nothing was restored.' : `The book "${detail}" in this backup could not be prepared again, so nothing was restored.`;
    case 'restore_interrupted':
      return 'Readnest stopped while restoring this backup, so nothing was restored. Start the restore again from the file.';
    case 'restore_busy':
      return 'Finish or cancel the imports in progress first.';
    case 'job_busy':
      return 'A backup or a restore is already in progress. Wait for it to end, or cancel it.';
    case 'not_staged':
      return 'This restore is no longer waiting for your confirmation. Start it again from the file.';
    default:
      return 'The backup could not be restored, so nothing was restored.';
  }
}

/** A request the page made that was refused or got no answer: what to say, and whether Try again may help. */
export function requestFailureLine(failure: ApiFailure, kind: 'backup' | 'restore'): string {
  if (failure.kind === 'runtime_stopped') return RUNTIME_STOPPED_MESSAGE;
  if (failure.kind === 'session_expired') return SESSION_EXPIRED_MESSAGE;
  if (kind === 'backup') {
    if (failure.code === 'job_busy') return 'A backup or a restore is already in progress. Wait for it to end, or cancel it.';
    if (failure.code === 'disk_full') return backupFailureLine('disk_full', null);
    return `The backup could not be started${failure.status > 0 ? ` (error ${failure.status})` : ''}.`;
  }
  return restoreFailureLine(failure.code, null);
}

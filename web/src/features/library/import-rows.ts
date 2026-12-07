// What an import row shows and offers, as pure helpers (UPL-01: each file has its own progress and outcome; UPL-05/08 and
// DES-0002 Behaviour 2: Cancel while queued or processing, Retry and Discard for a failure that is not a verdict on the file,
// no Retry for a rejected file).
import { isRetryableFailure, MAX_BYTES, type BookFormat, type BookState, type ImportStatus } from '../../lib/contracts.ts';
import { importFailureMessage } from '../api/messages.ts';
import { formatBytes } from './format.ts';

export type ImportPhase = 'queued' | 'uploading' | 'checking' | 'preparing' | 'ready' | 'duplicate' | 'failed' | 'canceled';

/**
 * How a failed row can be recovered: `retry` asks the runtime to run the same job again with its kept original (Retry and
 * Discard); `resend` sends the file again (a request that got no answer, or an import that can no longer be retried); `none`
 * is a rejection of the file itself, which the same bytes would get again.
 */
export type Recovery = 'retry' | 'resend' | 'none';

export type ImportRow = {
  key: string;
  file: File;
  phase: ImportPhase;
  /** The runtime's job for this file, once it accepted it. */
  importId: string | null;
  /** The book this import made, or the one it duplicated. */
  bookId: string | null;
  /** Why it failed or how it ended, in words for the person. */
  message: string | null;
  recovery: Recovery;
  /** A Cancel, Retry or Discard of this row is waiting for the runtime's answer. */
  busy: boolean;
};

/** Phases that will not change by themselves. */
export const isSettled = (phase: ImportPhase): boolean => phase === 'ready' || phase === 'duplicate' || phase === 'failed' || phase === 'canceled';

/** The phase a book's state means for the import behind it (`importing` and `validating` are the check; `processing` the preparation). */
export function phaseOfBookState(state: BookState): ImportPhase {
  switch (state) {
    case 'importing':
    case 'validating':
      return 'checking';
    case 'processing':
      return 'preparing';
    case 'ready':
      return 'ready';
    case 'canceled':
      return 'canceled';
    default:
      return 'failed';
  }
}

export const CANCELED_MESSAGE = 'Canceled. Nothing was added to your library.';
export const DISCARDED_MESSAGE = 'Discarded. Nothing was added to your library.';

/** The change a job's status makes to its row: its phase, and for a failure the words and the recovery the failure allows. */
export function rowChangeForStatus(status: Pick<ImportStatus, 'state' | 'error_code' | 'book_id'>): Partial<ImportRow> {
  const phase = phaseOfBookState(status.state);
  if (phase === 'canceled') return { phase, message: CANCELED_MESSAGE, recovery: 'resend' };
  if (phase === 'failed') {
    return { phase, message: importFailureMessage(status.error_code), recovery: isRetryableFailure(status.error_code) ? 'retry' : 'none' };
  }
  return { phase, bookId: status.book_id, message: null, recovery: 'none' };
}

/**
 * How the request that sent a file ended: the runtime accepted it as an import, found the same bytes already in the library, or
 * failed it. A failure is `answered` when the runtime replied (a refusal, which keeps nothing) and not when no answer came.
 */
export type UploadAnswer =
  | { kind: 'accepted'; importId: string; bookId: string; state: BookState }
  | { kind: 'duplicate'; bookId: string }
  | { kind: 'failed'; answered: boolean; message: string };

/** What follows an upload canceled while it was being sent: cancel the accepted import by id, or show how the row ended. */
export type CanceledUploadStep = { kind: 'cancel'; importId: string; change: Partial<ImportRow> } | { kind: 'show'; change: Partial<ImportRow> };

/**
 * An upload the person canceled while it was being sent is not stopped: once the runtime has the whole body it stores the file
 * and creates the import whatever the browser does next, and the browser cannot tell when that is. So the row says it is
 * canceling (`busy`) until the request ends, and its answer decides:
 * - accepted: the row shows the import the runtime made, still canceling, and it is canceled by id (POST
 *   /api/imports/:id/cancel), whose answer shows how it ended;
 * - the same bytes were already in the library: nothing new was added, so the row says so and links to the book;
 * - refused by the runtime: nothing was kept, so the row is canceled;
 * - no answer: the runtime may or may not have the file, so the row shows the failure, as it would without the cancel.
 */
export function canceledUploadStep(answer: UploadAnswer): CanceledUploadStep {
  switch (answer.kind) {
    case 'accepted':
      return {
        kind: 'cancel',
        importId: answer.importId,
        change: { phase: phaseOfBookState(answer.state), importId: answer.importId, bookId: answer.bookId, message: null, busy: true },
      };
    case 'duplicate':
      return { kind: 'show', change: { phase: 'duplicate', bookId: answer.bookId, busy: false } };
    case 'failed':
      return {
        kind: 'show',
        change: answer.answered
          ? { phase: 'canceled', message: CANCELED_MESSAGE, recovery: 'resend', busy: false }
          : { phase: 'failed', message: answer.message, recovery: 'resend', busy: false },
      };
  }
}

const LABELS: Record<ImportPhase, string> = {
  queued: 'Waiting',
  uploading: 'Adding to your library…',
  checking: 'Checking the file…',
  preparing: 'Preparing to read…',
  ready: 'Added',
  duplicate: 'Already in your library',
  failed: 'Could not be added',
  canceled: 'Canceled',
};

/** The words for a phase. Phases with an unknown duration are labelled, never shown as a percentage. */
export const phaseLabel = (phase: ImportPhase): string => LABELS[phase];

export type RowAction = 'cancel' | 'retry' | 'discard' | 'resend' | 'open';

/** The buttons a row shows, in order. */
export function rowActions(row: Pick<ImportRow, 'phase' | 'importId' | 'bookId' | 'recovery' | 'file'>): RowAction[] {
  switch (row.phase) {
    case 'queued':
    case 'uploading':
      return ['cancel'];
    case 'checking':
    case 'preparing':
      return row.importId === null ? [] : ['cancel'];
    case 'duplicate':
      return row.bookId === null ? [] : ['open'];
    case 'canceled':
      return refusalBeforeSending(row.file) === null ? ['resend'] : [];
    case 'failed':
      if (row.recovery === 'retry' && row.importId !== null) return ['retry', 'discard'];
      if (row.recovery === 'resend' && refusalBeforeSending(row.file) === null) return ['resend'];
      return [];
    default:
      return [];
  }
}

/** The format a file name chooses (the runtime checks it against the bytes), or null for a name Readnest does not import. */
export function formatOfName(name: string): BookFormat | null {
  const extension = /\.(txt|epub|pdf)$/i.exec(name)?.[1]?.toLowerCase();
  return extension === undefined ? null : (extension as BookFormat);
}

const FORMAT_NAMES: Record<BookFormat, string> = { epub: 'An EPUB', pdf: 'A PDF', txt: 'A text file' };

/** The limit of one format, in words for a refusal: "An EPUB can be up to 100 MiB." */
export function tooLargeMessage(format: BookFormat): string {
  return `This file is too large. ${FORMAT_NAMES[format]} can be up to ${formatBytes(MAX_BYTES[format]).replace('.0 ', ' ')}.`;
}

/** The limits shown before import (LOC-07, DESIGN.md Import), from the same constants the runtime enforces. */
export function importLimitsText(): string {
  const mib = (format: BookFormat): string => formatBytes(MAX_BYTES[format]).replace('.0 ', ' ');
  return MAX_BYTES.epub === MAX_BYTES.pdf
    ? `EPUB and PDF books up to ${mib('epub')} each, UTF-8 text (.txt) files up to ${mib('txt')}.`
    : `EPUB books up to ${mib('epub')}, PDF books up to ${mib('pdf')}, UTF-8 text (.txt) files up to ${mib('txt')}.`;
}

/** What the file picker offers. */
export const IMPORT_ACCEPT = '.epub,.pdf,.txt,application/epub+zip,application/pdf,text/plain';

/**
 * Why a file is not sent at all, in words for the person, or null when it goes: a name that is not .txt, .epub or .pdf (the
 * server's 415) or a size over that format's limit (its 413), in the server's order. A request the server would refuse before
 * reading its body is not made, so the reason does not depend on a connection that is still being written to.
 */
export function refusalBeforeSending(file: Pick<File, 'name' | 'size'>): string | null {
  const format = formatOfName(file.name);
  if (format === null) return importFailureMessage('unsupported_format');
  if (file.size > MAX_BYTES[format]) return tooLargeMessage(format);
  return null;
}

/** A row for a file that waits to be sent. */
export const waitingRow = (key: string, file: File): ImportRow => ({
  key,
  file,
  phase: 'queued',
  importId: null,
  bookId: null,
  message: null,
  recovery: 'none',
  busy: false,
});

/** Seconds to wait before asking again: quick at first, slower for a long job, at most 5 s. */
export function pollDelayMs(attempt: number): number {
  return Math.min(5000, 400 + attempt * 300);
}

/** The rows for files just added, and the keys of those that wait to be sent (a refused file has a failed row and is not sent). */
export function rowsForNewFiles(files: readonly File[], nextKey: () => string): { rows: ImportRow[]; queued: string[] } {
  const rows: ImportRow[] = [];
  const queued: string[] = [];
  for (const file of files) {
    const key = nextKey();
    const refusal = refusalBeforeSending(file);
    if (refusal === null) {
      rows.push(waitingRow(key, file));
      queued.push(key);
    } else {
      rows.push({ ...waitingRow(key, file), phase: 'failed', message: refusal });
    }
  }
  return { rows, queued };
}

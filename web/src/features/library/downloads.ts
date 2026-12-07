// A book's downloads, from Details or the card or row menu (DES-0005, Behaviour 1 and 2): where each is asked for, the name it is
// saved under when the runtime offers none, and what a failed one says. No React imports.
import type { ApiFailure } from '../api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';

/** The original file, or the notes in one of the two export formats. */
export type Want = { kind: 'original' } | { kind: 'notes'; format: 'markdown' | 'json' };

/** What a second download asked for while one runs says; it is not run (T-0057; DES-0005, UI states). */
export const ALREADY_DOWNLOADING = 'A download is already in progress.';

export const downloadPath = (bookId: string, want: Want): string =>
  want.kind === 'original'
    ? `/api/books/${encodeURIComponent(bookId)}/download`
    : `/api/books/${encodeURIComponent(bookId)}/notes-export?format=${want.format}`;

/** The name a download is saved under when the runtime's answer names none. */
export const fallbackFileName = (format: string, want: Want): string =>
  want.kind === 'original' ? `book.${format}` : `notes${want.format === 'json' ? '.json' : '.md'}`;

/** What a failed download says. */
export function downloadFailureMessage(failure: ApiFailure, want: Want['kind']): string {
  if (failure.kind === 'runtime_stopped') return RUNTIME_STOPPED_MESSAGE;
  if (failure.kind === 'session_expired') return SESSION_EXPIRED_MESSAGE;
  if (failure.status === 404) return 'This book is not in your library any more.';
  if (failure.code === 'content_mismatch') return "This book's file on this PC is not as it was imported, so it was not downloaded.";
  return want === 'original' ? 'The original file could not be downloaded. Try again.' : 'The notes could not be exported. Try again.';
}

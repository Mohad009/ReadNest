// What a failed Delete book says (DES-0004, Behaviour 7 and Failure): `retry` says whether the same request, with the same operation ID,
// is worth sending again (it got no answer, or the runtime failed); a refusal would only be refused again. No React imports.
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';
import type { ApiFailure } from '../api/client.ts';
import { isRetryable } from './book-changes.ts';

export function deleteFailure(failure: ApiFailure): { message: string; retry: boolean } {
  if (failure.kind === 'runtime_stopped') return { message: RUNTIME_STOPPED_MESSAGE, retry: true };
  if (failure.kind === 'session_expired') return { message: SESSION_EXPIRED_MESSAGE, retry: false };
  if (failure.code === 'book_busy') return { message: "This book's import has not finished. Cancel the import from the library instead of deleting the book.", retry: false };
  if (isRetryable(failure)) return { message: 'Readnest could not delete this book. Try again.', retry: true };
  return { message: `The book was not deleted${failure.status > 0 ? ` (error ${failure.status})` : ''}.`, retry: false };
}

/** The status message the library shows once the book is gone (DES-0004, Behaviour 7). */
export const deletedStatus = (title: string): string => `Deleted "${title}".`;

// The title of the book just deleted, kept for the library screen the reader is taken back to (a client-side navigation keeps this
// module). The library shows it for a few seconds and clears it.
let justDeleted: string | null = null;
export const rememberDeleted = (title: string): void => {
  justDeleted = title;
};
export const peekDeleted = (): string | null => justDeleted;
export const clearDeleted = (): void => {
  justDeleted = null;
};

// What the sidebar's storage line knows (DES-0004, Behaviour 9 and Failure): which deleted books are still being removed from this PC and
// which could not be, read from GET /api/deletions. While a deletion is pending the list is read again every `POLL_MS`, so the line
// goes away by itself when the cleanup is done and turns into the failure when it was not. A failure is shown as the runtime reports it,
// and a Retry that fails or gets no answer says so (the same operation ID is sent again, which the runtime answers the same way).
// A list that cannot be read keeps what was shown and says so; it is never taken for "nothing is pending". No React imports.
import type { DeletionEntry } from '../../lib/contracts.ts';
import { toFailure, type ApiClient, type ApiFailure } from '../api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../api/messages.ts';
import { isRetryable } from './book-changes.ts';

/** How long after a read that still shows a pending deletion the list is read again. */
export const POLL_MS = 1500;

export type DeletionsView = {
  /** The deletions the runtime listed at the last answer; null until the first one. */
  entries: DeletionEntry[] | null;
  /** The last read got no answer while the line was showing a deletion: what is shown may be out of date. */
  unreadable: boolean;
  /** A Retry is on its way. */
  retrying: boolean;
  /** Why the last Retry did not start the cleanup again; null when it did. */
  problem: string | null;
  /** A deletion tried again from this tab failed again. */
  failedAgain: boolean;
};

export const INITIAL_VIEW: DeletionsView = { entries: null, unreadable: false, retrying: false, problem: null, failedAgain: false };

const booksOf = (count: number): string => `${count} book${count === 1 ? '' : 's'}`;

/** "Removing 1 book…" (the count of the deletions the cleanup is working on). */
export const removingLine = (count: number): string => `Removing ${booksOf(count)}…`;

/** "1 deleted book could not be fully removed from this PC." */
export const failedLine = (count: number): string => `${count} deleted book${count === 1 ? '' : 's'} could not be fully removed from this PC.`;

/** What may be behind a failed cleanup, and what happens next (the runtime tries again at its next start). */
export const FAILED_HINT = 'A file may be open in another program. Close it and choose Retry; Readnest also tries again the next time it starts.';
export const FAILED_AGAIN = 'It was tried again and could not be removed.';
export const UNREADABLE = 'Readnest could not check on the deleted books just now.';

/** The counts the line shows; a deletion that is neither pending nor failed does not exist. */
export function countsOf(view: DeletionsView): { pending: number; failed: number } {
  const entries = view.entries ?? [];
  return { pending: entries.filter((entry) => entry.state === 'pending').length, failed: entries.filter((entry) => entry.state === 'failed').length };
}

/** What a Retry that did not start the cleanup says; `null` when the failure needs no word (the deletion has finished or was tried again). */
export function retryProblem(failure: ApiFailure): string | null {
  if (failure.status === 404 || failure.code === 'not_retryable') return null;
  if (failure.kind === 'runtime_stopped') return RUNTIME_STOPPED_MESSAGE;
  if (failure.kind === 'session_expired') return SESSION_EXPIRED_MESSAGE;
  if (isRetryable(failure)) return 'Readnest could not try again just now. Choose Retry once more.';
  return `Readnest could not try again${failure.status > 0 ? ` (error ${failure.status})` : ''}.`;
}

export type DeletionsDeps = {
  api: Pick<ApiClient, 'listDeletions' | 'retryDeletion'>;
  /** Called with the whole view after every change. */
  onView: (view: DeletionsView) => void;
  newOperationId?: () => string;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type DeletionsWatch = {
  /** Reads the list now (the tab came back, another tab deleted a book, a screen asked). */
  refresh(): void;
  /** Tries every failed deletion again; resolves once the runtime has answered each. */
  retry(): Promise<void>;
  view(): DeletionsView;
  /** Stops the timer and ignores every answer still on its way. */
  dispose(): void;
};

export function createDeletionsWatch({ api, onView, newOperationId = () => crypto.randomUUID(), setTimer = (run, ms) => setTimeout(run, ms), clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }: DeletionsDeps): DeletionsWatch {
  let view = INITIAL_VIEW;
  let disposed = false;
  let timer: unknown = null;
  let sequence = 0;
  // The operation ID of a Retry that got no answer stays for the next one, so the runtime answers it as the same request.
  const operations = new Map<string, string>();
  // The attempts a deletion had when this tab asked for it again: a failed one with more has been tried and has failed again.
  const retriedAt = new Map<string, number>();

  const set = (patch: Partial<DeletionsView>): void => {
    view = { ...view, ...patch };
    onView(view);
  };

  const stopTimer = (): void => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  async function load(): Promise<void> {
    stopTimer();
    const mine = ++sequence;
    try {
      const entries = await api.listDeletions();
      if (disposed || mine !== sequence) return;
      const ids = new Set(entries.map((entry) => entry.book_id));
      for (const id of [...retriedAt.keys()]) if (!ids.has(id)) retriedAt.delete(id);
      const failedAgain = entries.some((entry) => entry.state === 'failed' && entry.attempts > (retriedAt.get(entry.book_id) ?? Infinity));
      // A problem with the last Retry is about a failed deletion; once none is left there is nothing to say.
      set({ entries, unreadable: false, failedAgain, problem: entries.some((entry) => entry.state === 'failed') ? view.problem : null });
    } catch {
      if (disposed || mine !== sequence) return;
      // No answer says nothing about the deletions: what was shown stays, and says it may be out of date.
      set({ unreadable: (view.entries ?? []).length > 0 });
    }
    if (countsOf(view).pending > 0) timer = setTimer(() => void load(), POLL_MS);
  }

  return {
    refresh() {
      if (!disposed) void load();
    },

    async retry() {
      if (disposed || view.retrying) return;
      const failed = (view.entries ?? []).filter((entry) => entry.state === 'failed');
      if (failed.length === 0) return;
      set({ retrying: true, problem: null, failedAgain: false });
      let problem: string | null = null;
      for (const entry of failed) {
        const operationId = operations.get(entry.book_id) ?? newOperationId();
        operations.set(entry.book_id, operationId);
        try {
          await api.retryDeletion(entry.book_id, { operation_id: operationId });
          operations.delete(entry.book_id);
          retriedAt.set(entry.book_id, entry.attempts);
        } catch (error) {
          const failure = toFailure(error);
          // A request that got no answer is sent again as it was; a refusal would only be refused again.
          if (!isRetryable(failure)) operations.delete(entry.book_id);
          problem ??= retryProblem(failure);
        }
        if (disposed) return;
      }
      set({ retrying: false, problem });
      void load();
    },

    view: () => view,

    dispose() {
      disposed = true;
      stopTimer();
    },
  };
}

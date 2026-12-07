'use client';
// A change to a book's title or author, from the Edit details dialog or Use original details (DES-0004, Behaviour 6 and Failure). It
// keeps the request's operation ID while it gets no answer, so that Retry replays it; when another tab changed the book first
// (409 revision_conflict) it adopts the current book, and asks with the both-versions dialog only when the other tab changed the
// title or author this change sets (`resolveTextConflict`), else it sends the change again on the current revision.
import { useCallback, useRef, useState } from 'react';
import { api, toFailure } from '../api/client.ts';
import { MAX_CONFLICTS, isBookRecord, replayOf, resolveTextConflict, sendTextChange, textProblem, type Book, type TextChange, type TextProblem, type TextRow } from './book-changes.ts';

type Base = { title: string; author: string };
export type TextConflict = { rows: TextRow[]; at: Date; change: TextChange; base: Base };

export type TextChangeHandle = {
  busy: boolean;
  /** Why the change is not saved, and whether it is one Retry can help with. */
  problem: TextProblem | null;
  conflict: TextConflict | null;
  /** Sends the change; `base` is the title and author the reader saw before they changed them. */
  submit(change: TextChange, base: Base): Promise<void>;
  keepMine(): void;
  keepOther(): void;
  /** Escape on the both-versions dialog: the choice is left for later. */
  leaveConflict(): void;
  clearProblem(): void;
  /** Sends again the change that failed (same operation ID while the book is on the same revision), whatever dialog is or is not open. */
  retry(): void;
};

export function useTextChange({
  bookId,
  revision,
  adopt,
  onSaved,
  settle,
  announce,
}: {
  bookId: string;
  /** The revision of the book as this tab last saw it (read when a request is made). */
  revision: () => number;
  /** The runtime's book (the answer, or the current book of a conflict) becomes the one the screen shows. */
  adopt: (book: Book) => void;
  /** The change is done: saved here, or the other tab's version kept. */
  onSaved: (book: Book) => void;
  /** Resolves when the status and favourite changes already queued have been sent (a change on a stale revision would conflict with them). */
  settle: () => Promise<void>;
  announce: () => void;
}): TextChangeHandle {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<TextProblem | null>(null);
  const [conflict, setConflict] = useState<TextConflict | null>(null);
  const attempt = useRef<{ key: string; operationId: string; revision: number } | null>(null);
  const theirs = useRef<Book | null>(null);
  const working = useRef(false);

  const run = useCallback(
    async (change: TextChange, base: Base): Promise<void> => {
      if (working.current) return;
      working.current = true;
      setBusy(true);
      setProblem(null);
      try {
        await settle();
        for (let conflicts = 0; ; conflicts += 1) {
          const key = JSON.stringify(change);
          const at = revision();
          // The same change on the same revision is the same request, and keeps its operation ID; anything else is a new request.
          if (attempt.current === null || attempt.current.key !== key || attempt.current.revision !== at) attempt.current = { key, operationId: crypto.randomUUID(), revision: at };
          try {
            const saved = await sendTextChange(api, bookId, change, attempt.current);
            adopt(saved);
            announce();
            onSaved(saved);
            return;
          } catch (error) {
            const failure = toFailure(error);
            if (failure.kind !== 'conflict' || !isBookRecord(failure.current) || conflicts >= MAX_CONFLICTS) {
              setProblem(textProblem(failure, change, base));
              return;
            }
            const current = failure.current;
            adopt(current);
            const verdict = resolveTextConflict(change, base, current);
            if (verdict.kind === 'same') {
              onSaved(current);
              return;
            }
            if (verdict.kind === 'ask') {
              theirs.current = current;
              setConflict({ rows: verdict.rows, at: new Date(), change, base });
              return;
            }
            // Only a status or a favourite mark changed: the next round sends this change on the current revision.
          }
        }
      } finally {
        working.current = false;
        setBusy(false);
      }
    },
    [adopt, announce, bookId, onSaved, revision, settle],
  );

  const keepMine = useCallback((): void => {
    if (conflict === null) return;
    setConflict(null);
    void run(conflict.change, conflict.base);
  }, [conflict, run]);

  const keepOther = useCallback((): void => {
    const current = theirs.current;
    setConflict(null);
    if (current !== null) onSaved(current);
  }, [onSaved]);

  const retry = useCallback((): void => {
    const again = replayOf(problem);
    if (again !== null) void run(again.change, again.base);
  }, [problem, run]);

  return {
    busy,
    problem,
    conflict,
    submit: run,
    keepMine,
    keepOther,
    leaveConflict: () => setConflict(null),
    clearProblem: () => setProblem(null),
    retry,
  };
}

'use client';
// The sidebar's storage line (DES-0004, Behaviour 9; DESIGN.md, Components and behavior): "Removing 1 book…" while a deleted book's
// files and rows are being removed, and "1 deleted book could not be fully removed from this PC." with Retry when they could not be.
// Nothing is shown when no deletion is pending or failed. The region is always there, so a change in it is announced.
import { buttonClass } from '../../components/button.tsx';
import { RefreshIcon } from '../../components/icons.tsx';
import { FAILED_AGAIN, FAILED_HINT, UNREADABLE, countsOf, failedLine, removingLine } from './deletions-watch.ts';
import type { DeletionsHandle } from './use-deletions.ts';

export function StorageLine({ deletions }: { deletions: DeletionsHandle }) {
  const { view, reload, retry } = deletions;
  const { pending, failed } = countsOf(view);
  const quiet = pending === 0 && failed === 0;
  return (
    <div role="status" aria-live="polite" data-storage-line className={quiet ? undefined : 'mt-6 space-y-2 px-2 text-sm text-text-muted'}>
      {pending > 0 ? <p>{removingLine(pending)}</p> : null}
      {failed > 0 ? (
        <div className="space-y-2">
          <p className="font-medium text-text">{failedLine(failed)}</p>
          {view.failedAgain && !view.retrying ? <p>{FAILED_AGAIN}</p> : null}
          <p>{FAILED_HINT}</p>
          {view.problem === null ? null : (
            <p>
              <span className="font-semibold text-danger">Needs attention.</span> {view.problem}
            </p>
          )}
          <button type="button" className={buttonClass.secondary} disabled={view.retrying} onClick={retry}>
            <RefreshIcon />
            {view.retrying ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : null}
      {view.unreadable && !quiet ? (
        <div className="space-y-2">
          <p>{UNREADABLE}</p>
          <button type="button" className={buttonClass.secondary} onClick={reload}>
            Check again
          </button>
        </div>
      ) : null}
    </div>
  );
}

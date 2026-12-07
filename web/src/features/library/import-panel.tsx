'use client';
// The per-file import rows: each file has its own state and readable outcome (UPL-01). A row can be canceled while it waits, is
// sent or is processed; a failure that is not a verdict on the file offers Retry and Discard; a rejected file shows its reason
// and no Retry, since the same bytes would fail again (DES-0002, Behaviour 2); a book already in the library links to it.
import Link from 'next/link';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, CheckIcon, CloseIcon, RefreshIcon } from '../../components/icons.tsx';
import { formatBytes } from './format.ts';
import { isSettled, phaseLabel, rowActions, type ImportRow } from './import-rows.ts';

function Outcome({ row }: { row: ImportRow }) {
  if (row.phase === 'failed') {
    return (
      <p className="flex min-w-0 items-start gap-2 text-sm text-danger">
        <AlertIcon className="mt-0.5 size-4" />
        <span className="min-w-0 break-words">
          <span className="font-semibold">{phaseLabel(row.phase)}.</span> {row.message}
        </span>
      </p>
    );
  }
  if (row.phase === 'ready' || row.phase === 'duplicate') {
    return (
      <p className="flex items-center gap-2 text-sm text-success">
        <CheckIcon className="size-4" />
        <span>{phaseLabel(row.phase)}</span>
      </p>
    );
  }
  if (row.phase === 'canceled') return <p className="min-w-0 break-words text-sm text-text-muted">{row.message ?? phaseLabel(row.phase)}</p>;
  return <p className="text-sm text-text-muted">{phaseLabel(row.phase)}</p>;
}

type Handlers = { onCancel: (key: string) => void; onRetry: (key: string) => void; onDiscard: (key: string) => void; onResend: (key: string) => void };

function Actions({ row, nameId, handlers }: { row: ImportRow; nameId: string; handlers: Handlers }) {
  const actions = rowActions(row);
  if (actions.length === 0) return null;
  // Every row has the same button words; the file name describes each one, so a screen reader hears which file it acts on.
  const common = { 'aria-describedby': nameId, disabled: row.busy } as const;
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((action) => {
        switch (action) {
          case 'cancel':
            return (
              <button key={action} type="button" className={buttonClass.secondary} {...common} onClick={() => handlers.onCancel(row.key)}>
                <CloseIcon className="size-4" />
                {row.busy ? 'Canceling…' : 'Cancel'}
              </button>
            );
          case 'retry':
            return (
              <button key={action} type="button" className={buttonClass.primary} {...common} onClick={() => handlers.onRetry(row.key)}>
                <RefreshIcon className="size-4" />
                Retry
              </button>
            );
          case 'discard':
            return (
              <button key={action} type="button" className={buttonClass.secondary} {...common} onClick={() => handlers.onDiscard(row.key)}>
                Discard
              </button>
            );
          case 'resend':
            return (
              <button key={action} type="button" className={buttonClass.secondary} {...common} onClick={() => handlers.onResend(row.key)}>
                {row.phase === 'canceled' ? 'Import again' : 'Try again'}
              </button>
            );
          case 'open':
            return row.bookId === null ? null : (
              <Link key={action} href={`/books/${row.bookId}`} className={buttonClass.secondary} aria-describedby={nameId}>
                Open book
              </Link>
            );
        }
      })}
    </div>
  );
}

export function ImportPanel({ rows, onClear, ...handlers }: { rows: readonly ImportRow[]; onClear: () => void } & Handlers) {
  if (rows.length === 0) return null;
  const anySettled = rows.some((row) => isSettled(row.phase) && !row.busy);
  return (
    <section aria-labelledby="imports-heading" className="mt-6 rounded-xl border border-border bg-surface">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
        <h2 id="imports-heading" className="text-base font-semibold">
          Imports
        </h2>
        {anySettled ? (
          <button type="button" className={`${buttonClass.quiet}`} onClick={onClear}>
            Clear finished
          </button>
        ) : null}
      </div>
      <ul className="divide-y divide-border">
        {rows.map((row) => {
          const nameId = `${row.key}-name`;
          return (
            <li key={row.key} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <p id={nameId} dir="auto" className="truncate text-base font-medium" title={row.file.name}>
                  {row.file.name}
                </p>
                <p className="text-sm text-text-muted">{formatBytes(row.file.size)}</p>
              </div>
              <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1 basis-40" aria-live="polite">
                  <Outcome row={row} />
                </div>
                <Actions row={row} nameId={nameId} handlers={handlers} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

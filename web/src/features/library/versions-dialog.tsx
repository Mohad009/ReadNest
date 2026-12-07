'use client';
// The both-versions dialog of DES-0004 *Failure* and DESIGN.md *Conflicts*, for a title, an author or a collection's name changed in
// two tabs: what the other tab made (and when this tab learned of it) and what this tab was saving, with an explicit choice. Escape
// leaves the choice for later and keeps what the reader typed.
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { clockTime, type TextRow } from './book-changes.ts';

function Version({ heading, rows, pick }: { heading: string; rows: TextRow[]; pick: 'theirs' | 'mine' }) {
  return (
    <section className="rounded-lg border border-control-border bg-surface p-3">
      <h3 className="text-base font-semibold">{heading}</h3>
      <dl className="mt-1 text-base">
        {rows.map((row) => (
          <div key={row.field} className="mt-1">
            <dt className="text-sm text-text-muted">{row.field}</dt>
            <dd dir="auto" className="break-words">
              {row[pick] === '' ? <span className="text-text-muted">(none)</span> : row[pick]}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function VersionsDialog({
  title = 'Changed in another tab',
  rows,
  at,
  busy,
  problem,
  onKeepMine,
  onKeepOther,
  onClose,
}: {
  title?: string;
  rows: TextRow[];
  /** When this tab learned of the other tab's version. */
  at: Date;
  busy: boolean;
  /** Why the choice could not be carried out, if it could not. */
  problem: string | null;
  onKeepMine: () => void;
  onKeepOther: () => void;
  onClose: () => void;
}) {
  return (
    <ModalDialog title={title} onClose={onClose}>
      <p className="text-base">Two tabs changed this at the same time. Choose the version to keep.</p>
      <Version heading={`Changed in another tab at ${clockTime(at)}`} rows={rows} pick="theirs" />
      <Version heading="Your version in this tab, not saved" rows={rows} pick="mine" />
      {problem === null ? null : (
        <p role="alert" className="text-base text-danger">
          {problem}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={buttonClass.secondary} aria-disabled={busy ? true : undefined} onClick={() => !busy && onKeepOther()}>
          Keep the other version
        </button>
        <button type="button" className={buttonClass.primary} aria-disabled={busy ? true : undefined} onClick={() => !busy && onKeepMine()}>
          {busy ? 'Saving…' : "Keep this tab's version"}
        </button>
      </div>
    </ModalDialog>
  );
}

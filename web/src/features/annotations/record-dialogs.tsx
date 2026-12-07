'use client';
// The conflict and deleted dialogs of DES-0003 Behaviour 9, for any record kept in two tabs: bookmarks now, notes in T-0018 (which
// adds Keep both and Save as new through `onKeepBoth` and `onSaveAsNew`). Each says when and where a version was made, offers the
// choices as buttons, closes on Escape (the change stays unsaved and the panel offers Choose) and never decides for the reader.
import type { ReactNode } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';

/** "2:02 PM", or "14:02" where that is the way of the language; empty when the time is not a time. */
export function timeOf(iso: string): string {
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? '' : when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function Version({ heading, tone, children }: { heading: string; tone: 'theirs' | 'mine'; children: ReactNode }) {
  return (
    <section className={`rounded-lg border p-3 ${tone === 'mine' ? 'border-control-border bg-surface' : 'border-border bg-surface-muted'}`}>
      <h3 className="text-sm font-semibold text-text-muted">{heading}</h3>
      <div dir="auto" className="mt-1 text-base break-words whitespace-pre-wrap">
        {children}
      </div>
    </section>
  );
}

export function ConflictDialog({
  what,
  other,
  mine,
  onKeepMine,
  onKeepTheirs,
  onKeepBoth,
  onClose,
  returnTo,
}: {
  /** "bookmark" or "note": what the two versions are of. */
  what: string;
  /** The version saved in the other tab: its text, when it was saved (an ISO time) and whether this tab made it. */
  other: { text: string; at: string; inThisTab: boolean };
  /** This tab's unsaved version. */
  mine: string;
  onKeepMine: () => void;
  onKeepTheirs: () => void;
  /** For a note only: this tab's note as a new highlight on the same passage. */
  onKeepBoth?: () => void;
  onClose: () => void;
  returnTo?: () => HTMLElement | null;
}) {
  const at = timeOf(other.at);
  return (
    <ModalDialog title={`This ${what} was changed in another tab`} onClose={onClose} returnTo={returnTo}>
      <p className="text-base">The {what} was saved in another tab while you were changing it here. Choose which version to keep.</p>
      <Version heading={`${other.inThisTab ? 'Saved earlier in this tab' : 'Changed in another tab'}${at === '' ? '' : ` at ${at}`}`} tone="theirs">
        {other.text}
      </Version>
      <Version heading="Your version in this tab, not saved" tone="mine">
        {mine}
      </Version>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
        <button type="button" className={`${buttonClass.primary} whitespace-normal!`} onClick={onKeepMine}>
          Keep this tab&rsquo;s version
        </button>
        <button type="button" className={`${buttonClass.secondary} whitespace-normal!`} onClick={onKeepTheirs}>
          Keep the other version
        </button>
        {onKeepBoth === undefined ? null : (
          <button type="button" className={`${buttonClass.secondary} whitespace-normal!`} onClick={onKeepBoth}>
            Keep both
          </button>
        )}
      </div>
    </ModalDialog>
  );
}

export function DeletedDialog({
  what,
  text,
  onDismiss,
  onSaveAsNew,
  onClose,
  returnTo,
}: {
  what: string;
  /** This tab's unsaved version. */
  text: string;
  onDismiss: () => void;
  /** For a note only: its text kept as a new highlight on the same passage. */
  onSaveAsNew?: () => void;
  onClose: () => void;
  returnTo?: () => HTMLElement | null;
}) {
  return (
    <ModalDialog title="This was deleted in another tab" onClose={onClose} returnTo={returnTo}>
      <p className="text-base">
        This {what} was deleted in another tab, so your change cannot be saved to it. A deleted {what} is never brought back by an edit.
      </p>
      <Version heading="Your version in this tab, not saved" tone="mine">
        {text}
      </Version>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
        {onSaveAsNew === undefined ? null : (
          <button type="button" className={`${buttonClass.primary} whitespace-normal!`} onClick={onSaveAsNew}>
            Save as new
          </button>
        )}
        <button type="button" className={`${onSaveAsNew === undefined ? buttonClass.primary : buttonClass.secondary} whitespace-normal!`} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </ModalDialog>
  );
}

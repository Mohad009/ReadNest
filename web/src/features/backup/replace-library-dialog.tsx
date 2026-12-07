'use client';
// The restore's confirmation (DES-0005, Behaviour 6; AC-005-4): it says the library will be exactly as it was when the backup was
// made, that what was added or changed since is lost and that deleted books come back, and that this cannot be undone. Cancel has
// focus first; Escape closes it; focus goes back to Replace library…. A refusal (imports in progress, no answer) stays in the dialog
// with the reason; the library is unchanged.
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { whenLabel } from './archive-messages.ts';

export function ReplaceLibraryDialog({
  createdAt,
  busy,
  problem,
  onConfirm,
  onClose,
  returnTo,
}: {
  createdAt: string;
  busy: boolean;
  problem: string | null;
  onConfirm: () => void;
  onClose: () => void;
  returnTo: () => HTMLElement | null;
}) {
  const when = whenLabel(createdAt);
  return (
    <ModalDialog title="Replace library" onClose={onClose} returnTo={returnTo}>
      <p className="text-base">Replace your library with this backup?</p>
      <p className="text-base">
        Your library will be exactly as it was on {when}. Books, notes, bookmarks, positions, collections and settings added or changed since then will be lost, and books you deleted
        since then will come back. This cannot be undone.
      </p>
      {problem === null ? null : (
        <p role="alert" className="text-base text-danger">
          <strong>Needs attention. </strong>
          {problem}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={buttonClass.secondary} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={`${buttonClass.secondary} border-danger text-danger`} aria-disabled={busy ? true : undefined} onClick={() => (busy ? undefined : onConfirm())}>
          {busy ? 'Replacing…' : 'Replace library'}
        </button>
      </div>
    </ModalDialog>
  );
}

'use client';
// A footnote (DES-0003, Behaviour 7 and 10): the note's text in a dialog of the app, with Close. The text comes from the book's
// frame, so it is shown as a text node only (never as markup), in the direction its own letters give (right-to-left notes too), with
// line breaks kept. The dialog keeps Tab inside it, closes on Escape and gives focus back (ModalDialog); the note reference that
// opened it is in the frame, which the app cannot focus, so the reader page asks the frame to (`restore-focus`) when this closes.
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';

export function FootnoteDialog({ text, onClose, returnTo }: { text: string; onClose: () => void; returnTo?: () => HTMLElement | null }) {
  return (
    <ModalDialog title="Note" role="dialog" onClose={onClose} returnTo={returnTo}>
      <p dir="auto" className="text-base break-words whitespace-pre-wrap">
        {text}
      </p>
      <div className="flex justify-end">
        <button type="button" className={buttonClass.primary} onClick={onClose}>
          Close
        </button>
      </div>
    </ModalDialog>
  );
}

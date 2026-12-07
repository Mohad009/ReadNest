'use client';
// Delete book (DES-0004, Behaviour 7; DESIGN.md, Components and behavior): the confirmation names the book and says what goes (its
// bookmarks, highlights, notes and reading position, from this PC) and what does not (backups and copies the reader made). Cancel
// has focus when it opens; Escape closes it; focus goes back to Delete book. A delete that gets no answer is sent again with the same
// operation ID (Retry), which the runtime answers the same way however often it is asked. 404 means the book was deleted already
// (in another tab), which is what the reader asked for.
import { useRef, useState } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { api, toFailure } from '../api/client.ts';
import { deleteFailure } from './delete-book.ts';

export function DeleteBookDialog({
  book,
  onDeleted,
  onClose,
}: {
  book: { id: string; title: string };
  /** The runtime has hidden the book (or it was already gone): the caller leaves the book's view. */
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const [attention, setAttention] = useState(false);
  const [saving, setSaving] = useState(false);
  const operation = useRef<string | null>(null);

  const confirm = async (): Promise<void> => {
    if (saving) return;
    operation.current ??= crypto.randomUUID();
    setSaving(true);
    setProblem(null);
    setAttention(false);
    try {
      await api.deleteBook(book.id, { operation_id: operation.current });
      onDeleted();
    } catch (error) {
      const failure = toFailure(error);
      if (failure.status === 404) {
        onDeleted();
      } else {
        const said = deleteFailure(failure);
        setProblem(said.message);
        setAttention(said.retry);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalDialog title="Delete book" onClose={onClose}>
      <p dir="auto" className="break-words text-base">
        Delete &quot;{book.title}&quot;? Its bookmarks, highlights, notes and reading position will be removed from this PC. Backups and copies you made are not changed.
      </p>
      {problem === null ? null : (
        <p role="alert" className="text-base text-danger">
          {attention ? <strong>Needs attention. </strong> : null}
          {problem}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={buttonClass.secondary} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={`${buttonClass.secondary} border-danger text-danger`} aria-disabled={saving ? true : undefined} onClick={() => void confirm()}>
          {saving ? 'Deleting…' : attention ? 'Retry' : 'Delete book'}
        </button>
      </div>
    </ModalDialog>
  );
}

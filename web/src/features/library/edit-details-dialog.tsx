'use client';
// Edit details (DES-0004, Behaviour 6): the title (1 to 500 characters) and the author (0 to 500). The file's own values are kept; an
// edited value shows everywhere the book is shown. The dialog traps focus, closes on Escape and returns focus to the control that
// opened it (DESIGN.md). A change that gets no answer says Needs attention with Retry and keeps its operation ID; a change another tab
// made first opens the both-versions dialog (versions-dialog.tsx) with what this tab typed kept.
import { useState, type FormEvent } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { BOOK_AUTHOR_MAX, BOOK_TITLE_MAX } from '../../lib/contracts.ts';
import { checkBookText, shownText, type Book, type TextChange } from './book-changes.ts';
import type { TextChangeHandle } from './use-text-change.ts';
import { VersionsDialog } from './versions-dialog.tsx';

/** The change that turns what the book shows into the checked values: only a field that differs is sent. */
export function changeFor(book: Pick<Book, 'title' | 'author'>, values: { title: string; author: string }): TextChange {
  const shown = shownText(book);
  const change: TextChange = {};
  if (values.title !== shown.title) change.title = values.title;
  if (values.author !== shown.author) change.author = values.author;
  return change;
}

export function EditDetailsDialog({ book, change, onClose }: { book: Book; change: TextChangeHandle; onClose: () => void }) {
  const [base] = useState(() => shownText(book));
  const [title, setTitle] = useState(base.title);
  const [author, setAuthor] = useState(base.author);
  const [field, setField] = useState<{ name: 'title' | 'author'; problem: string } | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (change.busy) return;
    const checked = checkBookText({ title, author });
    if ('problem' in checked) {
      setField({ name: checked.field, problem: checked.problem });
      return;
    }
    setField(null);
    const next = changeFor(base, checked);
    if (Object.keys(next).length === 0) {
      onClose();
      return;
    }
    await change.submit(next, base);
  };

  if (change.conflict !== null) {
    return (
      <VersionsDialog
        rows={change.conflict.rows}
        at={change.conflict.at}
        busy={change.busy}
        problem={change.problem?.message ?? null}
        onKeepMine={change.keepMine}
        onKeepOther={change.keepOther}
        onClose={change.leaveConflict}
      />
    );
  }

  const problemFor = (name: 'title' | 'author'): string | null => (field?.name === name ? field.problem : null);
  const input = 'mt-1 min-h-11 w-full rounded-lg border border-control-border bg-surface px-3 text-base text-text';
  return (
    <ModalDialog title="Edit details" role="dialog" onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-4">
        <div>
          <label htmlFor="edit-title" className="block text-base font-medium">
            Title
          </label>
          <input
            id="edit-title"
            type="text"
            dir="auto"
            value={title}
            autoComplete="off"
            aria-invalid={problemFor('title') !== null}
            aria-describedby={problemFor('title') === null ? 'edit-title-hint' : 'edit-title-hint edit-title-problem'}
            onChange={(event) => {
              setTitle(event.target.value);
              setField(null);
              change.clearProblem();
            }}
            className={input}
          />
          <p id="edit-title-hint" className="mt-1 text-sm text-text-muted">
            Up to {BOOK_TITLE_MAX} characters. The file keeps its own title.
          </p>
          {problemFor('title') === null ? null : (
            <p id="edit-title-problem" role="alert" className="mt-1 text-base text-danger">
              {problemFor('title')}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="edit-author" className="block text-base font-medium">
            Author
          </label>
          <input
            id="edit-author"
            type="text"
            dir="auto"
            value={author}
            autoComplete="off"
            aria-invalid={problemFor('author') !== null}
            aria-describedby={problemFor('author') === null ? 'edit-author-hint' : 'edit-author-hint edit-author-problem'}
            onChange={(event) => {
              setAuthor(event.target.value);
              setField(null);
              change.clearProblem();
            }}
            className={input}
          />
          <p id="edit-author-hint" className="mt-1 text-sm text-text-muted">
            Up to {BOOK_AUTHOR_MAX} characters, or empty for no author.
          </p>
          {problemFor('author') === null ? null : (
            <p id="edit-author-problem" role="alert" className="mt-1 text-base text-danger">
              {problemFor('author')}
            </p>
          )}
        </div>
        {change.problem === null ? null : (
          <p role="alert" className="text-base text-danger">
            {change.problem.retry ? <strong>Needs attention. </strong> : null}
            {change.problem.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={buttonClass.secondary} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass.primary} disabled={change.busy}>
            {change.busy ? 'Saving…' : change.problem?.retry === true ? 'Retry' : 'Save'}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

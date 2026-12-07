'use client';
// The three dialogs of the sidebar's collections (DES-0004, Behaviour 5; DESIGN.md, Components and behavior): New collection and
// Rename collection ask for a name (1 to 100 characters after trimming, unique ignoring case) and Delete collection asks before
// anything is removed. Each traps focus, closes on Escape, and returns focus to the control that opened it. A change that gets no
// answer keeps its operation ID and says Needs attention, with Retry; the same request replays safely (DES-0001). A rename another
// tab made first (409 revision_conflict) opens the both-versions dialog (DESIGN.md, Conflicts): Keep this tab's version sends the
// name again on the current revision, Keep the other version takes the name the other tab gave. A delete that meets a rename says so.
import { useRef, useState, type FormEvent } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { COLLECTION_NAME_MAX, type Collection } from '../../lib/contracts.ts';
import { api, toFailure } from '../api/client.ts';
import { checkCollectionName, collectionFailure } from './collection-names.ts';
import { VersionsDialog } from './versions-dialog.tsx';

type Attempt = { operationId: string; revision: number; text: string };
type Conflict = { theirs: Collection; at: Date; mine: string };

export function CollectionNameDialog({
  collection,
  onSaved,
  onClose,
  onGone,
  onKeepOther,
  returnTo,
}: {
  /** The collection to rename; absent for a new one. */
  collection?: Collection;
  /** The change is saved; `saved` is the collection as the runtime has it. */
  onSaved: (saved: Collection) => void;
  onClose: () => void;
  /** The collection was deleted meanwhile (404): the dialog says so, and the library reads the collections again. */
  onGone?: () => void;
  /** The reader kept the name another tab gave: `current` is the collection as it is now (the dialog's own change is dropped). */
  onKeepOther?: (current: Collection) => void;
  /** Where focus goes on closing when the control that opened the dialog is no longer there. */
  returnTo?: () => HTMLElement | null;
}) {
  const renaming = collection !== undefined;
  const [text, setText] = useState(collection?.name ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [attention, setAttention] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const revision = useRef(collection?.revision ?? 0);
  const attempt = useRef<Attempt | null>(null);

  const send = async (name: string): Promise<void> => {
    // The same name on the same revision is the same request, and keeps its operation ID; anything else is a new request.
    if (attempt.current === null || attempt.current.text !== name || attempt.current.revision !== revision.current) {
      attempt.current = { operationId: crypto.randomUUID(), revision: revision.current, text: name };
    }
    const { operationId } = attempt.current;
    setSaving(true);
    setProblem(null);
    setAttention(false);
    try {
      const saved = renaming
        ? await api.renameCollection(collection.id, { operation_id: operationId, expected_revision: revision.current, name: name })
        : await api.createCollection({ operation_id: operationId, name: name });
      onSaved(saved);
    } catch (error) {
      const failure = toFailure(error);
      if (renaming && failure.kind === 'conflict' && failure.current !== null && 'name' in failure.current) {
        const current = failure.current;
        revision.current = current.revision;
        if (current.name === name) onSaved(current);
        else setConflict({ theirs: current, at: new Date(), mine: name });
      } else if (renaming && failure.status === 404) {
        setProblem('This collection was deleted in another tab.');
        onGone?.();
      } else {
        const said = collectionFailure(failure);
        setProblem(said.message);
        setAttention(said.retry);
      }
    } finally {
      setSaving(false);
    }
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const checked = checkCollectionName(text);
    if ('problem' in checked) {
      setProblem(checked.problem);
      setAttention(false);
      return;
    }
    await send(checked.name);
  };

  if (conflict !== null) {
    return (
      <VersionsDialog
        rows={[{ field: 'Name', theirs: conflict.theirs.name, mine: conflict.mine }]}
        at={conflict.at}
        busy={saving}
        problem={problem}
        onKeepMine={() => {
          setConflict(null);
          void send(conflict.mine);
        }}
        onKeepOther={() => (onKeepOther ?? onSaved)(conflict.theirs)}
        onClose={() => setConflict(null)}
      />
    );
  }

  const title = renaming ? 'Rename collection' : 'New collection';
  const inputId = `collection-name-${renaming ? 'rename' : 'new'}`;
  return (
    <ModalDialog title={title} role="dialog" onClose={onClose} {...(returnTo === undefined ? {} : { returnTo })}>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-4">
        <div>
          <label htmlFor={inputId} className="block text-base font-medium">
            Name
          </label>
          <input
            id={inputId}
            type="text"
            dir="auto"
            value={text}
            autoComplete="off"
            aria-describedby={problem === null ? undefined : `${inputId}-problem`}
            aria-invalid={problem !== null && !attention}
            onChange={(event) => {
              setText(event.target.value);
              setProblem(null);
              setAttention(false);
            }}
            className="mt-1 min-h-11 w-full rounded-lg border border-control-border bg-surface px-3 text-base text-text"
          />
          <p className="mt-1 text-sm text-text-muted">Up to {COLLECTION_NAME_MAX} characters. Each name is used once.</p>
        </div>
        {problem === null ? null : (
          <p id={`${inputId}-problem`} role="alert" className="text-base text-danger">
            {attention ? <strong>Needs attention. </strong> : null}
            {problem}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={buttonClass.secondary} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={buttonClass.primary} aria-disabled={saving ? true : undefined}>
            {saving ? 'Saving…' : attention ? 'Retry' : renaming ? 'Save' : 'Create'}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function DeleteCollectionDialog({
  collection,
  onDeleted,
  onClose,
  returnTo,
}: {
  collection: Collection;
  /** The collection is gone (deleted here, or already deleted in another tab). */
  onDeleted: () => void;
  onClose: () => void;
  /** Where focus goes on closing: the button that opened the dialog goes with the collection. */
  returnTo?: () => HTMLElement | null;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const [attention, setAttention] = useState(false);
  const [saving, setSaving] = useState(false);
  const revision = useRef(collection.revision);
  const operation = useRef<{ id: string; revision: number } | null>(null);

  const confirm = async (): Promise<void> => {
    if (saving) return;
    if (operation.current === null || operation.current.revision !== revision.current) operation.current = { id: crypto.randomUUID(), revision: revision.current };
    setSaving(true);
    setProblem(null);
    setAttention(false);
    try {
      await api.deleteCollection(collection.id, { operation_id: operation.current.id, expected_revision: revision.current });
      onDeleted();
    } catch (error) {
      const failure = toFailure(error);
      if (failure.status === 404) {
        onDeleted();
      } else if (failure.kind === 'conflict' && failure.current !== null && 'name' in failure.current) {
        revision.current = failure.current.revision;
        setProblem(`This collection was renamed in another tab; it is called "${failure.current.name}" now. Delete it anyway?`);
      } else {
        const said = collectionFailure(failure);
        setProblem(said.message);
        setAttention(said.retry);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalDialog title="Delete collection" onClose={onClose} {...(returnTo === undefined ? {} : { returnTo })}>
      <p dir="auto" className="break-words text-base">
        Delete the collection &quot;{collection.name}&quot;? Its books stay in your library.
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
          {saving ? 'Deleting…' : attention ? 'Retry' : 'Delete collection'}
        </button>
      </div>
    </ModalDialog>
  );
}

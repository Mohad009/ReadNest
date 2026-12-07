'use client';
// The Bookmarks panel's contents and the notice of the last change (DES-0003, Behaviour 1; DESIGN.md, Reader). The panel itself
// (a side panel from 1024 px, a sheet below) is the reader's SidePanel; this is what goes in it: the book's bookmarks in reading
// order with their labels and when they were made, each with Go to, Rename and Delete and its own save state (Saving…, Saved to
// this PC, Needs attention with Retry), and the empty, loading and failed states. Delete asks for nothing and offers Undo.
import { useEffect, useRef, type FormEvent } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, CheckIcon, RefreshIcon } from '../../components/icons.tsx';
import { BOOKMARK_LABEL_MAX, type ReadingLocator } from '../../lib/contracts.ts';
import { tabId } from './tab.ts';
import { labelOf, locatorOf, type BookmarkItem } from './bookmark-controller.ts';
import { ConflictDialog, DeletedDialog } from './record-dialogs.tsx';
import type { Bookmarks } from './use-bookmarks.ts';

const linkButton = `${buttonClass.secondary} px-3! text-sm! aria-disabled:cursor-not-allowed aria-disabled:opacity-60`;

function madeAt(item: BookmarkItem): string | null {
  const when = item.base === null ? null : new Date(item.base.created_at);
  return when === null || Number.isNaN(when.getTime()) ? null : when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** What an item says about its save, or null when there is nothing to say. */
function stateOf(item: BookmarkItem): { text: string; tone: 'muted' | 'success' | 'danger' } | null {
  switch (item.status) {
    case 'saving':
      return { text: item.op?.type === 'delete' ? 'Deleting…' : 'Saving…', tone: 'muted' };
    case 'saved':
      return item.fresh ? { text: 'Saved to this PC', tone: 'success' } : null;
    default:
      return { text: item.problem ?? 'Needs attention', tone: 'danger' };
  }
}

function Entry({ item, bookmarks, onGoTo }: { item: BookmarkItem; bookmarks: Bookmarks; onGoTo: (locator: ReadingLocator) => void }) {
  const { controller } = bookmarks;
  const editing = item.editing !== null;
  const label = labelOf(item);
  const locator = locatorOf(item);
  const state = stateOf(item);
  const busy = item.status === 'saving';
  const changeable = item.base !== null && item.op === null;
  const made = madeAt(item);
  return (
    <li className="rounded-lg border border-border bg-surface p-3" data-bookmark={item.key}>
      {editing ? (
        <RenameForm
          initial={label}
          onSave={(value) => controller.rename(item.key, value)}
          onCancel={() => controller.cancelEdit(item.key)}
        />
      ) : (
        <p dir="auto" className="text-base break-words">
          {label}
        </p>
      )}
      {made === null ? null : <p className="mt-1 text-sm text-text-muted">Made {made}</p>}
      {state === null ? null : (
        <p className={`mt-1 flex items-center gap-1.5 text-sm ${state.tone === 'danger' ? 'font-semibold text-danger' : state.tone === 'success' ? 'text-success' : 'text-text-muted'}`}>
          {state.tone === 'danger' ? <AlertIcon className="size-4" /> : state.tone === 'success' ? <CheckIcon className="size-4" /> : null}
          <span>{state.text}</span>
        </p>
      )}
      {editing ? null : (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={linkButton} aria-label={`Go to ${label}`} onClick={() => locator !== null && onGoTo(locator)}>
            Go to
          </button>
          {item.status === 'attention' ? (
            <>
              <button type="button" className={linkButton} aria-label={`Retry ${label}`} onClick={() => controller.retry(item.key)}>
                <RefreshIcon className="size-4" />
                Retry
              </button>
              <button type="button" className={linkButton} aria-label={`Discard the change to ${label}`} onClick={() => controller.discard(item.key)}>
                Discard
              </button>
            </>
          ) : item.status === 'conflict' || item.status === 'deleted' ? (
            <button type="button" className={linkButton} aria-label={`Choose what to do with ${label}`} data-action="resolve" onClick={() => controller.resolve(item.key)}>
              Choose
            </button>
          ) : (
            <span data-write className="contents">
              <button
                type="button"
                className={linkButton}
                aria-label={`Rename ${label}`}
                aria-disabled={!changeable || busy ? true : undefined}
                data-action="rename"
                onClick={() => {
                  if (changeable && !busy) controller.startEdit(item.key);
                }}
              >
                Rename
              </button>
              <button
                type="button"
                className={linkButton}
                aria-label={`Delete ${label}`}
                aria-disabled={!changeable || busy ? true : undefined}
                onClick={() => {
                  if (changeable && !busy) controller.remove(item.key);
                }}
              >
                Delete
              </button>
            </span>
          )}
        </div>
      )}
    </li>
  );
}

/** The field Rename opens: the current label, selected; Enter or Save keeps the new one, Escape or Cancel the old one. */
function RenameForm({ initial, onSave, onCancel }: { initial: string; onSave: (value: string) => void; onCancel: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    onSave(field.current?.value ?? initial);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <input
        ref={field}
        type="text"
        aria-label="Bookmark name"
        defaultValue={initial}
        maxLength={BOOKMARK_LABEL_MAX}
        autoComplete="off"
        dir="auto"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            // Escape ends the rename, not the panel.
            event.stopPropagation();
            onCancel();
          }
        }}
        className="h-11 w-full rounded-lg border border-control-border bg-background px-3 text-base text-text"
      />
      <div className="flex gap-2">
        <button type="submit" className={linkButton}>
          Save
        </button>
        <button type="button" className={linkButton} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function BookmarksPanelBody({ bookmarks, onGoTo }: { bookmarks: Bookmarks; onGoTo: (locator: ReadingLocator) => void }) {
  const { state, reload } = bookmarks;
  const editing = state.items.find((item) => item.editing !== null)?.key ?? null;
  const renamed = useRef<string | null>(null);
  const list = useRef<HTMLUListElement>(null);

  // Opening the panel shows the list as the server has it now, whatever another tab saved while it was closed.
  const { controller } = bookmarks;
  useEffect(() => {
    if (controller.getState().phase === 'ready') reload();
  }, [controller, reload]);

  // When a rename ends, focus goes back to that entry's Rename button (it is gone while the field was open).
  useEffect(() => {
    if (editing !== null) {
      renamed.current = editing;
      return;
    }
    const key = renamed.current;
    renamed.current = null;
    if (key === null) return;
    for (const entry of list.current?.querySelectorAll<HTMLElement>('[data-bookmark]') ?? []) {
      if (entry.dataset.bookmark === key) entry.querySelector<HTMLElement>('[data-action="rename"]')?.focus();
    }
  }, [editing]);

  if (state.phase === 'loading') {
    return (
      <p role="status" className="text-base text-text-muted">
        Loading bookmarks…
      </p>
    );
  }
  if (state.phase === 'failed') {
    return (
      <div role="alert" className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-base font-semibold text-danger">
          <AlertIcon />
          <span>Bookmarks could not be loaded</span>
        </p>
        <p className="text-base">{state.failure}</p>
        <div>
          <button type="button" className={buttonClass.secondary} onClick={reload}>
            <RefreshIcon />
            Retry
          </button>
        </div>
      </div>
    );
  }
  const stale =
    state.refreshFailure === null ? null : (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-base">
        <p className="flex items-center gap-2 font-semibold text-danger">
          <AlertIcon />
          <span>Bookmarks could not be refreshed</span>
        </p>
        <p>{state.refreshFailure}</p>
        <button type="button" className={buttonClass.secondary} onClick={reload}>
          <RefreshIcon />
          Retry
        </button>
      </div>
    );
  if (state.items.length === 0)
    return (
      <div className="flex flex-col gap-3">
        {stale}
        <p className="text-base text-text-muted">No bookmarks yet.</p>
      </div>
    );
  return (
    <div className="flex flex-col gap-3">
      {stale}
      <ul ref={list} className="flex flex-col gap-3">
        {state.items.map((item) => (
          <Entry key={item.key} item={item} bookmarks={bookmarks} onGoTo={onGoTo} />
        ))}
      </ul>
    </div>
  );
}

/**
 * The conflict or deleted dialog of the first bookmark that needs a choice (DES-0003, Behaviour 9). Escape closes it with the change
 * still unsaved; the panel's Choose opens it again. A reload of the tab shows it again, since the change is kept in sessionStorage.
 */
export function BookmarkDialogs({ bookmarks }: { bookmarks: Bookmarks }) {
  const { state, controller } = bookmarks;
  const item = state.items.find((entry) => (entry.status === 'conflict' || entry.status === 'deleted') && !entry.deferred);
  if (item === undefined) return null;
  const back = (): HTMLElement | null => document.querySelector<HTMLElement>(`[data-bookmark="${CSS.escape(item.key)}"] [data-action="resolve"], [data-bookmark="${CSS.escape(item.key)}"] [data-action="rename"]`);
  const op = item.op;
  const mine = op?.type === 'rename' ? op.label : op?.type === 'delete' ? 'Delete this bookmark.' : labelOf(item);
  if (item.status === 'conflict' && item.current !== null) {
    return (
      <ConflictDialog
        key={item.key}
        what="bookmark"
        other={{ text: item.current.label, at: item.current.updated_at, inThisTab: item.current.updated_in === tabId() }}
        mine={mine}
        onKeepMine={() => controller.keepMine(item.key)}
        onKeepTheirs={() => controller.keepTheirs(item.key)}
        onClose={() => controller.defer(item.key)}
        returnTo={back}
      />
    );
  }
  return <DeletedDialog key={item.key} what="bookmark" text={mine} onDismiss={() => controller.dismiss(item.key)} onClose={() => controller.defer(item.key)} returnTo={back} />;
}

/**
 * The note on the last change, above the reader's footer: "Bookmark saved to this PC.", "Bookmark deleted." with Undo for 8
 * seconds, or what failed with Retry. It is a status message; when a delete leaves focus nowhere, Undo takes it.
 */
export function BookmarkNoticeBar({ bookmarks }: { bookmarks: Bookmarks }) {
  const { state, controller } = bookmarks;
  const notice = state.notice;
  const undo = useRef<HTMLButtonElement>(null);
  const noticeId = notice?.id ?? null;
  const isDelete = notice?.kind === 'deleted';
  useEffect(() => {
    if (!isDelete) return;
    const active = document.activeElement;
    if (active === null || active === document.body) undo.current?.focus();
  }, [noticeId, isDelete]);
  const failed = notice?.kind === 'failed' ? state.items.find((item) => item.key === notice.key) : undefined;
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-12 z-40 flex justify-center px-4">
      {notice === null ? null : (
      <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-3 rounded-xl border border-control-border bg-surface px-4 py-2 text-base shadow-md">
        {notice.kind === 'added' ? (
          <span>Bookmark saved to this PC.</span>
        ) : notice.kind === 'deleted' ? (
          <>
            <span>Bookmark deleted.</span>
            <button ref={undo} type="button" className={`${buttonClass.secondary} px-3!`} onClick={() => controller.undo(notice.id)}>
              Undo
            </button>
          </>
        ) : (
          <>
            <span>{failed?.status === 'saving' ? 'Saving…' : (failed?.problem ?? 'A bookmark change needs attention.')}</span>
            {failed?.status === 'attention' ? (
              <button type="button" className={`${buttonClass.secondary} px-3!`} onClick={() => controller.retry(failed.key)}>
                Retry
              </button>
            ) : null}
          </>
        )}
      </div>
      )}
    </div>
  );
}

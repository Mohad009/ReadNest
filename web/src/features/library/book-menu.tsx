'use client';
// The menu of a book's card or row (DES-0004, Behaviour 4 to 6): Details, Download original and Export notes (DES-0005, Behaviour 1
// and 2; T-0051), the status, the favourite mark and the collections it is in. Export notes asks Markdown or JSON in the same dialog
// as Details, which gives focus back to the menu's button when it closes; the library shows a download's progress and failure.
// A button named "More actions for <title>" opens it; it is a menu in the ARIA sense (arrow keys move, Home and End go to the ends,
// Escape closes it and gives focus back to the button, Tab leaves it). A choice is sent at once and the menu closes; the library
// shows Saving…, Saved to this PC or Needs attention for it.
import Link from 'next/link';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MoreIcon } from '../../components/icons.tsx';
import { READING_STATUSES, type Collection, type ReadingStatus } from '../../lib/contracts.ts';
import { ExportNotesDialog } from './book-downloads.tsx';
import type { Want } from './downloads.ts';
import type { LibraryBook } from './format.ts';
import { statusLabel } from './format.ts';

export type BookActions = {
  setStatus(book: LibraryBook, status: ReadingStatus): void;
  setFavorite(book: LibraryBook, favorite: boolean): void;
  setMember(book: LibraryBook, collectionId: string, member: boolean): void;
  download(book: LibraryBook, want: Want): void;
};

export const detailsAddress = (bookId: string): string => `/books/${bookId}/details`;

const itemClass = 'flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-start text-base text-text hover:bg-surface-muted focus-visible:bg-surface-muted';
const marker = (on: boolean): ReactNode => (
  <span aria-hidden="true" className="inline-block w-4 shrink-0 text-center text-accent">
    {on ? '✓' : ''}
  </span>
);

type Chosen = { book: LibraryBook; status: ReadingStatus | null; favorite: boolean | null; members: Record<string, boolean> };

export function BookMenu({ book, collections, actions, className }: { book: LibraryBook; collections: Collection[] | null; actions: BookActions; className: string }) {
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  // What the reader chose since the list last gave this book (the entry is replaced when it is read again), so that choosing twice before
  // then acts on the first choice, not on the list as it was.
  const [chosen, setChosen] = useState<Chosen>({ book, status: null, favorite: null, members: {} });
  const mine = chosen.book === book ? chosen : { book, status: null, favorite: null, members: {} };
  const status = mine.status ?? book.reading_status;
  const favorite = mine.favorite ?? book.favorite;
  const isMember = (collectionId: string): boolean => mine.members[collectionId] ?? book.collection_ids.includes(collectionId);
  const remember = (change: Partial<Omit<Chosen, 'book'>>): void => setChosen({ ...mine, ...change, members: { ...mine.members, ...change.members } });

  // Items that are not drawn (the write actions in the read-only demo) cannot take focus, so arrow keys skip them.
  const items = (): HTMLElement[] => [...(panel.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])].filter((item) => item.getClientRects().length > 0);

  // The first item takes focus when the menu opens.
  useEffect(() => {
    if (open) items()[0]?.focus();
  }, [open]);

  // A press outside the menu closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent): void => {
      if (root.current !== null && event.target instanceof Node && !root.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const close = (focusButton: boolean): void => {
    setOpen(false);
    if (focusButton) window.requestAnimationFrame(() => button.current?.focus());
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = (index: number): void => {
      event.preventDefault();
      all[(index + all.length) % all.length]?.focus();
    };
    if (event.key === 'ArrowDown') to(at + 1);
    else if (event.key === 'ArrowUp') to(at <= 0 ? all.length - 1 : at - 1);
    else if (event.key === 'Home') to(0);
    else if (event.key === 'End') to(all.length - 1);
  };

  const choose = (run: () => void): void => {
    run();
    close(true);
  };

  return (
    // The menu's root is positioned, so its z-index is a stacking context: the open panel's own z-40 only counts inside it. Every
    // card's root is z-10, and the cards after this one come later in the page, so their buttons were drawn over the open panel (a
    // Continue Reading card's menu reaching the shelf; the sheet at 390 px): open, the root is z-20, above every card and still
    // under the drawer (z-30/z-40) and dialogs (z-50) (T-0063).
    <div ref={root} className={`${className} ${open ? 'z-20' : 'z-10'}`} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`More actions for ${book.title}`}
        onClick={() => setOpen(!open)}
        className="flex size-11 items-center justify-center rounded-full border border-control-border bg-surface text-text hover:bg-surface-muted"
      >
        <MoreIcon />
      </button>
      {open ? (
        <div
          ref={panel}
          id={id}
          role="menu"
          aria-label={`Actions for ${book.title}`}
          className="z-40 flex max-h-[70vh] flex-col overflow-y-auto rounded-xl border border-border bg-background p-2 text-text shadow-md max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3 sm:absolute sm:end-0 sm:top-12 sm:w-64"
        >
          <Link role="menuitem" tabIndex={-1} href={detailsAddress(book.id)} className={itemClass}>
            {marker(false)}
            Details
          </Link>
          <div role="group" aria-label="Download and export" className="mt-1 border-t border-border pt-1">
            <button type="button" role="menuitem" tabIndex={-1} className={itemClass} onClick={() => choose(() => actions.download(book, { kind: 'original' }))}>
              {marker(false)}
              Download original
            </button>
            <button
              type="button"
              data-write
              role="menuitem"
              tabIndex={-1}
              className={itemClass}
              onClick={() => {
                // The dialog takes focus; when it closes focus goes back to the menu's button (`returnTo`).
                setOpen(false);
                setExporting(true);
              }}
            >
              {marker(false)}
              Export notes…
            </button>
          </div>
          <div data-write role="group" aria-label="Status" className="mt-1 border-t border-border pt-1">
            {READING_STATUSES.map((value) => (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={status === value}
                tabIndex={-1}
                className={itemClass}
                onClick={() =>
                  choose(() => {
                    if (status !== value) {
                      remember({ status: value });
                      actions.setStatus(book, value);
                    }
                  })
                }
              >
                {marker(status === value)}
                {statusLabel(value)}
              </button>
            ))}
          </div>
          <div data-write role="group" aria-label="Favorite" className="mt-1 border-t border-border pt-1">
            <button type="button" role="menuitemcheckbox" aria-checked={favorite} tabIndex={-1} className={itemClass} onClick={() => choose(() => {
              remember({ favorite: !favorite });
              actions.setFavorite(book, !favorite);
            })}>
              {marker(favorite)}
              Favorite
            </button>
          </div>
          <div data-write role="group" aria-label="Collections" className="mt-1 border-t border-border pt-1">
            {collections === null || collections.length === 0 ? (
              <p className="px-3 py-2 text-sm text-text-muted">No collections yet.</p>
            ) : (
              collections.map((collection) => {
                const member = isMember(collection.id);
                return (
                  <button
                    key={collection.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={member}
                    tabIndex={-1}
                    className={itemClass}
                    onClick={() =>
                      choose(() => {
                        remember({ members: { [collection.id]: !member } });
                        actions.setMember(book, collection.id, !member);
                      })
                    }
                  >
                    {marker(member)}
                    <span dir="auto" className="min-w-0 break-words">
                      {collection.name}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
      {exporting
        ? createPortal(
            <ExportNotesDialog
              returnTo={() => button.current}
              onClose={() => setExporting(false)}
              onChoose={(format) => {
                setExporting(false);
                actions.download(book, { kind: 'notes', format });
              }}
            />,
            document.body,
          )
        : null}
    </div>
  );
}

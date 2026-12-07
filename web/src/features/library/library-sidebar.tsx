'use client';
// The library's navigation (DES-0004, Behaviour 1; DESIGN.md, Responsive layout): the sidebar at 1024 px and wider, a drawer below
// it, opened by the Menu button, closed by Escape, by choosing a view or by the backdrop, with focus kept inside while it is open
// and given back to Menu when it closes. It lists Continue Reading, All Books, Favorites, To Read, Reading, Finished and then the
// collections, each a link to a view; the selected one has aria-current="page". New collection is a button here. The storage line at
// its end says when a deleted book is still being removed from this PC, or could not be (Behaviour 9); beside it, Backup and restore
// leads to its own page (DES-0005, Behaviour 3).
import Link from 'next/link';
import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ArchiveIcon, BookmarkIcon, BookOpenIcon, CheckIcon, ClockIcon, CloseIcon, FolderIcon, LibraryIcon, PlusIcon, RefreshIcon, StarIcon } from '../../components/icons.tsx';
import { StorageLine } from './storage-line.tsx';
import type { CollectionsHandle } from './use-collections.ts';
import type { DeletionsHandle } from './use-deletions.ts';
import { viewAddress, type LibraryScreen, type ScreenView } from './library-address.ts';
import { isPlainClick, scopeOf } from './view-leaving.ts';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Item = { view: Exclude<ScreenView, 'collection'>; label: string; icon: ReactNode };

const VIEWS: readonly Item[] = [
  { view: 'continue', label: 'Continue Reading', icon: <ClockIcon /> },
  { view: 'all', label: 'All Books', icon: <LibraryIcon /> },
  { view: 'favorites', label: 'Favorites', icon: <StarIcon /> },
  { view: 'to_read', label: 'To Read', icon: <BookmarkIcon /> },
  { view: 'reading', label: 'Reading', icon: <BookOpenIcon /> },
  { view: 'finished', label: 'Finished', icon: <CheckIcon /> },
];

const linkClass = (selected: boolean): string =>
  `flex min-h-11 items-center gap-3 rounded-lg px-3 text-base ${selected ? 'bg-surface-muted font-semibold text-accent' : 'text-text-muted hover:bg-surface-muted hover:text-text'}`;

export function LibrarySidebar({
  brand,
  screen,
  collections,
  deletions,
  open,
  onClose,
  onNavigate,
  onNewCollection,
}: {
  brand: ReactNode;
  screen: LibraryScreen;
  collections: CollectionsHandle;
  /** The deleted books still being removed from this PC, for the storage line. */
  deletions: DeletionsHandle;
  /** The drawer is open (below 1024 px; the sidebar is always there above it). */
  open: boolean;
  /** Escape, the backdrop or Close menu: the drawer closes (`byKeyboard`: and Menu gets focus back). */
  onClose: (byKeyboard: boolean) => void;
  /** A view was chosen: the drawer closes, and the shelf stops showing the view it leaves (`to`: the scope chosen, null for a click that opens a tab or window). */
  onNavigate: (byKeyboard: boolean, to: string | null) => void;
  onNewCollection: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const first = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) first.current?.focus();
  }, [open]);

  // A press outside the open drawer closes it and goes on to what was pressed (it is not swallowed by a backdrop): a reader who taps a
  // book with the drawer open reaches the book's own controls in one touch. Presses on Menu (which toggles it) and in a dialog opened from
  // the drawer (New collection) leave it as it is.
  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Element) || panel.current?.contains(target)) return;
      if (target.closest('[aria-controls="library-navigation"], [role="dialog"], [role="alertdialog"]') !== null) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', press, true);
    return () => document.removeEventListener('pointerdown', press, true);
  }, [open, onClose]);

  const choose = (event: MouseEvent<HTMLAnchorElement>, view: ScreenView, collectionId: string | null = null): void =>
    onNavigate(event.detail === 0, isPlainClick(event) ? scopeOf(view, collectionId) : null);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.getClientRects().length > 0);
    if (stops.length === 0) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === stops[0] || !panel.current?.contains(active))) {
      event.preventDefault();
      stops[stops.length - 1].focus();
    } else if (!event.shiftKey && (active === stops[stops.length - 1] || !panel.current?.contains(active))) {
      event.preventDefault();
      stops[0].focus();
    }
  };

  return (
    <>
      {open ? <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-30 bg-text/40 lg:hidden" /> : null}
      <aside
        id="library-navigation"
        ref={panel}
        onKeyDown={onKeyDown}
        className={`${open ? 'fixed inset-y-0 start-0 z-40 block w-72 max-w-[85vw] overflow-y-auto border-e border-border bg-surface shadow-md' : 'hidden'} lg:static lg:z-auto lg:block lg:w-auto lg:max-w-none lg:overflow-visible lg:shadow-none lg:border-e lg:border-border lg:bg-surface`}
      >
        <div className="px-4 py-6 lg:sticky lg:top-0 lg:max-h-screen lg:overflow-y-auto">
          <div className="flex items-center justify-between gap-2 px-2">
            {brand}
            <button ref={first} type="button" className={`${buttonClass.quiet} px-2 lg:hidden`} onClick={(event) => onClose(event.detail === 0)}>
              <CloseIcon />
              Close menu
            </button>
          </div>
          <nav aria-label="Library" className="mt-8">
            <ul className="space-y-1">
              {VIEWS.map((item) => {
                const selected = screen.view === item.view;
                return (
                  <li key={item.view}>
                    <Link href={viewAddress(item.view)} aria-current={selected ? 'page' : undefined} className={linkClass(selected)} onClick={(event) => choose(event, item.view)}>
                      {item.icon}
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>

            <h2 className="mt-6 px-2 text-base font-semibold text-text-muted">Collections</h2>
            {collections.list === null ? (
              collections.failed ? (
                <div className="mt-2 px-2">
                  <p className="text-sm text-text-muted">Collections could not be loaded.</p>
                  <button type="button" className={`${buttonClass.secondary} mt-2`} onClick={collections.reload}>
                    <RefreshIcon />
                    Retry
                  </button>
                </div>
              ) : (
                <p className="mt-2 px-2 text-sm text-text-muted">Loading collections…</p>
              )
            ) : collections.list.length === 0 ? (
              <p className="mt-2 px-2 text-sm text-text-muted">No collections yet.</p>
            ) : (
              <ul className="mt-2 space-y-1">
                {collections.list.map((collection) => {
                  const selected = screen.view === 'collection' && screen.collectionId === collection.id;
                  return (
                    <li key={collection.id}>
                      <Link
                        href={viewAddress('collection', collection.id)}
                        aria-current={selected ? 'page' : undefined}
                        aria-label={`${collection.name} ${collection.book_count}`}
                        className={linkClass(selected)}
                        onClick={(event) => choose(event, 'collection', collection.id)}
                      >
                        <FolderIcon />
                        <span dir="auto" className="min-w-0 flex-1 break-words">
                          {collection.name}
                        </span>
                        <span className="text-sm">{collection.book_count}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
            <div data-write className="mt-3 px-1">
              <button type="button" className={`${buttonClass.secondary} w-full`} onClick={onNewCollection}>
                <PlusIcon />
                New collection
              </button>
            </div>
          </nav>
          <div data-write className="mt-6 border-t border-border px-1 pt-3">
            <Link href="/backup" className={linkClass(false)}>
              <ArchiveIcon />
              Backup and restore
            </Link>
          </div>
          <StorageLine deletions={deletions} />
        </div>
      </aside>
    </>
  );
}

'use client';
// A modal dialog (DESIGN.md, Components and behavior): it takes focus when it opens, keeps Tab inside it, closes on Escape and gives
// focus back to the control that had it before (or to `returnTo`, when that control is gone). The conflict and deleted dialogs of
// DES-0003 Behaviour 9 are built on it, for bookmarks and, in T-0018, for notes.
import { useEffect, useId, useRef, type ReactNode } from 'react';

/** The dialogs open now, the newest last: only the newest answers keys that reach no dialog. */
const opened: HTMLElement[] = [];

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ModalDialog({
  title,
  onClose,
  returnTo,
  children,
  role = 'alertdialog',
}: {
  title: string;
  /** Escape was pressed: the dialog goes without a choice. */
  onClose: () => void;
  /** Where focus goes on closing when the control that had it before the dialog is no longer on the page. */
  returnTo?: () => HTMLElement | null;
  children: ReactNode;
  role?: 'dialog' | 'alertdialog';
}) {
  const ref = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const before = useRef<HTMLElement | null>(null);
  const fallback = useRef(returnTo);
  const close = useRef(onClose);
  useEffect(() => {
    fallback.current = returnTo;
    close.current = onClose;
  });

  // Focus can fall out to the page body while the dialog is open (a control in it is removed, or the browser takes focus from it): Tab
  // then goes back into the dialog and Escape still closes it, so a keyboard user is never stuck (AC-004-6).
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    opened.push(dialog);
    const onStrayKey = (event: KeyboardEvent): void => {
      const active = document.activeElement;
      if ((active !== null && active !== document.body) || opened[opened.length - 1] !== dialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close.current();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        const stops = dialog.querySelectorAll<HTMLElement>(FOCUSABLE);
        (stops[event.shiftKey ? stops.length - 1 : 0] ?? dialog).focus();
      }
    };
    document.addEventListener('keydown', onStrayKey);
    return () => {
      document.removeEventListener('keydown', onStrayKey);
      opened.splice(opened.indexOf(dialog), 1);
    };
  }, []);

  useEffect(() => {
    before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = ref.current?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? ref.current)?.focus();
    return () => {
      const back = before.current;
      const target = back !== null && back.isConnected && back !== document.body ? back : (fallback.current?.() ?? null);
      target?.focus();
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.getClientRects().length > 0);
    if (stops.length === 0) {
      event.preventDefault();
      return;
    }
    const first = stops[0];
    const last = stops[stops.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !ref.current?.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !ref.current?.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-text/40 p-4 sm:items-center" onKeyDown={onKeyDown}>
      <div
        ref={ref}
        role={role}
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        className="flex max-h-full w-full max-w-lg flex-col gap-4 overflow-y-auto rounded-xl border border-border bg-background p-5 text-text shadow-md outline-none"
      >
        <h2 id={headingId} className="text-xl font-semibold">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

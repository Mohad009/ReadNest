'use client';
// Download original and Export notes in Book details (DES-0005, Behaviour 1 and 2; UI states; AC-005-7). Download original saves the
// file exactly as it was imported; Export notes asks Markdown or JSON in a dialog (focus kept inside, Escape closes it, focus goes back
// to Export notes) and saves the book's highlights and notes. The downloads themselves are `useBookDownload`'s, shared with the card
// and row menu (T-0051): a refusal shows here as Needs attention with Retry, and "Preparing download…" only when the answer is slow.
// Under the buttons: a note export is not a backup.
import Link from 'next/link';
import { useState } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { DownloadIcon } from '../../components/icons.tsx';
import { ModalDialog } from '../../components/modal-dialog.tsx';
import { useBookDownload, type DownloadTarget } from './use-book-download.ts';

/** The Export notes choice of format, a dialog. `returnTo` is where focus goes on closing when the control that opened it is gone. */
export function ExportNotesDialog({ onChoose, onClose, returnTo }: { onChoose(format: 'markdown' | 'json'): void; onClose(): void; returnTo?: () => HTMLElement | null }) {
  return (
    <ModalDialog title="Export notes" role="dialog" onClose={onClose} returnTo={returnTo}>
      <p className="text-base">Choose a format for this book&apos;s highlights and notes.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="button" className={buttonClass.primary} onClick={() => onChoose('markdown')}>
          Markdown (.md)
        </button>
        <button type="button" className={buttonClass.secondary} onClick={() => onChoose('json')}>
          JSON (.json)
        </button>
      </div>
      <div className="flex justify-end">
        <button type="button" className={buttonClass.secondary} onClick={onClose}>
          Cancel
        </button>
      </div>
    </ModalDialog>
  );
}

export function BookDownloads({ book }: { book: DownloadTarget }) {
  const [choosing, setChoosing] = useState(false);
  const { busy, slow, problem, run, retry } = useBookDownload();

  const exportAs = (format: 'markdown' | 'json'): void => {
    setChoosing(false);
    run(book, { kind: 'notes', format });
  };

  return (
    <section aria-labelledby="downloads-heading" className="mt-6">
      <h2 id="downloads-heading" className="font-serif text-xl font-semibold">
        Download and export
      </h2>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={buttonClass.secondary} aria-disabled={busy ? true : undefined} onClick={() => run(book, { kind: 'original' })}>
          <DownloadIcon />
          Download original
        </button>
        <button type="button" data-write className={buttonClass.secondary} aria-disabled={busy ? true : undefined} onClick={() => (busy ? undefined : setChoosing(true))}>
          Export notes…
        </button>
      </div>
      <p data-write className="mt-2 text-base text-text-muted">
        Export notes saves this book&apos;s highlights and notes as Markdown or JSON. It is not a backup. To keep everything,{' '}
        <Link href="/backup" className="font-semibold text-accent underline">
          make a backup
        </Link>
        .
      </p>
      <p role="status" className="mt-2 min-h-6 text-base text-text-muted">
        {slow ? 'Preparing download…' : null}
      </p>
      {problem === null ? null : (
        <p role="alert" className="text-base text-danger">
          <strong>Needs attention. </strong>
          {problem.message}{' '}
          <button type="button" className="font-semibold text-accent underline" onClick={retry}>
            Retry
          </button>
        </p>
      )}
      {choosing ? <ExportNotesDialog onChoose={exportAs} onClose={() => setChoosing(false)} /> : null}
    </section>
  );
}

'use client';
// Book details (DES-0004, Behaviour 4 to 6; DESIGN.md, Required journeys: Book details): a view of one book that replaces the library,
// reached from its card, its row and the reader, with Back. It shows the cover, title, author, format, size, language, when the book
// was added and last opened, its progress, its status, the favourite mark, its collections and what the reader offers for its format.
// Edit details changes the title and author, Use original details puts back the file's values (the file is never changed, UPL-06);
// the status, the favourite mark and the collections are set here and sent at once. Every change shows Saving…, Saved to this PC or
// Needs attention with Retry. Delete book, at the end in a destructive area of its own, asks first (DES-0004, Behaviour 7) and returns
// to the library with a status message. Download original and Export notes (DES-0005, Behaviour 1 and 2) are in book-downloads.tsx.
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { ArrowLeftIcon, RefreshIcon } from '../../components/icons.tsx';
import { Notice } from '../../components/notice.tsx';
import { markBookGone } from '../api/gone-books.ts';
import { READING_STATUSES, type ReadingStatus } from '../../lib/contracts.ts';
import { BookCover, ProgressBar, formatName } from './book-card.tsx';
import { announceBookDeleted, changeFailureMessage, shownText } from './book-changes.ts';
import { BookDownloads } from './book-downloads.tsx';
import { DeleteBookDialog } from './delete-book-dialog.tsx';
import { rememberDeleted } from './delete-book.ts';
import { EditDetailsDialog } from './edit-details-dialog.tsx';
import { bookPercent, capabilityRows, dateLabel, formatBytes, progressLabel, statusLabel } from './format.ts';
import { useBookDetails } from './use-book-details.ts';
import { useTextChange } from './use-text-change.ts';
import { VersionsDialog } from './versions-dialog.tsx';

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-3 border-b border-border py-2 last:border-b-0">
      <dt className="w-32 shrink-0 text-base text-text-muted">{name}</dt>
      <dd dir="auto" className="min-w-0 flex-1 break-words text-base">
        {children}
      </dd>
    </div>
  );
}

export function BookDetailsPage({ bookId }: { bookId: string }) {
  const router = useRouter();
  const details = useBookDetails(bookId);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const { book, load } = details;

  const done = useCallback((): void => {
    setEditing(false);
  }, []);
  const change = useTextChange({
    bookId,
    revision: details.revision,
    adopt: details.adopt,
    onSaved: done,
    settle: details.settle,
    announce: details.announce,
  });

  // Cancel leaves no stale problem on the page: a failed edit the reader walked away from is not theirs to retry from there.
  const cancel = useCallback((): void => {
    setEditing(false);
    change.clearProblem();
  }, [change]);

  useEffect(() => {
    if (book !== null) document.title = `${book.title} — Details — Readnest`;
  }, [book]);

  // Back goes where the reader came from (the library with its view, or the reader); with nothing to go back to, to the library.
  const back = (): void => {
    if (window.history.length > 1) router.back();
    else router.push('/');
  };

  const backButton = (
    <button type="button" className={buttonClass.secondary} onClick={back}>
      <ArrowLeftIcon />
      Back
    </button>
  );

  const header = (
    <header className="flex items-center gap-3 border-b border-border bg-surface px-4 py-3 sm:px-8">
      {backButton}
      <p className="font-serif text-xl font-semibold">Book details</p>
    </header>
  );

  if (load.kind !== 'ready' || book === null) {
    return (
      <div className="min-h-screen bg-background text-text">
        {header}
        <main className="mx-auto max-w-4xl px-4 pb-16 pt-8 sm:px-8">
          {load.kind === 'loading' ? (
            <p role="status" className="text-base text-text-muted">
              Opening this book&apos;s details…
            </p>
          ) : load.kind === 'failed' ? (
            <Notice
              title={load.gone ? 'This book is not in your library' : "The book's details could not be loaded"}
              actions={
                load.gone ? (
                  <Link href="/" className={buttonClass.secondary}>
                    Go to the library
                  </Link>
                ) : (
                  <button type="button" className={buttonClass.secondary} onClick={details.reload}>
                    <RefreshIcon />
                    Retry
                  </button>
                )
              }
            >
              {load.message}
            </Notice>
          ) : null}
        </main>
      </div>
    );
  }

  // The runtime has hidden the book: this tab asks about it no more, the other tabs are told, and the library says so.
  const deleted = (): void => {
    markBookGone(bookId);
    announceBookDeleted(bookId);
    rememberDeleted(book.title);
    router.replace('/');
  };

  const percent = bookPercent(book);
  const edited = book.edited_title !== null || book.edited_author !== null;
  const useOriginal = (): void => {
    void change.submit({ title: null, author: null }, shownText(book)).then(() => heading.current?.focus());
  };

  return (
    <div className="min-h-screen bg-background text-text">
      {header}
      <main className="mx-auto max-w-4xl px-4 pb-16 pt-8 sm:px-8">
        <div className="flex flex-col gap-6 sm:flex-row">
          <BookCover book={book} sizes="12rem" className="w-40 shrink-0 self-start rounded-xl p-3 shadow-sm ring-1 ring-border sm:w-48" titleClassName="line-clamp-6 text-lg leading-snug" />
          <div className="min-w-0 flex-1">
            <h1 ref={heading} tabIndex={-1} dir="auto" className="break-words font-serif text-[1.75rem] font-semibold leading-tight outline-none">
              {book.title}
            </h1>
            <p dir="auto" className="mt-1 break-words text-base text-text-muted">
              {book.author ?? 'No author'}
            </p>
            <p className="mt-1 text-base text-text-muted">
              {formatName(book.format)} · {progressLabel(book)}
            </p>
            {percent === null ? null : (
              <div className="mt-2 max-w-xs">
                <ProgressBar percent={percent} />
              </div>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <Link href={`/books/${book.id}`} className={buttonClass.primary}>
                {book.progress === null ? 'Read this book' : 'Continue reading'}
              </Link>
              <button type="button" data-write className={buttonClass.secondary} onClick={() => setEditing(true)}>
                Edit details
              </button>
              {edited ? (
                <button type="button" data-write className={buttonClass.secondary} disabled={change.busy} onClick={useOriginal}>
                  Use original details
                </button>
              ) : null}
            </div>
            {change.problem !== null && !editing ? (
              <p role="alert" className="mt-3 text-base text-danger">
                {change.problem.retry ? <strong>Needs attention. </strong> : null}
                {change.problem.message}{' '}
                {change.problem.retry ? (
                  <button type="button" className="font-semibold text-accent underline" onClick={change.retry}>
                    Retry
                  </button>
                ) : null}
              </p>
            ) : null}
          </div>
        </div>

        <p role="status" className="mt-6 min-h-6 text-base text-text-muted">
          {details.save.state === 'saving' || change.busy ? 'Saving…' : null}
          {details.save.state === 'saved' && !change.busy ? 'Saved to this PC' : null}
          {details.save.state === 'attention' && details.save.failure !== null ? (
            <>
              <span className="font-semibold text-danger">Needs attention.</span> {changeFailureMessage(details.save.failure)}{' '}
              {details.save.retryable ? (
                <button type="button" className="font-semibold text-accent underline" onClick={details.retrySave}>
                  Retry
                </button>
              ) : null}
            </>
          ) : null}
        </p>

        <section data-write aria-labelledby="organise-heading" className="mt-4 rounded-xl border border-border bg-surface p-4">
          <h2 id="organise-heading" className="font-serif text-xl font-semibold">
            Organise
          </h2>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-3">
            <div>
              <label htmlFor="book-status" className="block text-base font-medium">
                Status
              </label>
              <select
                id="book-status"
                value={book.reading_status}
                onChange={(event) => details.setStatus(event.target.value as ReadingStatus)}
                className="mt-1 min-h-11 rounded-lg border border-control-border bg-surface px-3 text-base text-text"
              >
                {READING_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-base font-medium">
              <input type="checkbox" checked={book.favorite} onChange={(event) => details.setFavorite(event.target.checked)} className="size-5 accent-accent" />
              Favorite
            </label>
          </div>
          <fieldset className="mt-4">
            <legend className="text-base font-medium">Collections</legend>
            {details.collections === null || details.collections.length === 0 ? (
              <p className="mt-1 text-base text-text-muted">No collections yet. Make one with New collection in the library&apos;s navigation.</p>
            ) : (
              <ul className="mt-1 grid gap-x-6 sm:grid-cols-2">
                {details.collections.map((collection) => (
                  <li key={collection.id}>
                    <label className="flex min-h-11 items-center gap-2 text-base">
                      <input
                        type="checkbox"
                        checked={details.isMember(collection.id)}
                        onChange={(event) => details.setMember(collection.id, event.target.checked)}
                        className="size-5 shrink-0 accent-accent"
                      />
                      <span dir="auto" className="min-w-0 break-words">
                        {collection.name}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </fieldset>
        </section>

        <BookDownloads book={{ id: book.id, format: book.format, title: book.title }} />

        <section aria-labelledby="about-heading" className="mt-6">
          <h2 id="about-heading" className="font-serif text-xl font-semibold">
            About this book
          </h2>
          <dl className="mt-2">
            <Fact name="Title">{book.title}</Fact>
            <Fact name="Author">{book.author ?? 'No author'}</Fact>
            <Fact name="Format">{formatName(book.format)}</Fact>
            <Fact name="Size">{formatBytes(book.byte_size)}</Fact>
            <Fact name="Language">{book.language ?? 'Not stated in the file'}</Fact>
            <Fact name="Added">{dateLabel(book.added_at)}</Fact>
            <Fact name="Last opened">{dateLabel(book.last_opened_at)}</Fact>
            {edited ? (
              <Fact name="In the file">
                {book.source_title}
                {book.source_author === null ? '' : ` · ${book.source_author}`}
              </Fact>
            ) : null}
          </dl>
        </section>

        <section aria-labelledby="reader-heading" className="mt-6">
          <h2 id="reader-heading" className="font-serif text-xl font-semibold">
            In the reader
          </h2>
          <ul className="mt-2">
            {capabilityRows(book.format).map((row) => (
              <li key={row.name} className="border-b border-border py-2 text-base last:border-b-0">
                <span className="font-medium">{row.name}</span>: {row.available ? 'available' : 'not available'}
                {row.note === null ? null : <span className="text-text-muted"> ({row.note})</span>}
              </li>
            ))}
          </ul>
        </section>

        <section data-write aria-labelledby="delete-heading" className="mt-10 rounded-xl border border-danger p-4">
          <h2 id="delete-heading" className="font-serif text-xl font-semibold text-danger">
            Delete this book
          </h2>
          <p className="mt-1 text-base text-text-muted">Removes the book and what you saved in it from this PC. Backups and copies you made are not changed. This cannot be undone.</p>
          <button type="button" className={`${buttonClass.secondary} mt-3 border-danger text-danger`} onClick={() => setDeleting(true)}>
            Delete book
          </button>
        </section>
      </main>

      {deleting ? <DeleteBookDialog book={book} onDeleted={deleted} onClose={() => setDeleting(false)} /> : null}
      {editing ? <EditDetailsDialog book={book} change={change} onClose={cancel} /> : change.conflict !== null ? (
        <VersionsDialog
          rows={change.conflict.rows}
          at={change.conflict.at}
          busy={change.busy}
          problem={change.problem?.message ?? null}
          onKeepMine={change.keepMine}
          onKeepOther={change.keepOther}
          onClose={change.leaveConflict}
        />
      ) : null}
    </div>
  );
}

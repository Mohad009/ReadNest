'use client';
// A book in the grid: its cover (the EPUB's own image when it declared one, DES-0002 Behaviour 1; otherwise a generated
// placeholder with the title on it, its colour from the book's ID), then the title, the author, its format and readable
// progress. The whole card opens the book. The list row (DES-0004, Behaviour 2) shows a small cover, title, author, format, status,
// progress and when it was last opened, on two lines at narrow widths; Continue Reading cards are the compact row above the shelf.
// Each has a menu beside the link to the reader (book-menu.tsx): Details, the status, the favourite mark and the collections (DES-0004, Behaviour 4 to 6).
import Image from 'next/image';
import Link from 'next/link';
import { useState } from 'react';
import type { Collection } from '../../lib/contracts.ts';
import { api } from '../api/client.ts';
import { BookMenu, type BookActions } from './book-menu.tsx';
import type { LibraryBook } from './format.ts';
import { bookPercent, coverIndex, lastOpenedLabel, progressLabel, statusLabel } from './format.ts';

export function coverStyle(id: string): { backgroundImage: string } {
  const n = coverIndex(id);
  return { backgroundImage: `linear-gradient(150deg, var(--cover-${n}-from), var(--cover-${n}-to))` };
}

/**
 * The 2:3 cover. The placeholder is always drawn, and the book's own image, when it has one, covers it; an image that fails to
 * load (a book removed meanwhile, a stopped runtime) leaves the placeholder. Decorative: the title and author are next to it.
 */
export function BookCover({
  book,
  className,
  titleClassName,
  sizes,
}: {
  book: Pick<LibraryBook, 'id' | 'title' | 'has_cover'>;
  className: string;
  titleClassName: string;
  sizes: string;
}) {
  const [failed, setFailed] = useState(false);
  const showImage = book.has_cover && !failed;
  return (
    <div aria-hidden="true" style={coverStyle(book.id)} className={`relative flex aspect-[2/3] flex-col overflow-hidden ${className}`}>
      <span dir="auto" className={`break-words font-serif text-on-cover ${titleClassName}`}>
        {book.title}
      </span>
      {showImage ? (
        // The runtime serves the cover with the session cookie, so it is never resized by Next's image server.
        <Image src={api.coverUrl(book.id)} alt="" fill unoptimized sizes={sizes} className="object-cover" onError={() => setFailed(true)} />
      ) : null}
    </div>
  );
}

export function ProgressBar({ percent }: { percent: number }) {
  return (
    <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
      <div className="h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
    </div>
  );
}

/** A format's name as the library shows it. */
export const formatName = (format: LibraryBook['format']): string => format.toUpperCase();

/** What each card, row and Continue Reading card needs for its menu. */
export type MenuProps = { collections: Collection[] | null; actions: BookActions };

export function BookCard({ book, collections, actions }: { book: LibraryBook } & MenuProps) {
  const percent = bookPercent(book);
  return (
    <li className="relative">
      <Link href={`/books/${book.id}`} className="group block rounded-xl">
        <BookCover
          book={book}
          sizes="(max-width: 767px) 50vw, 12rem"
          className="rounded-xl p-3 shadow-sm ring-1 ring-border transition-transform duration-150 group-hover:-translate-y-0.5 motion-reduce:transition-none"
          titleClassName="line-clamp-5 text-lg leading-snug"
        />
        <div className="mt-2 px-0.5">
          <p dir="auto" className="line-clamp-2 break-words text-base font-semibold leading-snug">
            {book.title}
          </p>
          {book.author === null ? null : (
            <p dir="auto" className="mt-0.5 line-clamp-1 break-words text-sm text-text-muted" title={book.author}>
              {book.author}
            </p>
          )}
          <p className="mt-0.5 text-sm text-text-muted">
            {formatName(book.format)} · {progressLabel(book)}
          </p>
          {percent === null ? null : (
            <div className="mt-1.5">
              <ProgressBar percent={percent} />
            </div>
          )}
        </div>
      </Link>
      <BookMenu book={book} collections={collections} actions={actions} className="absolute end-2 top-2" />
    </li>
  );
}

/** A book as a row of the list layout: one line of cover, title and author, and under it (wrapping) its format, status, progress and last opened. */
export function BookRow({ book, collections, actions }: { book: LibraryBook } & MenuProps) {
  const percent = bookPercent(book);
  return (
    <li className="relative">
      <Link href={`/books/${book.id}`} className="group flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-surface p-3 pe-16 hover:bg-surface-muted">
        <BookCover book={book} sizes="3rem" className="w-12 shrink-0 rounded-md p-1" titleClassName="line-clamp-3 text-[0.5rem] leading-tight" />
        <div className="min-w-0 flex-1 basis-40">
          <p dir="auto" className="line-clamp-2 break-words text-base font-semibold leading-snug">
            {book.title}
          </p>
          {book.author === null ? null : (
            <p dir="auto" className="mt-0.5 line-clamp-1 break-words text-sm text-text-muted" title={book.author}>
              {book.author}
            </p>
          )}
        </div>
        <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-muted sm:basis-auto sm:justify-end">
          <span className="font-medium text-text">{formatName(book.format)}</span>
          <span>{statusLabel(book.reading_status)}</span>
          <span className="flex items-center gap-2">
            {percent === null ? null : (
              <span className="w-16">
                <ProgressBar percent={percent} />
              </span>
            )}
            <span>{progressLabel(book)}</span>
          </span>
          <span>{lastOpenedLabel(book.last_opened_at)}</span>
        </div>
      </Link>
      <BookMenu book={book} collections={collections} actions={actions} className="absolute end-3 top-3" />
    </li>
  );
}

/** A book of the Continue Reading row: a small cover, the title, the author and how far it is read. */
export function ContinueCard({ book, collections, actions }: { book: LibraryBook } & MenuProps) {
  const percent = bookPercent(book);
  return (
    <li className="relative">
      <Link href={`/books/${book.id}`} className="flex items-center gap-3 rounded-xl border border-border bg-surface p-3 pe-16 hover:bg-surface-muted">
        <BookCover book={book} sizes="3.5rem" className="w-14 shrink-0 rounded-md p-1.5" titleClassName="line-clamp-4 text-[0.5rem] leading-tight" />
        <div className="min-w-0 flex-1">
          <p dir="auto" className="line-clamp-2 break-words text-base font-semibold leading-snug">
            {book.title}
          </p>
          {book.author === null ? null : (
            <p dir="auto" className="line-clamp-1 break-words text-sm text-text-muted" title={book.author}>
              {book.author}
            </p>
          )}
          <div className="mt-1.5 flex items-center gap-2">
            <div className="max-w-40 flex-1">
              <ProgressBar percent={percent ?? 0} />
            </div>
            <span className="text-sm text-text-muted">{progressLabel(book)}</span>
          </div>
        </div>
      </Link>
      <BookMenu book={book} collections={collections} actions={actions} className="absolute end-3 top-3" />
    </li>
  );
}

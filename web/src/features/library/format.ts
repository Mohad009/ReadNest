// Small pure helpers for the library: progress words, the placeholder cover, file sizes.
import type { BookProgress, BookSummary, ReadingStatus, TxtProgress } from '../../lib/contracts.ts';
import { percentRead } from '../reader/offsets.ts';

/** A library entry as GET /api/books returns it: its progress has the shape of its format (DES-0002, Interfaces). */
export type LibraryBook = BookSummary<BookProgress>;

type ProgressOf = Pick<LibraryBook, 'format' | 'progress'>;

/** The format guards: a TXT entry reports an offset and a length, an EPUB its overall progression, a PDF its page. */
export function txtProgress(book: ProgressOf): TxtProgress | null {
  const p = book.progress;
  return book.format === 'txt' && p !== null && 'text_offset' in p && 'text_length' in p ? p : null;
}

function epubProgression(book: ProgressOf): number | null {
  const p = book.progress;
  if (book.format !== 'epub' || p === null || !('total_progression' in p)) return null;
  const value = p.total_progression;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
}

function pdfPages(book: ProgressOf): { page: number; page_count: number } | null {
  const p = book.progress;
  return book.format === 'pdf' && p !== null && 'page' in p && 'page_count' in p && p.page_count > 0 ? p : null;
}

/**
 * The whole percentage read of a book, or null when no position is saved yet (or the saved one says nothing about how far:
 * an EPUB locator without an overall progression). Never NaN, whatever the format.
 */
export function bookPercent(book: ProgressOf): number | null {
  const txt = txtProgress(book);
  if (txt !== null) {
    if (txt.text_length <= 0) return null;
    return percentRead(txt.text_offset, txt.text_length, txt.text_offset >= txt.text_length);
  }
  const progression = epubProgression(book);
  if (progression !== null) return Math.min(100, Math.max(0, Math.floor(progression * 100 + 1e-9)));
  const pages = pdfPages(book);
  if (pages !== null) return Math.min(100, Math.max(0, Math.round((Math.min(pages.page, pages.page_count) / pages.page_count) * 100)));
  return null;
}

export function progressLabel(book: ProgressOf): string {
  const percent = bookPercent(book);
  if (percent !== null) return `${percent}% read`;
  return book.progress === null ? 'Not started' : 'Started';
}

/** Which of the six placeholder covers a book gets (a stable pick from its ID, so a cover never changes). */
export function coverIndex(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return (hash % 6) + 1;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

const STATUS_LABELS: Record<ReadingStatus, string> = { to_read: 'To Read', reading: 'Reading', finished: 'Finished' };

/** A status as the library words it. */
export const statusLabel = (status: ReadingStatus): string => STATUS_LABELS[status];

/** When a book was last opened, as a date ("Opened 2 Dec 2026"), or "Never opened". `locale` is the reader's own unless a test fixes it. */
export function lastOpenedLabel(iso: string | null, locale?: string): string {
  if (iso === null) return 'Never opened';
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return 'Never opened';
  return `Opened ${when.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/** What the reader offers for a format (DES-0004, Behaviour 6; DES-0003): bookmarks in all, highlights and notes in TXT and EPUB, search where the book has text. */
export type CapabilityRow = { name: string; available: boolean; note: string | null };
export function capabilityRows(format: LibraryBook['format']): CapabilityRow[] {
  const pdf = format === 'pdf';
  return [
    { name: 'Bookmarks', available: true, note: null },
    { name: 'Highlights', available: !pdf, note: pdf ? 'Not available for PDF books yet.' : null },
    { name: 'Notes', available: !pdf, note: pdf ? 'Not available for PDF books yet.' : null },
    { name: 'Search', available: true, note: pdf ? 'Works in PDF books that have selectable text.' : null },
  ];
}

/** A date as the details show it ("2 Dec 2026"), or "Never" for none. */
export function dateLabel(iso: string | null, locale?: string): string {
  if (iso === null) return 'Never';
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return 'Never';
  return when.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
}

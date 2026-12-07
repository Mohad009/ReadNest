// Pure parts of the PDF reader's app side (pdf-reader.tsx), kept apart so web/test/ runs them: where a PDF opens, what the
// page field's text asks for, and the percentage the progress bar shows.
import type { PdfFramePosition, PdfPlace, ReadingLocator } from '../../lib/contracts.ts';

/**
 * Where to open (DES-0002, Behaviour 7): an unacknowledged save this tab left, else the saved locator when it is a PDF locator
 * of this version of the book (`content_hash`), else the first page (null).
 */
export function pdfStartOf(contentHash: string, saved: ReadingLocator | null, pending: { pdf?: PdfPlace } | null): PdfPlace | null {
  if (pending?.pdf !== undefined) return { page: pending.pdf.page, offset_y: pending.pdf.offset_y };
  if (saved !== null && saved.format === 'pdf' && saved.content_version === contentHash) return { page: saved.position.page, offset_y: saved.position.offset_y };
  return null;
}

/** The page the page field's text names, kept within 1 and `pageCount`; null when it names no number. */
export function pageEntry(text: string, pageCount: number): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,9}$/.test(trimmed) || pageCount < 1) return null;
  return Math.min(pageCount, Math.max(1, Number(trimmed)));
}

/** The whole percentage the reader is through the PDF, as the library shows it (page of page count). */
export function pdfPercent(page: number, pageCount: number): number {
  if (!Number.isFinite(page) || !Number.isFinite(pageCount) || pageCount <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((Math.min(page, pageCount) / pageCount) * 100)));
}

/**
 * Where the reader is once a search result is shown (DES-0003, Behaviour 6): the result's own page, with the rest as it was. The frame
 * reports the same place a moment after it has moved the view; showing it here at once keeps the page field and the progress from trailing
 * the page on screen. Null when nothing is known yet, and `position` unchanged for a result that has no PDF place.
 */
export function shownPosition(position: PdfFramePosition | null, result: object | undefined): PdfFramePosition | null {
  if (position === null) return null;
  const place = result === undefined ? undefined : (result as { place?: unknown }).place;
  if (typeof place !== 'object' || place === null) return position;
  const { page, offset_y } = place as Partial<PdfPlace>;
  if (typeof page !== 'number' || !Number.isInteger(page) || typeof offset_y !== 'number' || !Number.isFinite(offset_y)) return position;
  return { ...position, page: Math.min(Math.max(1, page), position.page_count), offset_y: Math.min(1, Math.max(0, offset_y)) };
}

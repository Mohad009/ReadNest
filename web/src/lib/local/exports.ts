// A book's original file and its notes as downloads (DES-0005, Behaviour 1 and 2; Business rules; Interfaces: GET
// /api/books/:id/download and GET /api/books/:id/notes-export; invariant I26). Both are for a ready book of the profile only;
// a book that is not ready, is being deleted or is not there is the fixed 404 (DES-0004, I21).
//
// A download sends the original exactly as imported: its SHA-256 is checked against `books.content_hash` before anything is
// sent (a difference, or a missing file, is 409 `content_mismatch` and sends nothing), and checked again while it is sent, so a
// file changed between the two reads ends the download with an error rather than completing it with other bytes. A note export
// is answered directly: one book's live highlights are bounded (5,000, DES-0003). Book IDs arrive already parsed; every path is
// built from them by storage.ts.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { AnnotationColor, BookFormat, TextRange } from '../contracts.ts';
import { chapterTitle, flattenContents } from '../../features/reader/adapters/epub-model.ts';
import { percentRead } from '../../features/reader/offsets.ts';
import type { DatabaseSync } from './database.ts';
import {
  NOTES_TYPES,
  ORIGINAL_TYPES,
  notesJson,
  notesMarkdown,
  safeFileName,
  type ExportBook,
  type ExportHighlight,
  type NotesFormat,
} from './export-format.ts';
import { isObject } from './operations.ts';
import type { PreparedFacts } from './prepared.ts';
import { shownAuthor, shownTitle } from './library-search.ts';
import type { Refused } from './records.ts';
import { bookOriginal, preparedPublication } from './storage.ts';

const EXTENSIONS: Record<BookFormat, string> = { txt: '.txt', epub: '.epub', pdf: '.pdf' };

export type DownloadOutcome = { kind: 'file'; name: string; type: string; byteSize: number; body: ReadableStream<Uint8Array> } | Refused;
export type NotesOutcome = { kind: 'notes'; name: string; type: string; body: string } | Refused;

export type ExportService = {
  /** The original file of a ready book, checked against its SHA-256. */
  original(bookId: string): Promise<DownloadOutcome>;
  /** The live highlights of a ready book as Markdown or JSON. */
  notes(bookId: string, format: NotesFormat): Promise<NotesOutcome>;
};

const NOT_FOUND: Refused = { kind: 'refused', status: 404, code: 'not_found' };
const MISMATCH: Refused = { kind: 'refused', status: 409, code: 'content_mismatch' };

/** Errors that mean the stored original is not the file that was imported. */
const GONE = new Set(['ENOENT', 'EISDIR', 'EPERM', 'EACCES', 'ENOTDIR']);

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The file's bytes as a stream that errors, instead of ending, when what was read is not `byteSize` bytes with SHA-256 `expected`:
 * the browser then reports a failed download rather than saving other bytes under the book's name.
 */
function checkedStream(file: string, expected: string, byteSize: number): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let sent = 0;
  const source = Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        sent += chunk.byteLength;
        if (sent > byteSize) {
          controller.error(new Error('the original grew while it was sent'));
          return;
        }
        hash.update(chunk);
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (sent !== byteSize || hash.digest('hex') !== expected) controller.error(new Error('the original changed while it was sent'));
      },
    }),
  );
}

type NotesBookRow = {
  format: BookFormat;
  content_hash: string;
  source_title: string;
  edited_title: string | null;
  source_author: string | null;
  edited_author: string | null;
  text_length: number | null;
};

type HighlightRow = { range: string; color: AnnotationColor; note: string; created_at: string; updated_at: string };

/** An EPUB's contents as the reader shows them, from its prepared publication.json; empty when it cannot be read. */
async function epubContents(dataRoot: string, bookId: string): Promise<ReturnType<typeof flattenContents>> {
  try {
    const publication = JSON.parse(await readFile(preparedPublication(dataRoot, bookId), 'utf8')) as unknown;
    return flattenContents(isObject(publication) ? publication.toc : null);
  } catch {
    return flattenContents(null);
  }
}

export function createExportService({
  db,
  dataRoot,
  profileId,
  prepared,
  now = Date.now,
  timeZone,
}: {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  prepared: PreparedFacts;
  now?: () => number;
  /** The time zone the Markdown's dates are shown in; the PC's when left out. */
  timeZone?: string;
}): ExportService {
  const readyOriginal = db.prepare("SELECT format, content_hash, byte_size, source_filename FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const readyBook = db.prepare(
    "SELECT format, content_hash, source_title, edited_title, source_author, edited_author, text_length FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'",
  );
  const liveHighlights = db.prepare('SELECT "range" AS range, color, note, created_at, updated_at FROM annotations WHERE book_id = ? AND deleted_at IS NULL ORDER BY sort_key, created_at, id');

  /** The reader's label for where each range is: the chapter's contents title (or `Chapter N`) for EPUB, how far in for TXT. */
  async function locationsOf(bookId: string, book: NotesBookRow, ranges: TextRange[]): Promise<string[]> {
    if (book.format !== 'epub') {
      const length = book.text_length ?? 0;
      return ranges.map((range) => `${percentRead(range.range.start, length)}%`);
    }
    const order = [...(prepared.readingOrder(bookId, book.content_hash) ?? [])];
    const { entries, hrefs } = await epubContents(dataRoot, bookId);
    return ranges.map((range) => {
      if (range.format !== 'epub') return 'Unknown place';
      const index = order.indexOf(range.href);
      if (index < 0) return 'Unknown place';
      return chapterTitle(order, entries, hrefs, range.href) ?? `Chapter ${index + 1}`;
    });
  }

  return {
    async original(bookId) {
      const book = readyOriginal.get(profileId, bookId) as { format: BookFormat; content_hash: string; byte_size: number; source_filename: string } | undefined;
      if (book === undefined) return NOT_FOUND;
      const file = bookOriginal(dataRoot, bookId);
      try {
        if ((await sha256OfFile(file)) !== book.content_hash) return MISMATCH;
      } catch (error) {
        if (GONE.has((error as NodeJS.ErrnoException).code ?? '')) return MISMATCH;
        throw error;
      }
      return {
        kind: 'file',
        name: safeFileName(book.source_filename, EXTENSIONS[book.format]),
        type: ORIGINAL_TYPES[book.format],
        byteSize: book.byte_size,
        body: checkedStream(file, book.content_hash, book.byte_size),
      };
    },

    async notes(bookId, format) {
      const row = readyBook.get(profileId, bookId) as NotesBookRow | undefined;
      if (row === undefined) return NOT_FOUND;
      const rows = liveHighlights.all(bookId) as HighlightRow[];
      const ranges = rows.map((highlight) => JSON.parse(highlight.range) as TextRange);
      const locations = await locationsOf(bookId, row, ranges);
      const highlights: ExportHighlight[] = rows.map((highlight, index) => ({
        location: locations[index],
        locator: ranges[index],
        quote: ranges[index].quote,
        color: highlight.color,
        note: highlight.note,
        created_at: highlight.created_at,
        updated_at: highlight.updated_at,
      }));
      const book: ExportBook = { title: shownTitle(row), author: shownAuthor(row), format: row.format, content_version: row.content_hash };
      const exportedAt = new Date(now()).toISOString();
      const { type, extension } = NOTES_TYPES[format];
      return {
        kind: 'notes',
        name: safeFileName(`${book.title} - notes`, extension),
        type,
        body: format === 'json' ? notesJson(book, highlights, exportedAt) : notesMarkdown(book, highlights, exportedAt, timeZone),
      };
    },
  };
}

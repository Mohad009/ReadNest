// Opening a ready TXT book (DES-0001, Interfaces: GET /api/books/:id/text; D-029). Before the text is sent, the original's
// SHA-256 is checked against books.content_hash and a difference is 409 `content_mismatch`. Opening also sets
// `last_opened_at` and moves an unread book (`to_read`) to `reading`, which adds 1 to the book's revision (DES-0004, Data). The book is selected by a parsed UUID and its files by
// storagePath() under the data folder, never by anything the client sent.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { ErrorCode } from '../contracts.ts';
import type { DatabaseSync } from './database.ts';
import { bookOriginal, preparedText } from './storage.ts';

export type TextOutcome = { kind: 'text'; text: string } | { kind: 'refused'; status: number; code: ErrorCode };

export type BookReader = {
  /** `id` is a UUID already parsed by the caller. */
  openText(id: string): Promise<TextOutcome>;
};

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** `readOnly` is the hosted demo (T-0077): reading there leaves the shared library as it is (no last-opened time, no status change). */
export function createBookReader({ db, dataRoot, profileId, now = Date.now, readOnly = false }: { db: DatabaseSync; dataRoot: string; profileId: string; now?: () => number; readOnly?: boolean }): BookReader {
  // Only a TXT book has a text to serve; an EPUB or PDF is read through its read grant (DES-0002), so it is 404 here.
  const readyBook = db.prepare("SELECT content_hash, text_length FROM books WHERE profile_id = ? AND id = ? AND state = 'ready' AND format = 'txt'");
  const markOpened = db.prepare("UPDATE books SET last_opened_at = ?, revision = revision + CASE reading_status WHEN 'to_read' THEN 1 ELSE 0 END, reading_status = CASE reading_status WHEN 'to_read' THEN 'reading' ELSE reading_status END WHERE id = ? AND state = 'ready'");

  return {
    async openText(id) {
      const book = readyBook.get(profileId, id) as { content_hash: string; text_length: number } | undefined;
      if (!book) return { kind: 'refused', status: 404, code: 'not_found' };
      let text: string;
      try {
        if ((await sha256OfFile(bookOriginal(dataRoot, id))) !== book.content_hash) return { kind: 'refused', status: 409, code: 'content_mismatch' };
        text = await readFile(preparedText(dataRoot, id), 'utf8');
      } catch (error) {
        // A missing or unreadable file is no longer the book that was imported.
        if (['ENOENT', 'EISDIR', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return { kind: 'refused', status: 409, code: 'content_mismatch' };
        throw error;
      }
      if (text.length !== book.text_length) return { kind: 'refused', status: 409, code: 'content_mismatch' };
      if (!readOnly) markOpened.run(new Date(now()).toISOString(), id);
      return { kind: 'text', text };
    },
  };
}

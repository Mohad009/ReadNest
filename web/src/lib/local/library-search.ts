// Search and sort keys of the library list (DES-0004: Behaviour 3; Data ownership, "Search and sort keys"). A book's `title_key` and
// `author_key` are the shown title and author folded the way in-book search folds text (DES-0003, Behaviour 6; the browser side is
// features/search/match.ts, and a test holds the two together): Unicode NFC, case-insensitive, runs of white space as one space, and
// Arabic diacritics (U+064B to U+065F, U+0670) and tatweel (U+0640) ignored. They are stored on `books` and indexed (migration 7), so a
// sort or a page reads an index and a search compares stored text. A key is made again whenever its book's title or author changes:
// when a book becomes ready (jobs.ts), when it is edited (book-edits.ts) and by migration 7 for the books it finds. No DOM, no React.
import type { DatabaseSync } from './database.ts';

/** Arabic diacritics U+064B to U+065F and U+0670, and tatweel U+0640. */
const IGNORED = /[ً-ٰٟـ]/gu;

/** A base character with the combining marks that follow it, or marks on their own (at the start of a text). */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

/** The most characters a key keeps (a title and an author are at most 500 once edited), so that a cursor that carries two stays small. */
export const KEY_MAX = 500;

/**
 * `text` folded for comparison: what features/search/match.ts `fold` makes of it, trimmed. Case is folded per character (not
 * per word), so that a text and a query fold the same wherever the query is cut.
 */
export function searchKey(text: string): string {
  let key = '';
  for (const cluster of text.matchAll(CLUSTER)) {
    const kept = cluster[0].normalize('NFC').replace(IGNORED, '');
    if (kept !== '' && /^\s+$/u.test(kept)) {
      if (!key.endsWith(' ')) key += ' ';
      continue;
    }
    key += kept.toLowerCase();
  }
  key = key.trim();
  return key.length > KEY_MAX ? [...key].slice(0, KEY_MAX).join('') : key;
}

/** The fields a book's title and author are shown from. */
export type TitleFields = { source_title: string; edited_title: string | null; source_author: string | null; edited_author: string | null };

/** The title shown: the edited one, else the file's. */
export const shownTitle = (book: Pick<TitleFields, 'source_title' | 'edited_title'>): string => book.edited_title ?? book.source_title;

/** The author shown (DES-0004, Behaviour 6): the edited one, null when the reader cleared it (an empty edit), else the file's. */
export function shownAuthor(book: Pick<TitleFields, 'source_author' | 'edited_author'>): string | null {
  if (book.edited_author === null) return book.source_author;
  return book.edited_author === '' ? null : book.edited_author;
}

export type BookKeys = { title_key: string; author_key: string };

/** The keys of a book: those of the title and author it shows. A book with no author has the empty `author_key`. */
export function bookKeys(book: TitleFields): BookKeys {
  return { title_key: searchKey(shownTitle(book)), author_key: searchKey(shownAuthor(book) ?? '') };
}

export type KeyWriter = {
  /** Makes the keys of one book again from its stored title and author. */
  refresh(bookId: string): void;
};

export function createKeyWriter(db: DatabaseSync): KeyWriter {
  const fields = db.prepare('SELECT source_title, edited_title, source_author, edited_author FROM books WHERE id = ?');
  const write = db.prepare('UPDATE books SET title_key = ?, author_key = ? WHERE id = ?');
  return {
    refresh(bookId) {
      const row = fields.get(bookId) as TitleFields | undefined;
      if (!row) return;
      const keys = bookKeys(row);
      write.run(keys.title_key, keys.author_key, bookId);
    },
  };
}

/** Makes the keys of every book (migration 7, for the books a library already holds). Runs inside the migration's transaction. */
export function writeAllKeys(db: DatabaseSync): void {
  const write = db.prepare('UPDATE books SET title_key = ?, author_key = ? WHERE id = ?');
  const rows = db.prepare('SELECT id, source_title, edited_title, source_author, edited_author FROM books').all() as (TitleFields & { id: string })[];
  for (const row of rows) {
    const keys = bookKeys(row);
    write.run(keys.title_key, keys.author_key, row.id);
  }
}

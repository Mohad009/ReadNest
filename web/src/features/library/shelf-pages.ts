// The pages of the shelf (DES-0004, Interfaces; R-0012/3). A book edited between two page requests may be listed once more by the
// next page, never missed; the shelf shows each book once, so a page appended to it drops a book it already shows.
import type { LibraryBook } from './format.ts';

export type ShelfPage = { books: LibraryBook[]; nextCursor: string | null };

/** The shown books followed by the books of `page` the shelf does not show yet, with the cursor of `page`. */
export function appendPage(shown: ShelfPage, page: ShelfPage): ShelfPage {
  const seen = new Set(shown.books.map((book) => book.id));
  const added: LibraryBook[] = [];
  for (const book of page.books) {
    if (seen.has(book.id)) continue;
    seen.add(book.id);
    added.push(book);
  }
  return { books: [...shown.books, ...added], nextCursor: page.nextCursor };
}

// The SQL of GET /api/books (DES-0004: Interfaces; invariant I22). One statement per shape of query: the text is put together from the
// fixed fragments below, chosen by values that are already parsed, and everything a client sent is bound as a parameter. Only ready
// books are listed. Each sort reads an index made for it (migration 7, and books_profile_added of migration 1), so a page costs what
// the page holds, and the search compares the stored keys of library-search.ts; the tests print the query plans.
import type { LibrarySort } from '../contracts.ts';
import type { LibraryQuery, Position } from './library-query.ts';

/** The order of each sort, a total one (the ID ends it), so that a cursor is a place in it. A book with no author, or never opened, goes last. */
export const ORDER_BY: Record<LibrarySort, string> = {
  added: 'added_at DESC, id DESC',
  title: 'title_key, id',
  author: "(author_key = ''), author_key, title_key, id",
  last_opened: 'last_opened_at DESC, added_at DESC, id DESC',
};

/** The books after `position` in the order of the sort, as a condition and the values it binds. */
function after(position: Position): { sql: string; values: (string | number)[] } {
  switch (position.sort) {
    case 'added':
      return { sql: '(added_at, id) < (?, ?)', values: [position.addedAt, position.id] };
    case 'title':
      return { sql: '(title_key, id) > (?, ?)', values: [position.titleKey, position.id] };
    case 'author':
      return { sql: "((author_key = ''), author_key, title_key, id) > (?, ?, ?, ?)", values: [position.missing, position.authorKey, position.titleKey, position.id] };
    case 'last_opened':
      // Opened books come first, newest opened first (NULL is last in a descending order), then the books never opened, newest added first.
      return position.lastOpenedAt === null
        ? { sql: 'last_opened_at IS NULL AND (added_at, id) < (?, ?)', values: [position.addedAt, position.id] }
        : { sql: '((last_opened_at, added_at, id) < (?, ?, ?) OR last_opened_at IS NULL)', values: [position.lastOpenedAt, position.addedAt, position.id] };
  }
}

/** The conditions every listed book of `query` meets, and the values they bind. */
function filtersOf(profileId: string, query: LibraryQuery): { where: string[]; values: (string | number)[] } {
  const where = ["profile_id = ?", "state = 'ready'"];
  const values: (string | number)[] = [profileId];
  // Continue Reading: opened at least once and not Finished (DES-0004, Behaviour 1).
  if (query.view === 'continue') where.push("last_opened_at IS NOT NULL AND reading_status <> 'finished'");
  if (query.view === 'favorites') where.push('favorite = 1');
  if (query.collection !== null) {
    where.push('EXISTS (SELECT 1 FROM collection_books WHERE collection_id = ? AND book_id = books.id)');
    values.push(query.collection);
  }
  if (query.format !== null) {
    where.push('format = ?');
    values.push(query.format);
  }
  if (query.status !== null) {
    where.push('reading_status = ?');
    values.push(query.status);
  }
  if (query.search !== '') {
    where.push('(instr(title_key, ?) > 0 OR instr(author_key, ?) > 0)');
    values.push(query.search, query.search);
  }
  return { where, values };
}

/**
 * The statement that reads one page of `query`: at most `limit` books after `position` (the start when null). `columns` is the list of
 * columns to select. The values come in the order of the `?` in the text.
 */
export function listStatement(columns: string, profileId: string, query: LibraryQuery, position: Position | null, limit: number): { sql: string; values: (string | number)[] } {
  const { where, values } = filtersOf(profileId, query);
  if (position !== null) {
    const next = after(position);
    where.push(next.sql);
    values.push(...next.values);
  }
  values.push(limit);
  return { sql: `SELECT ${columns} FROM books WHERE ${where.join(' AND ')} ORDER BY ${ORDER_BY[query.sort]} LIMIT ?`, values };
}

/**
 * The statement that reads the books of `query` among `changedIds` (a JSON array of IDs) that are not after `position`: books changed
 * since the previous page that the change put where the pages already went, so that the next page lists them rather than miss them.
 * At most `limit` of them, in the order of the sort.
 */
export function changedStatement(columns: string, profileId: string, query: LibraryQuery, position: Position, changedIds: string, limit: number): { sql: string; values: (string | number)[] } {
  const { where, values } = filtersOf(profileId, query);
  where.push('id IN (SELECT value FROM json_each(?))');
  values.push(changedIds);
  const next = after(position);
  where.push(`NOT (${next.sql})`);
  values.push(...next.values, limit);
  return { sql: `SELECT ${columns} FROM books WHERE ${where.join(' AND ')} ORDER BY ${ORDER_BY[query.sort]} LIMIT ?`, values };
}

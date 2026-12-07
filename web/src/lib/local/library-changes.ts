// The changes the library list must not lose between two pages (DES-0004: Interfaces; AC-004-3). Every change that can move a book
// in an order or into a view is noted, with a number that only grows, in a TEMP table that a TEMP trigger fills: the triggers live in
// this connection only and nothing is written to the library file, so no migration is needed and nothing outlives the runtime. Every
// writer of the library uses this one connection (runtime.ts; the import worker only answers jobs.ts, which writes), so no change
// escapes it. A cursor holds the runtime's `run` and the number its page saw (library-query.ts); a cursor of another run, or one
// older than the changes kept, cannot be continued and is `invalid_cursor`, which starts the list again.
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from './database.ts';
import type { ChangeMark } from './library-query.ts';

/** How many changes are kept. Far more than a reader makes between two pages; a cursor older than that starts its list again. */
export const CHANGES_KEPT = 10_000;

export type LibraryChanges = {
  /** The run of this runtime and the number of the latest change. */
  mark(): ChangeMark;
  /** The IDs of the books changed after `mark`, or null when `mark` is not one this run can continue from. */
  since(mark: ChangeMark): string[] | null;
};

export function createLibraryChanges(db: DatabaseSync): LibraryChanges {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS library_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, book_id TEXT NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS library_changes_books AFTER UPDATE OF title_key, author_key, last_opened_at, reading_status, favorite, state ON main.books
      BEGIN INSERT INTO library_changes (book_id) VALUES (NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS library_changes_joined AFTER INSERT ON main.collection_books
      BEGIN INSERT INTO library_changes (book_id) VALUES (NEW.book_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS library_changes_left AFTER DELETE ON main.collection_books
      BEGIN INSERT INTO library_changes (book_id) VALUES (OLD.book_id); END;
  `);
  const run = randomBytes(12).toString('base64url');
  const latest = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM temp.library_changes');
  const prune = db.prepare('DELETE FROM temp.library_changes WHERE seq <= ?');
  const after = db.prepare('SELECT DISTINCT book_id FROM temp.library_changes WHERE seq > ?');
  // Changes up to `floor` are not kept (pruned, or before this run): a cursor from before it cannot be continued.
  let floor = (latest.get() as { seq: number }).seq;

  return {
    mark() {
      const seq = (latest.get() as { seq: number }).seq;
      if (seq - floor > CHANGES_KEPT) {
        floor = seq - CHANGES_KEPT;
        prune.run(floor);
      }
      return { run, seq };
    },
    since(mark) {
      if (mark.run !== run || mark.seq < floor) return null;
      return (after.all(mark.seq) as { book_id: string }[]).map((row) => row.book_id);
    },
  };
}

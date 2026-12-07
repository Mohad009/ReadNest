// The SQLite library (DES-0001, "Data ownership"): node:sqlite with WAL, synchronous=FULL and foreign keys on.
import { DatabaseSync } from 'node:sqlite';

export type { DatabaseSync };

/** Opens (creating it if needed) the database file with the pragmas every connection needs. */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Opens an existing database file for reading only, setting no pragma: for looking at a file that may not be Readnest's
 * without changing it. Opening a WAL-mode database this way may leave its -wal and -shm files behind.
 */
export function openDatabaseReadOnly(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true });
}

/** An empty database in memory. */
export function openMemoryDatabase(): DatabaseSync {
  return new DatabaseSync(':memory:');
}

/**
 * Runs `work` in one BEGIN IMMEDIATE transaction: COMMIT when it returns, ROLLBACK when it throws or when COMMIT itself
 * fails (a deferred constraint is checked there, and a busy database can refuse it; either leaves the transaction open).
 * `work` must be synchronous, since the transaction belongs to the connection.
 */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The original failure is the one to report; a failed rollback leaves nothing committed.
      }
    }
    throw error;
  }
}

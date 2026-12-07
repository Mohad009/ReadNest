// Shared by AC-005-6 and AC-005-9: reading a library's database directly, and rewinding a library made by this release to
// what an M-0004 library is to it (version 7, before migration 8 made archive_jobs).
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const BEFORE_MIGRATION_8 = 7;
export const COPY_NAME = /^library-v7-\d{8}T\d{9}Z\.sqlite$/;
export const GOING_BACK = 'see "Going back to an earlier release" in README.md.';

export const libraryFile = (dataDir) => path.join(dataDir, 'library.sqlite');
export const copiesDir = (dataDir) => path.join(dataDir, 'migration-copies');

export function withDatabase(file, work, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Everything the library holds, as text: its versions, mark, schema and every row of every table. */
export function dump(file) {
  return withDatabase(
    file,
    (db) => {
      const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
      const schema = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").all();
      const rows = {};
      for (const { name } of schema.filter((entry) => entry.type === 'table')) {
        // Some tables are WITHOUT ROWID: the rows are compared in a fixed order of their own text.
        rows[name] = db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort();
      }
      return JSON.stringify({ user_version: pragma('user_version'), application_id: pragma('application_id'), schema, rows });
    },
    { readOnly: true },
  );
}

/** What an M-0004 library is to this release: no archive_jobs, version 7. keepTable leaves the table, so migration 8 fails. */
export function rewind(dataDir, { keepTable = false } = {}) {
  withDatabase(libraryFile(dataDir), (db) => {
    if (!keepTable) db.exec('DROP TABLE archive_jobs');
    db.exec(`PRAGMA user_version = ${BEFORE_MIGRATION_8}`);
  });
}

export const copies = (dataDir) => (existsSync(copiesDir(dataDir)) ? readdirSync(copiesDir(dataDir)).sort() : []);

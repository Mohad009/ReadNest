// Whether a folder is Readnest's to use as its data folder (DES-0001, "Data folder"; R-0001/F1).
//
// Start-up migrates the library in place and deletes leftovers in the storage folders, so it must know the folder is its own
// before it does either. A folder is Readnest's when its library.sqlite carries Readnest's mark (PRAGMA application_id, set by
// the last migration), or was made by a version that predates the mark: user_version 1 to 3 and exactly the schema Readnest's
// own migrations make then, every table, column, index and CREATE statement of it, not just the table names.
// A folder with no Readnest library is used only when it is empty. Anything else is refused as a data-folder error before
// anything is created, changed or deleted: the check only reads, and it takes the owner lock after it.
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { openDatabaseReadOnly, openMemoryDatabase, type DatabaseSync } from './database.ts';
import { OWNER_LOCK_FILE } from './lock.ts';
import { APPLICATION_ID, MIGRATIONS, UNMARKED_VERSIONS } from './migrations.ts';
import { DataFolderError } from './paths.ts';
import { RUNTIME_FILE } from './runtime-file.ts';

const LIBRARY_FILE = 'library.sqlite';
const LIBRARY_SIDECARS = ['-wal', '-shm'] as const;

const NEW_FOLDER = 'Use a new empty folder for Readnest, or set READNEST_DATA_DIR to one.';
const WE_NEVER = 'and Readnest never changes or deletes files it did not make';

/** What a runtime leaves at the top of a folder it is, or was, running in. These do not make a folder "not empty". */
const RUNTIME_FILES = [OWNER_LOCK_FILE, RUNTIME_FILE, `${RUNTIME_FILE}.tmp`];

type Found = {
  applicationId: number;
  userVersion: number;
  /** How many things the database defines besides its own internals: tables, indexes, views and triggers. */
  objects: number;
  /** Everything it defines, as text: see schemaOf. */
  schema: string;
};
type LibraryKind = 'readnest' | 'unmarked' | 'empty' | 'foreign';

// The names SQLite keeps for itself start with "sqlite_" (an underscore is a wildcard in LIKE, so it is escaped: a table called
// "sqlitenotes" is someone's own).
const OWN_OBJECTS = String.raw`name NOT LIKE 'sqlite\_%' ESCAPE '\'`;

/**
 * Everything a database defines besides SQLite's own internals, one entry per table, index, view and trigger: its type, name,
 * table and the exact CREATE statement it was made with, in a fixed order. Two databases with the same schema give the same text.
 */
function schemaOf(db: DatabaseSync): string {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${OWN_OBJECTS} ORDER BY type, name`).all() as {
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }[];
  return JSON.stringify(rows.map((row) => [row.type, row.name, row.tbl_name, row.sql]));
}

/** The schema Readnest's own migrations 1 to `version` make, found by running them on an empty database in memory. */
function readnestSchemaAt(version: number): string {
  const db = openMemoryDatabase();
  try {
    for (const migration of MIGRATIONS.slice(0, version)) db.exec(migration.sql);
    return schemaOf(db);
  } finally {
    db.close();
  }
}

/** Reads a library's identity without changing it. Throws when the file cannot be read as a database. */
function inspect(file: string): Found {
  const present = LIBRARY_SIDECARS.filter((suffix) => isThere(file + suffix));
  const db = openDatabaseReadOnly(file);
  try {
    const pragma = (name: string): number => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0] ?? 0;
    return {
      applicationId: pragma('application_id'),
      userVersion: pragma('user_version'),
      objects: (db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE ${OWN_OBJECTS}`).get() as { n: number }).n,
      schema: schemaOf(db),
    };
  } finally {
    db.close();
    // A read-only look at a WAL-mode database leaves its -wal and -shm behind; the ones this look made are not anyone's.
    for (const suffix of LIBRARY_SIDECARS) {
      if (present.includes(suffix)) continue;
      try {
        unlinkSync(file + suffix);
      } catch {
        // Not there, or in use by a runtime that has started since: leave it.
      }
    }
  }
}

function isThere(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Sorts a library by what it says it is. A library made before the mark must have exactly the schema Readnest's migrations make, and nothing else. */
function classifyLibrary(found: Found): LibraryKind {
  if (found.applicationId === APPLICATION_ID) return 'readnest';
  if (found.applicationId !== 0) return 'foreign';
  if (found.userVersion === 0) return found.objects === 0 ? 'empty' : 'foreign';
  if (found.userVersion > UNMARKED_VERSIONS) return 'foreign';
  return found.schema === readnestSchemaAt(found.userVersion) ? 'unmarked' : 'foreign';
}

/**
 * Throws a DataFolderError unless `root` (which exists) is a folder Readnest may use: it holds a Readnest library, or it is
 * empty. Reads only; creates nothing.
 */
export function assertUsableDataFolder(root: string): void {
  const refuse = (reason: string): DataFolderError => new DataFolderError(`The data folder "${root}" ${reason}, ${WE_NEVER}`, NEW_FOLDER);
  const library = path.join(root, LIBRARY_FILE);

  let hasLibraryFile = false;
  try {
    hasLibraryFile = lstatSync(library).isFile();
    if (!hasLibraryFile) throw refuse(`holds a ${LIBRARY_FILE} that is not a file`);
  } catch (error) {
    if (error instanceof DataFolderError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(`holds a ${LIBRARY_FILE} that cannot be inspected`);
  }

  if (hasLibraryFile) {
    let kind: LibraryKind;
    try {
      kind = classifyLibrary(inspect(library));
    } catch {
      throw refuse(`holds a ${LIBRARY_FILE} that cannot be read as a database`);
    }
    if (kind === 'readnest' || kind === 'unmarked') return;
    if (kind === 'foreign') throw refuse(`holds a ${LIBRARY_FILE} that Readnest did not create`);
  }

  // No Readnest library here (an empty library.sqlite, which a start that never got further leaves, is not one).
  const allowed = new Set([...RUNTIME_FILES, ...(hasLibraryFile ? [LIBRARY_FILE, ...LIBRARY_SIDECARS.map((suffix) => LIBRARY_FILE + suffix)] : [])].map((name) => name.toLowerCase()));
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    throw refuse('cannot be read');
  }
  if (entries.some((name) => !allowed.has(name.toLowerCase()))) throw refuse('is not empty and holds no Readnest library');
}

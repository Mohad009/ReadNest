// Updating the library's database at start-up, with a copy first (DES-0005: Behaviour 9, Data ownership, Failure, invariant I30;
// LOC-08; AC-005-6).
//
// When the database is behind this release, start-up copies it to <root>/migration-copies/library-v{from}-{UTC time}.sqlite
// before any migration runs (a copy is never named earlier than the newest copy already there, so with the PC clock gone back it
// takes the time just after that one, and the newest name is always the copy made last: T-0056):
// SQLite's VACUUM INTO on the open database (a consistent snapshot in WAL mode) writes a .part file,
// which is flushed and renamed, so a copy under its final name is always complete. Then only the 3 newest copies are kept (only
// files named as this module names them are ever deleted), and the migrations run, each in its own transaction (migrations.ts).
// A failure part-way, after earlier migrations of the same run committed, puts the copy back with SQLite's backup API, so the
// library is as it was before the start, at the version the previous release reads.
//
// Readnest does not start, and changes nothing, when the copy cannot be made, when a migration fails, or when the library was made
// by a newer Readnest; the message says what happened, that nothing was changed, and how to go back (README.md, "Going back to an
// earlier release"). A brand-new library (version 0) has nothing to copy. No current migration changes prepared book files; one
// that does must copy them too (DES-0005, Behaviour 9), and is out of M-0005.
import { lstatSync, mkdirSync, openSync, closeSync, fsyncSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import { openDatabaseReadOnly, type DatabaseSync } from './database.ts';
import { MIGRATIONS, MigrationError, migrate, userVersion, type Migration } from './migrations.ts';
import { storagePath } from './paths.ts';

/** The folder under the data folder that holds the copies. */
export const MIGRATION_COPIES_FOLDER = 'migration-copies';
/** How many copies are kept (LOC-08; a delegated value the owner can change). */
export const KEPT_COPIES = 3;

/** library-v7-20261205T143012123Z.sqlite: the version copied, then the UTC time to the millisecond. */
const COPY_NAME = /^library-v(\d{1,9})-(\d{8}T\d{9}Z)\.sqlite$/;
const PART_NAME = /^library-v\d{1,9}-\d{8}T\d{9}Z\.sqlite\.part$/;

const GOING_BACK = 'see "Going back to an earlier release" in README.md';

/** Readnest cannot start because its library could not be updated, or is too new. The message is the whole explanation. */
export class LibraryUpdateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LibraryUpdateError';
  }
}

export type MigrateLibraryOptions = {
  db: DatabaseSync;
  dataRoot: string;
  /** The library file `db` has open; a failed update puts the copy back into it. */
  libraryFile: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests only: other migrations, to inject a failing one. */
  migrations?: readonly Migration[];
  /** Tests only: replaces the copy step, to inject a failing one. */
  copyDatabase?: (db: DatabaseSync, target: string) => void;
};

export type MigrateLibraryResult = { from: number; to: number; copy: string | null };

function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

/** The time in a copy's name (20261205T143012123Z), in milliseconds. */
function timeOfStamp(stamp: string): number {
  const [, y, mo, d, h, mi, sec, ms] = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(stamp)!.map(Number);
  return Date.UTC(y!, mo! - 1, d!, h!, mi!, sec!, ms!);
}

function copiesDir(dataRoot: string): string {
  return storagePath(dataRoot, MIGRATION_COPIES_FOLDER);
}

/** The copies in the folder, newest first, as full paths. Files not named as a copy are not Readnest's and are left alone. */
export function listMigrationCopies(dataRoot: string): string[] {
  let names: string[];
  try {
    names = readdirSync(copiesDir(dataRoot));
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, match: COPY_NAME.exec(name) }))
    .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
    .sort((a, b) => (a.match[2] === b.match[2] ? b.name.localeCompare(a.name) : b.match[2]!.localeCompare(a.match[2]!)))
    .map((entry) => storagePath(dataRoot, MIGRATION_COPIES_FOLDER, entry.name));
}

/** Flushes a file, then (where the platform allows it) the folder that names it, so a rename survives a power cut. */
function flushFile(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function flushFolder(folder: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(folder, 'r');
    fsyncSync(fd);
  } catch {
    // Windows cannot open or flush a folder; NTFS journals the rename itself.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function defaultCopy(db: DatabaseSync, target: string): void {
  db.prepare('VACUUM INTO ?').run(target);
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone, or held for a moment by another program: the next copy tries again.
  }
}

/** A short reason for a failed copy, without a path. */
function copyFailureReason(error: unknown): string {
  const failure = error as { code?: string; errcode?: number; message?: string } | null;
  if (failure?.code === 'ENOSPC' || failure?.code === 'EDQUOT' || failure?.errcode === 13) return 'the disk is full';
  if (failure?.code === 'EACCES' || failure?.code === 'EPERM' || failure?.errcode === 8 || failure?.errcode === 14) return `Readnest may not write to the ${MIGRATION_COPIES_FOLDER} folder`;
  if (failure?.code === 'ENOTDIR' || failure?.code === 'EEXIST') return `${MIGRATION_COPIES_FOLDER} in the data folder is not a folder`;
  const text = (failure?.message ?? 'unknown error').split(/\r?\n/)[0]!;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Copies the open database to a new copy named for `from`, complete and flushed, then deletes old copies so that the new one and
 * the newest KEPT_COPIES - 1 others are kept. Returns the copy's path. A failure to delete an old copy is logged, not fatal; a failure to make the copy throws.
 */
function makeCopy(options: Required<Pick<MigrateLibraryOptions, 'db' | 'dataRoot' | 'now' | 'log' | 'copyDatabase'>>, from: number): string {
  const { db, dataRoot, now, log, copyDatabase } = options;
  const folder = copiesDir(dataRoot);
  mkdirSync(folder, { recursive: true });
  // Leftovers of a copy a stop interrupted.
  for (const name of readdirSync(folder)) if (PART_NAME.test(name)) removeQuietly(storagePath(dataRoot, MIGRATION_COPIES_FOLDER, name));
  // The copy is named by the clock, but never at or before the newest copy already there (T-0056): with the PC clock gone back it
  // takes the millisecond after that copy, so the order of the names is the order the copies were made in, whatever the clock did,
  // and both the copies kept and the newest copy the "newer version" refusal names are the ones made last. Two copies in the same
  // millisecond (a quick restart) take the next free one the same way.
  const newest = listMigrationCopies(dataRoot)[0];
  const newestTime = newest === undefined ? -Infinity : timeOfStamp(COPY_NAME.exec(basename(newest))![2]!);
  let ms = Math.max(now(), newestTime + 1);
  const exists = (name: string): boolean => {
    try {
      lstatSync(storagePath(dataRoot, MIGRATION_COPIES_FOLDER, name));
      return true;
    } catch {
      return false;
    }
  };
  while (exists(`library-v${from}-${timestamp(ms)}.sqlite`)) ms += 1;
  const name = `library-v${from}-${timestamp(ms)}.sqlite`;
  const target = storagePath(dataRoot, MIGRATION_COPIES_FOLDER, name);
  const part = `${target}.part`;
  try {
    copyDatabase(db, part);
    flushFile(part);
    renameSync(part, target);
    flushFolder(folder);
  } catch (error) {
    removeQuietly(part);
    throw error;
  }
  // The copy just made is always kept (T-0045). Since T-0056 its name is always the newest, so the `file !== target` filter is a
  // guard that no longer changes which copies go; it stays in case the naming rule ever changes.
  for (const old of listMigrationCopies(dataRoot).filter((file) => file !== target).slice(KEPT_COPIES - 1)) {
    try {
      unlinkSync(old);
    } catch (error) {
      log(`Readnest could not delete an old migration copy, ${old} (${(error as NodeJS.ErrnoException).code ?? 'error'}); the next update tries again.`);
    }
  }
  return target;
}

/**
 * Brings the library up to this release's database version, with a copy first (see the header). Throws a LibraryUpdateError, with
 * the library as it was, when it cannot.
 */
export async function migrateLibrary(options: MigrateLibraryOptions): Promise<MigrateLibraryResult> {
  const { db, dataRoot, libraryFile } = options;
  const migrations = options.migrations ?? MIGRATIONS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const from = userVersion(db);
  const to = migrations.length;

  if (from > to) {
    const newest = listMigrationCopies(dataRoot)[0];
    throw new LibraryUpdateError(
      `This library was made by a newer version of Readnest (database version ${from}; this version reads up to ${to}). Nothing was changed. ` +
        `Start the newer release again, or restore the copy made before the update: ${GOING_BACK}.` +
        (newest ? ` The newest copy is ${newest}.` : ''),
    );
  }
  if (from === to) return { from, to, copy: null };

  let copy: string | null = null;
  if (from > 0) {
    try {
      copy = makeCopy({ db, dataRoot, now, log, copyDatabase: options.copyDatabase ?? defaultCopy }, from);
    } catch (error) {
      throw new LibraryUpdateError(
        `Readnest needs to update your library's database but could not copy it first (${copyFailureReason(error)}). Nothing was changed. Free some disk space and start again.`,
        { cause: error },
      );
    }
    log(`Readnest copied your library's database to ${copy} before updating it from version ${from} to ${to}.`);
  }

  try {
    migrate(db, migrations);
  } catch (error) {
    const failed = error instanceof MigrationError ? error : null;
    const what = failed?.version != null ? `update ${failed.version}: ${failed.reason}` : (error as Error).message;
    // Earlier migrations of this run committed: put the copy back, so the library is at the version the previous release reads.
    if (copy !== null && userVersion(db) !== from) {
      try {
        await putCopyBack(copy, libraryFile);
      } catch (restoreError) {
        throw new LibraryUpdateError(
          `Readnest could not update your library's database (${what}), and could not put back the copy it made first (${copyFailureReason(restoreError)}). ` +
            `Your library is in that copy, ${copy}: ${GOING_BACK}.`,
          { cause: error },
        );
      }
      if (userVersion(db) !== from) {
        throw new LibraryUpdateError(
          `Readnest could not update your library's database (${what}), and the copy it put back reads as version ${userVersion(db)}, not ${from}. ` +
            `Your library is in the copy ${copy}: ${GOING_BACK}.`,
          { cause: error },
        );
      }
    }
    throw new LibraryUpdateError(
      `Readnest could not update your library's database (${what}). Nothing was changed. To keep using your library, go back to the release you used before: ${GOING_BACK}.`,
      { cause: error },
    );
  }
  return { from, to, copy };
}

/** Writes the copy back over the library through SQLite (its backup API), which keeps the open connection and the WAL consistent. */
async function putCopyBack(copy: string, libraryFile: string): Promise<void> {
  const source = openDatabaseReadOnly(copy);
  try {
    await sqliteBackup(source, libraryFile);
  } finally {
    source.close();
  }
}

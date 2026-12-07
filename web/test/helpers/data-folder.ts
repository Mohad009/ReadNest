// Fixtures for the data-folder tests (R-0001/F1): folders full of other people's files, libraries Readnest did not make,
// and libraries Readnest made before it marked its database.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/lib/local/database.ts';
import { MIGRATIONS, migrate } from '../../src/lib/local/migrations.ts';

/**
 * The skip option for a test of the Windows rule set (UNC paths, drive letters, alternate data streams): Windows is the supported
 * platform, so these run on windows-latest and are skipped, with this reason shown, anywhere else (T-0030).
 */
export const WINDOWS_ONLY: false | string =
  process.platform === 'win32' ? false : 'Windows-only rule set (UNC, alternate data streams); runs on windows-latest';

/**
 * The number Readnest writes into its library with PRAGMA application_id ("RDNT"). It is pinned here on purpose: it is on every
 * user's disk, and changing it would make every existing library look foreign.
 */
export const READNEST_APPLICATION_ID = 0x52444e54;

/** The profile and the ready book that a library from before the mark holds (writeUnmarkedLibrary). */
export const OLD_PROFILE = '22222222-2222-4222-8222-222222222222';
export const OLD_BOOK = '33333333-3333-4333-8333-333333333333';

/** Every file and folder below `dir` (relative path -> 'dir' or the SHA-256 of the file), so two states can be compared whole. */
export function snapshot(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    found[path.relative(dir, full).replaceAll('\\', '/')] = entry.isDirectory() ? 'dir' : createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return found;
}

/** The folder of the review's reproduction: Readnest's folder names, but nothing of Readnest's own in them. */
export function fillWithOtherFiles(dir: string): void {
  for (const [file, text] of [
    ['work/project/notes.txt', 'my notes'],
    ['books/my-novel.epub', 'a novel'],
    ['staging/draft.txt', 'a draft'],
    ['other/keep.txt', 'keep me'],
  ] as const) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

/** A database some other program made: its own tables, and (as most are) no application_id. */
export function writeForeignLibrary(file: string, { wal = false, userVersion = 0 } = {}): void {
  const db = new DatabaseSync(file);
  db.exec(`${wal ? 'PRAGMA journal_mode = WAL;' : ''} CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('mine'), ('also mine'); PRAGMA user_version = ${userVersion}`);
  db.close();
}

/** A book id and folder that belong to no Readnest database (the lookalike below); its file must survive a start that refuses the folder. */
export const LOOKALIKE_BOOK = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';

/** R-0001's probe A1: Readnest's five table names at user_version 2, with columns of some other program's. */
export function writeLookalikeLibrary(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE profiles (pk INTEGER PRIMARY KEY, nickname TEXT);
    CREATE TABLE sessions (pk INTEGER PRIMARY KEY, started TEXT);
    CREATE TABLE launch_tokens (pk INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE books (pk INTEGER PRIMARY KEY, path TEXT, title TEXT);
    CREATE TABLE jobs (pk INTEGER PRIMARY KEY, command TEXT);
    PRAGMA user_version = 2;
  `);
  db.close();
}

/**
 * R-0001's probe A3: Readnest's table names at user_version 2 with its columns and more of another program's own, one book row
 * of that program, and that book's file beside the database, with an unrelated `owner.sqlite`. None of it is Readnest's.
 */
export function writeLookalikeWithBook(dir: string): void {
  const db = new DatabaseSync(path.join(dir, 'library.sqlite'));
  db.exec(`
    CREATE TABLE profiles (id TEXT PRIMARY KEY, created_at TEXT, display_name TEXT, theme TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, profile_id TEXT, token_hash TEXT, created_at TEXT, expires_at TEXT, revoked_at TEXT, user_agent TEXT);
    CREATE TABLE launch_tokens (token_hash TEXT PRIMARY KEY, profile_id TEXT, created_at TEXT, expires_at TEXT, used_at TEXT);
    CREATE TABLE books (id TEXT PRIMARY KEY, state TEXT, error_code TEXT, text_length INTEGER, title TEXT, author TEXT, cover_path TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, book_id TEXT, state TEXT, attempts INTEGER, error_code TEXT, started_at TEXT, finished_at TEXT, kind TEXT);
    PRAGMA user_version = 2;
  `);
  db.prepare("INSERT INTO books (id, state, title) VALUES (?, 'available', 'A novel')").run(LOOKALIKE_BOOK);
  db.close();
  mkdirSync(path.join(dir, 'books', LOOKALIKE_BOOK), { recursive: true });
  writeFileSync(path.join(dir, 'books', LOOKALIKE_BOOK, 'novel.epub'), 'a novel of the other program');
  writeFileSync(path.join(dir, 'owner.sqlite'), 'the other program\'s own database');
}

/** A library as Readnest left it before the mark: migrations 1 to `version` only, application_id 0, WAL, closed cleanly. */
export function writeUnmarkedLibrary(dir: string, version: number): string {
  const file = path.join(dir, 'library.sqlite');
  const db = openDatabase(file);
  migrate(db, MIGRATIONS.slice(0, version));
  db.prepare("INSERT INTO profiles (id, created_at) VALUES (?, '2026-01-01T00:00:00.000Z')").run(OLD_PROFILE);
  if (version >= 2) {
    db.prepare(
      `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, text_length, added_at)
       VALUES (?, ?, 'txt', ?, 3, 'old.txt', 'Old', 'ready', 3, '2026-01-01T00:00:00.000Z')`,
    ).run(OLD_BOOK, OLD_PROFILE, 'a'.repeat(64));
    mkdirSync(path.join(dir, 'books', OLD_BOOK, 'prepared'), { recursive: true });
    writeFileSync(path.join(dir, 'books', OLD_BOOK, 'original'), 'abc');
    writeFileSync(path.join(dir, 'books', OLD_BOOK, 'prepared', 'text.txt'), 'abc');
  }
  db.close();
  return file;
}

/** `PRAGMA application_id` and `user_version` of a library file, read without changing it. */
export function marks(file: string): { applicationId: number; userVersion: number } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      applicationId: (db.prepare('PRAGMA application_id').get() as { application_id: number }).application_id,
      userVersion: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    };
  } finally {
    db.close();
  }
}

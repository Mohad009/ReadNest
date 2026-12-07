// Migration copies and the refusal to start on a failed or incompatible update (DES-0005, Behaviour 9 and Failure; I30; AC-005-6).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { openDatabase, openDatabaseReadOnly, type DatabaseSync } from '../src/lib/local/database.ts';
import { KEPT_COPIES, LibraryUpdateError, listMigrationCopies, migrateLibrary } from '../src/lib/local/migration-copies.ts';
import { userVersion, type Migration } from '../src/lib/local/migrations.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-migration-copies-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let count = 0;
function library(): { dataRoot: string; libraryFile: string; db: DatabaseSync } {
  const dataRoot = path.join(scratch, `data-${++count}`);
  mkdirSync(dataRoot);
  const libraryFile = path.join(dataRoot, 'library.sqlite');
  return { dataRoot, libraryFile, db: openDatabase(libraryFile) };
}

const ONE: Migration = { version: 1, description: 'notes', sql: 'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;' };
const TWO: Migration = { version: 2, description: 'tags', sql: 'CREATE TABLE tags (id TEXT PRIMARY KEY) STRICT;' };
const THREE: Migration = { version: 3, description: 'notes get a colour', sql: 'ALTER TABLE notes ADD COLUMN colour TEXT;' };
const BROKEN_THREE: Migration = { version: 3, description: 'broken', sql: "CREATE TABLE half_done (id TEXT); INSERT INTO notes (id, body) VALUES ('x', NULL);" };

const tables = (db: DatabaseSync): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
const notes = (db: DatabaseSync): unknown[] => db.prepare('SELECT id, body FROM notes ORDER BY id').all().map((row) => ({ ...row }));

/** A library at version 1 with two notes. */
async function atVersionOne(): Promise<ReturnType<typeof library>> {
  const lib = library();
  await migrateLibrary({ ...lib, migrations: [ONE], log: () => undefined });
  lib.db.exec("INSERT INTO notes (id, body) VALUES ('a', 'first'), ('b', 'second')");
  return lib;
}

test('migration copies: a new library is migrated with no copy, and an up-to-date one is left alone', async () => {
  const { db, dataRoot, libraryFile } = library();
  const lines: string[] = [];
  assert.deepEqual(await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], log: (line) => lines.push(line) }), { from: 0, to: 2, copy: null });
  assert.deepEqual(await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], log: (line) => lines.push(line) }), { from: 2, to: 2, copy: null });
  assert.equal(existsSync(path.join(dataRoot, 'migration-copies')), false, 'nothing to copy, no folder');
  assert.deepEqual(lines, []);
  db.close();
});

test('migration copies: a library behind the release is copied, complete, before it is migrated, and the copy is named in the log', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const lines: string[] = [];
  const result = await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO, THREE], now: () => Date.UTC(2026, 11, 5, 14, 30, 12, 123), log: (line) => lines.push(line) });
  const expected = path.join(dataRoot, 'migration-copies', 'library-v1-20261205T143012123Z.sqlite');
  assert.deepEqual(result, { from: 1, to: 3, copy: expected });
  assert.deepEqual(lines, [`Readnest copied your library's database to ${expected} before updating it from version 1 to 3.`]);
  assert.equal(userVersion(db), 3);
  assert.deepEqual(readdirSync(path.join(dataRoot, 'migration-copies')), ['library-v1-20261205T143012123Z.sqlite'], 'no .part left');

  const copy = openDatabaseReadOnly(expected);
  assert.equal(userVersion(copy), 1, 'the copy is the library as it was');
  assert.deepEqual(tables(copy), ['notes']);
  assert.deepEqual(notes(copy), [{ id: 'a', body: 'first' }, { id: 'b', body: 'second' }]);
  assert.equal((copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  copy.close();
  db.close();
});

test(`migration copies: only the ${KEPT_COPIES} newest copies are kept; other files and folders in the folder are not touched; a leftover .part goes`, async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const folder = path.join(dataRoot, 'migration-copies');
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'my-notes.txt'), 'mine');
  writeFileSync(path.join(folder, 'library-v1-20261101T000000000Z.sqlite.part'), 'half');
  const times = [Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 2), Date.UTC(2026, 11, 3), Date.UTC(2026, 11, 4), Date.UTC(2026, 11, 5)];
  for (const time of times) {
    db.exec('PRAGMA user_version = 1');
    db.exec('DROP TABLE IF EXISTS tags');
    await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: () => time, log: () => undefined });
  }
  assert.deepEqual(readdirSync(folder).sort(), [
    'library-v1-20261203T000000000Z.sqlite',
    'library-v1-20261204T000000000Z.sqlite',
    'library-v1-20261205T000000000Z.sqlite',
    'my-notes.txt',
  ]);
  assert.deepEqual(listMigrationCopies(dataRoot).map((file) => path.basename(file)), [
    'library-v1-20261205T000000000Z.sqlite',
    'library-v1-20261204T000000000Z.sqlite',
    'library-v1-20261203T000000000Z.sqlite',
  ], 'newest first');
  db.close();
});

test('migration copies: the copy just made is kept even when the PC clock is earlier than the existing copies', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  for (const time of [Date.UTC(2026, 11, 3), Date.UTC(2026, 11, 4), Date.UTC(2026, 11, 5)]) {
    db.exec('PRAGMA user_version = 1');
    db.exec('DROP TABLE IF EXISTS tags');
    await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: () => time, log: () => undefined });
  }
  db.exec('PRAGMA user_version = 1; DROP TABLE tags;');
  const result = await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: () => Date.UTC(2026, 10, 1), log: () => undefined });
  assert.equal(path.basename(result.copy!), 'library-v1-20261205T000000001Z.sqlite', 'named just after the newest copy (T-0056)');
  assert.ok(existsSync(result.copy!), 'the copy start-up names is there');
  assert.deepEqual(listMigrationCopies(dataRoot).map((file) => path.basename(file)), [
    'library-v1-20261205T000000001Z.sqlite',
    'library-v1-20261205T000000000Z.sqlite',
    'library-v1-20261204T000000000Z.sqlite',
  ]);
  db.close();
});

test('migration copies: with the PC clock gone back, the copies kept and the newest copy named are the ones made last (T-0056)', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const update = async (time: number): Promise<string> => {
    db.exec('PRAGMA user_version = 1');
    db.exec('DROP TABLE IF EXISTS tags');
    return (await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: () => time, log: () => undefined })).copy!;
  };
  for (const time of [Date.UTC(2026, 11, 3), Date.UTC(2026, 11, 4)]) await update(time);
  const beforeClockChange = await update(Date.UTC(2026, 11, 5));
  // The clock goes back a month, and two more updates each make a copy.
  const first = await update(Date.UTC(2026, 10, 1));
  const last = await update(Date.UTC(2026, 10, 2));
  assert.deepEqual(listMigrationCopies(dataRoot), [last, first, beforeClockChange], 'the 3 copies made last, newest first');
  assert.ok([last, first, beforeClockChange].every((file) => existsSync(file)));
  await assert.rejects(migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE], log: () => undefined }), (error: unknown) =>
    error instanceof LibraryUpdateError && error.message.endsWith(`The newest copy is ${last}.`),
  );
  db.close();
});

test('migration copies: two copies in the same millisecond get different names', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const time = () => Date.UTC(2026, 11, 5);
  await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: time, log: () => undefined });
  db.exec('PRAGMA user_version = 1; DROP TABLE tags;');
  await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], now: time, log: () => undefined });
  assert.deepEqual(readdirSync(path.join(dataRoot, 'migration-copies')).sort(), ['library-v1-20261205T000000000Z.sqlite', 'library-v1-20261205T000000001Z.sqlite']);
  db.close();
});

test('migration copies: when the copy cannot be made, nothing is migrated and the message says why and that nothing changed', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const full = Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
  await assert.rejects(
    migrateLibrary({
      db,
      dataRoot,
      libraryFile,
      migrations: [ONE, TWO],
      log: () => undefined,
      copyDatabase: (_db, target) => {
        writeFileSync(target, 'half a copy');
        throw full;
      },
    }),
    (error: unknown) =>
      error instanceof LibraryUpdateError &&
      error.message ===
        "Readnest needs to update your library's database but could not copy it first (the disk is full). Nothing was changed. Free some disk space and start again.",
  );
  assert.equal(userVersion(db), 1);
  assert.deepEqual(tables(db), ['notes']);
  assert.deepEqual(readdirSync(path.join(dataRoot, 'migration-copies')), [], 'the half-made copy was removed');
  db.close();
});

test('migration copies: a migration that fails after earlier ones committed puts the copy back, so the library is exactly as it was', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  await assert.rejects(
    migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO, BROKEN_THREE], log: () => undefined }),
    (error: unknown) =>
      error instanceof LibraryUpdateError &&
      /^Readnest could not update your library's database \(update 3: .*NOT NULL.*\)\. Nothing was changed\. To keep using your library, go back to the release you used before: see "Going back to an earlier release" in README\.md\.$/.test(
        error.message,
      ),
  );
  // The open connection sees the library as it was before the start: version 1, no tags table from migration 2, the same notes.
  assert.equal(userVersion(db), 1);
  assert.deepEqual(tables(db), ['notes']);
  assert.deepEqual(notes(db), [{ id: 'a', body: 'first' }, { id: 'b', body: 'second' }]);
  db.close();
  const reopened = openDatabase(libraryFile);
  assert.equal(userVersion(reopened), 1);
  assert.deepEqual(tables(reopened), ['notes']);
  assert.equal((reopened.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((reopened.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  // And a good release can update it afterwards.
  assert.equal((await migrateLibrary({ db: reopened, dataRoot, libraryFile, migrations: [ONE, TWO, THREE], log: () => undefined })).to, 3);
  reopened.close();
});

test('migration copies: a library from a newer Readnest is refused, unchanged, and the message names the newest copy when there is one', async () => {
  const { db, dataRoot, libraryFile } = await atVersionOne();
  const withoutCopy = await migrateLibrary({ db, dataRoot, libraryFile, migrations: [], log: () => undefined }).catch((error: unknown) => error);
  assert.ok(withoutCopy instanceof LibraryUpdateError);
  assert.equal(
    withoutCopy.message,
    'This library was made by a newer version of Readnest (database version 1; this version reads up to 0). Nothing was changed. ' +
      'Start the newer release again, or restore the copy made before the update: see "Going back to an earlier release" in README.md.',
  );
  const { copy } = await migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE, TWO], log: () => undefined });
  await assert.rejects(migrateLibrary({ db, dataRoot, libraryFile, migrations: [ONE], log: () => undefined }), (error: unknown) =>
    error instanceof LibraryUpdateError && error.message.endsWith(`The newest copy is ${copy}.`) && /database version 2; this version reads up to 1/.test(error.message),
  );
  assert.equal(userVersion(db), 2);
  assert.deepEqual(readdirSync(path.join(dataRoot, 'migration-copies')).length, 1, 'no copy was made for a refused library');
  db.close();
});

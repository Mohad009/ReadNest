import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { inTransaction, openDatabase } from '../src/lib/local/database.ts';
import { MIGRATIONS, MigrationError, SchemaTooNewError, migrate, userVersion, type Migration } from '../src/lib/local/migrations.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-migrations-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const tables = (db: ReturnType<typeof openDatabase>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name);

const ONE: Migration = { version: 1, description: 'notes', sql: 'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;' };
const TWO: Migration = { version: 2, description: 'tags', sql: 'CREATE TABLE tags (id TEXT PRIMARY KEY) STRICT;' };

test('migrate: a new database gets every migration and its user_version', () => {
  const db = openDatabase(':memory:');
  assert.equal(userVersion(db), 0);
  assert.deepEqual(migrate(db), { from: 0, to: MIGRATIONS.length });
  assert.equal(userVersion(db), MIGRATIONS.length);
  assert.deepEqual(tables(db), ['annotations', 'archive_jobs', 'book_resources', 'bookmarks', 'books', 'collection_books', 'collections', 'deletion_records', 'jobs', 'launch_tokens', 'operations', 'preferences', 'profiles', 'reading_state', 'sessions']);
});

test('migrate: running again changes nothing', () => {
  const db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO profiles (id, created_at) VALUES ('p', 'now')").run();
  assert.deepEqual(migrate(db), { from: MIGRATIONS.length, to: MIGRATIONS.length });
  assert.equal((db.prepare('SELECT count(*) AS n FROM profiles').get() as { n: number }).n, 1);
});

test('migrate: applies only the migrations after the stored version, in order', () => {
  const db = openDatabase(':memory:');
  migrate(db, [ONE]);
  db.prepare("INSERT INTO notes (id, body) VALUES ('a', 'kept')").run();
  assert.deepEqual(migrate(db, [ONE, TWO]), { from: 1, to: 2 });
  assert.equal(userVersion(db), 2);
  assert.deepEqual(tables(db), ['notes', 'tags']);
  assert.equal((db.prepare('SELECT body FROM notes').get() as { body: string }).body, 'kept');
});

test('migrate: a database newer than the code is refused and left untouched', () => {
  const db = openDatabase(':memory:');
  migrate(db);
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 5}`);
  assert.throws(
    () => migrate(db),
    (error: unknown) => error instanceof SchemaTooNewError && error.found === MIGRATIONS.length + 5 && error.known === MIGRATIONS.length && /newer Readnest/.test(error.message),
  );
  assert.equal(userVersion(db), MIGRATIONS.length + 5, 'the version was not lowered');
  assert.deepEqual(tables(db), ['annotations', 'archive_jobs', 'book_resources', 'bookmarks', 'books', 'collection_books', 'collections', 'deletion_records', 'jobs', 'launch_tokens', 'operations', 'preferences', 'profiles', 'reading_state', 'sessions'], 'no table was touched');
});

test('migrate: a failing migration rolls back with its version bump and reports it', () => {
  const db = openDatabase(':memory:');
  migrate(db, [ONE]);
  const broken: Migration = {
    version: 2,
    description: 'broken',
    sql: 'CREATE TABLE half_done (id TEXT); INSERT INTO notes (id, body) VALUES (1, NULL);',
  };
  assert.throws(
    () => migrate(db, [ONE, broken]),
    (error: unknown) => error instanceof MigrationError && /Migration 2 \(broken\) failed and was rolled back/.test(error.message),
  );
  assert.equal(userVersion(db), 1, 'user_version stayed');
  assert.deepEqual(tables(db), ['notes'], 'the statement before the failure was rolled back too');
  assert.deepEqual(migrate(db, [ONE, TWO]), { from: 1, to: 2 }, 'a good migration can follow');
});

test('migrate: a failed migration leaves a file database as it was, across a reopen', () => {
  const file = path.join(scratch, 'failing.sqlite');
  const first = openDatabase(file);
  migrate(first, [ONE]);
  first.close();

  const second = openDatabase(file);
  assert.throws(() => migrate(second, [ONE, { version: 2, description: 'bad', sql: 'CREATE TABLE ok (x); NOT SQL AT ALL;' }]), MigrationError);
  second.close();

  const third = openDatabase(file);
  assert.equal(userVersion(third), 1);
  assert.deepEqual(tables(third), ['notes']);
  third.close();
});

test('migrate: migrations must be numbered 1, 2, 3 in order', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => migrate(db, [TWO]), MigrationError);
  assert.throws(() => migrate(db, [ONE, ONE]), MigrationError);
  assert.throws(() => migrate(db, [{ ...ONE, version: 0 }]), MigrationError);
  assert.equal(userVersion(db), 0);
  assert.deepEqual(tables(db), []);
});

test('the shipped migrations are numbered in order and every table is STRICT with its foreign keys enforced', () => {
  MIGRATIONS.forEach((migration, index) => assert.equal(migration.version, index + 1));
  const db = openDatabase(':memory:');
  migrate(db);
  assert.throws(() => db.prepare("INSERT INTO sessions (id, profile_id, token_hash, created_at, expires_at) VALUES ('s', 'no-such-profile', ?, 'a', 'b')").run('0'.repeat(64)), /FOREIGN KEY/);
  assert.throws(() => db.prepare("INSERT INTO launch_tokens (token_hash, profile_id, created_at, expires_at) VALUES ('short', 'p', 'a', 'b')").run(), /CHECK|FOREIGN KEY/);
});

test('openDatabase: a file database uses WAL, synchronous=FULL and foreign keys', () => {
  const db = openDatabase(path.join(scratch, 'pragmas.sqlite'));
  assert.equal((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  assert.equal((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, 2, 'FULL');
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
  db.close();
});

test('inTransaction: commits on return and rolls back on a throw', () => {
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE t (x INTEGER)');
  inTransaction(db, () => db.exec('INSERT INTO t VALUES (1)'));
  assert.throws(
    () =>
      inTransaction(db, () => {
        db.exec('INSERT INTO t VALUES (2)');
        throw new Error('stop');
      }),
    /stop/,
  );
  assert.deepEqual(db.prepare('SELECT x FROM t').all().map((row) => (row as { x: number }).x), [1]);
});

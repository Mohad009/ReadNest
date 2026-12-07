// The books and jobs tables (DES-0001, "Data ownership"): states, the partial unique index of I3, and cascades.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, type DatabaseSync } from '../src/lib/local/database.ts';
import { migrate, userVersion } from '../src/lib/local/migrations.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function library(): DatabaseSync {
  const db = openDatabase(':memory:');
  migrate(db);
  db.prepare("INSERT INTO profiles (id, created_at) VALUES ('p1', '2026-01-01T00:00:00.000Z'), ('p2', '2026-01-01T00:00:00.000Z')").run();
  return db;
}

function addBook(db: DatabaseSync, id: string, { profile = 'p1', hash = HASH_A, state = 'validating' } = {}): void {
  db.prepare(
    `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
     VALUES (?, ?, 'txt', ?, 10, 'a.txt', 'A', ?, '2026-01-01T00:00:00.000Z')`,
  ).run(id, profile, hash, state);
}

function addJob(db: DatabaseSync, id: string, bookId: string, state = 'queued'): void {
  db.prepare("INSERT INTO jobs (id, book_id, kind, state, reserved_bytes, created_at) VALUES (?, ?, 'prepare', ?, 1048596, '2026-01-01T00:00:00.000Z')").run(id, bookId, state);
}

test('schema: migration 2 adds books and jobs on top of migration 1', () => {
  const db = library();
  assert.ok(userVersion(db) >= 2);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  assert.ok(tables.includes('books'));
  assert.ok(tables.includes('jobs'));
});

test('schema: I3, one content_hash per profile among books that are not failed, canceled or deleting', () => {
  const db = library();
  addBook(db, 'b1', { state: 'ready' });
  assert.throws(() => addBook(db, 'b2', { state: 'validating' }), /UNIQUE/, 'a second live book with the same hash');
  assert.throws(() => addBook(db, 'b3', { state: 'processing' }), /UNIQUE/);
  assert.doesNotThrow(() => addBook(db, 'b4', { state: 'deleting' }), 'a book being deleted holds no hash (DES-0004, I3)');
  assert.doesNotThrow(() => addBook(db, 'b5', { hash: HASH_B }), 'another hash');
  assert.doesNotThrow(() => addBook(db, 'b6', { profile: 'p2' }), 'another profile');
});

test('schema: failed and canceled books do not hold their content_hash', () => {
  const db = library();
  addBook(db, 'f1', { state: 'failed' });
  addBook(db, 'f2', { state: 'failed' });
  addBook(db, 'c1', { state: 'canceled' });
  assert.doesNotThrow(() => addBook(db, 'live', { state: 'validating' }));
  assert.throws(() => addBook(db, 'again', { state: 'ready' }), /UNIQUE/);
  assert.throws(() => db.prepare("UPDATE books SET state = 'validating' WHERE id = 'f1'").run(), /UNIQUE/, 'a failed book cannot be revived beside a live one');
});

test('schema: states, formats and statuses are constrained', () => {
  const db = library();
  assert.throws(() => addBook(db, 'x', { state: 'done' }), /CHECK/);
  addBook(db, 'ok');
  assert.throws(() => db.prepare("UPDATE books SET reading_status = 'abandoned' WHERE id = 'ok'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE books SET format = 'mobi' WHERE id = 'ok'").run(), /CHECK/);
  for (const format of ['epub', 'pdf', 'txt']) db.prepare('UPDATE books SET format = ? WHERE id = ?').run(format, 'ok');
  assert.throws(() => db.prepare("UPDATE books SET direction_override = 'up' WHERE id = 'ok'").run(), /CHECK/);
  assert.throws(() => db.prepare('UPDATE books SET has_cover = 2 WHERE id = ?').run('ok'), /CHECK/);
  assert.throws(() => db.prepare("UPDATE books SET content_hash = 'short' WHERE id = 'ok'").run(), /CHECK/);
  assert.throws(() => addJob(db, 'j', 'ok', 'paused'), /CHECK/);
  assert.equal((db.prepare("SELECT reading_status FROM books WHERE id = 'ok'").get() as { reading_status: string }).reading_status, 'to_read');
});

test('schema: a job needs its book, and goes with it', () => {
  const db = library();
  assert.throws(() => addJob(db, 'orphan', 'no-such-book'), /FOREIGN KEY/);
  addBook(db, 'b1');
  addJob(db, 'j1', 'b1');
  assert.equal((db.prepare("SELECT attempts FROM jobs WHERE id = 'j1'").get() as { attempts: number }).attempts, 0);
  db.prepare("DELETE FROM books WHERE id = 'b1'").run();
  assert.equal((db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n, 0);
});

test('schema: a book belongs to the profile, and goes with it', () => {
  const db = library();
  addBook(db, 'b1');
  assert.throws(() => addBook(db, 'b2', { profile: 'nobody', hash: HASH_B }), /FOREIGN KEY/);
  db.prepare("DELETE FROM profiles WHERE id = 'p1'").run();
  assert.equal((db.prepare('SELECT count(*) AS n FROM books').get() as { n: number }).n, 0);
});

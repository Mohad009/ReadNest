// inTransaction when COMMIT itself fails (carried in from T-0002's review, T-0003 task record). A deferred foreign key is
// checked at COMMIT, so a violation makes COMMIT throw while the transaction is still open. Before the fix the connection
// was left inside that transaction: every later BEGIN IMMEDIATE failed, and the failed work could still be committed by a
// later successful COMMIT.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, inTransaction, type DatabaseSync } from '../src/lib/local/database.ts';

function twoTables(): DatabaseSync {
  const db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED) STRICT;
  `);
  return db;
}

const count = (db: DatabaseSync, table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test('inTransaction: a COMMIT that fails rolls the transaction back and rethrows its error', () => {
  const db = twoTables();
  assert.throws(
    () => inTransaction(db, () => db.exec('INSERT INTO child (id, parent_id) VALUES (1, 99)')),
    /FOREIGN KEY/,
  );
  assert.equal(db.isTransaction, false, 'no transaction is left open');
  assert.equal(count(db, 'child'), 0, 'the failed work is not kept');
});

test('inTransaction: the connection is usable after a COMMIT failure, and the failed work stays out of the next commit', () => {
  const db = twoTables();
  assert.throws(() => inTransaction(db, () => db.exec('INSERT INTO child (id, parent_id) VALUES (1, 99)')), /FOREIGN KEY/);
  assert.doesNotThrow(() => inTransaction(db, () => db.exec('INSERT INTO parent (id) VALUES (7)')));
  assert.equal(count(db, 'parent'), 1);
  assert.equal(count(db, 'child'), 0);
});

test('inTransaction: a failing body still rolls back, and the body error wins over a failed rollback', () => {
  const db = twoTables();
  assert.throws(
    () =>
      inTransaction(db, () => {
        db.exec('INSERT INTO parent (id) VALUES (1)');
        throw new Error('body failed');
      }),
    /body failed/,
  );
  assert.equal(db.isTransaction, false);
  assert.equal(count(db, 'parent'), 0);
});

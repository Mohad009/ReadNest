// AC-005-6 (LOC-08; DES-0005, Behaviour 9, Data ownership "Migration copies", Failure; invariant I30): before a schema or locator
// migration the database is copied and the last 3 copies are kept; a failed or incompatible migration refuses to start, leaves the
// library untouched and prints how to roll back.
//
// A library made by this release is rewound to the version before migration 8 (its archive_jobs table dropped, user_version 7),
// which is what an M-0004 library is to this release. Each start then has one real migration to run. Left with its table, the
// rewound library makes migration 8 fail for real ("table archive_jobs already exists"): that is the injected failing migration.
// A put-back after several migrations of one run committed is covered by web/test/migration-copies.test.ts.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { removeDir, runExpectingExit, signIn, startRuntime } from './helpers/runtime.mjs';
import { fixture, importReady, sha256 } from './helpers/books.mjs';
import { BEFORE_MIGRATION_8, COPY_NAME, GOING_BACK, copies, copiesDir, dump, libraryFile, rewind, withDatabase } from './helpers/migrations.mjs';

/** A library with one ready book, made by this release, then stopped. */
async function libraryWithABook() {
  const rt = await startRuntime();
  const cookie = await signIn(rt);
  const bytes = fixture('txt/the-quiet-tide.txt');
  const book = await importReady(rt, cookie, 'the-quiet-tide.txt', bytes);
  await rt.stop({ keepData: true });
  return { dataDir: rt.dataDir, bookId: book.book_id, hash: sha256(bytes) };
}

function assertBookFileUnchanged(dataDir, bookId, hash) {
  assert.equal(sha256(readFileSync(path.join(dataDir, 'books', bookId, 'original'))), hash, 'the book file is unchanged');
}

test('AC-005-6 each start that migrates copies the database first, keeps the 3 newest copies, and names the copy', async () => {
  const { dataDir, bookId, hash } = await libraryWithABook();
  try {
    const named = [];
    for (let start = 1; start <= 4; start += 1) {
      rewind(dataDir);
      const before = dump(libraryFile(dataDir));
      const rt = await startRuntime({ dataDir });
      const line = rt
        .output()
        .split('\n')
        .find((text) => text.startsWith("Readnest copied your library's database to "));
      await rt.stop({ keepData: true });
      assert.ok(line, `start ${start} logged its copy\n${rt.output()}`);
      const match = /^Readnest copied your library's database to (.+) before updating it from version 7 to (\d+)\.$/.exec(line);
      assert.ok(match, line);
      const copy = match[1];
      assert.equal(path.dirname(copy), copiesDir(dataDir));
      assert.match(path.basename(copy), COPY_NAME);
      named.push(path.basename(copy));
      // The copy is the library as it was just before the update: complete and readable.
      assert.equal(dump(copy), before, `copy ${start} equals the library before its update`);
      assert.equal(withDatabase(copy, (db) => db.prepare('PRAGMA integrity_check').get().integrity_check, { readOnly: true }), 'ok');
      assert.ok(Number(match[2]) > BEFORE_MIGRATION_8);
    }
    assert.equal(new Set(named).size, 4, 'four different copies were made');
    assert.deepEqual(copies(dataDir), named.slice(1).sort(), 'the oldest copy is gone, the 3 newest stay, nothing else is there');
    // The updated library is whole and still opens.
    const rt = await startRuntime({ dataDir });
    await rt.stop({ keepData: true });
    assertBookFileUnchanged(dataDir, bookId, hash);
  } finally {
    removeDir(dataDir);
  }
});

test('AC-005-6 a failing migration and a library from a newer release each refuse to start, change nothing, and say how to go back', async () => {
  const { dataDir, bookId, hash } = await libraryWithABook();
  try {
    // The injected failing migration: migration 8 meets a table it is about to make.
    rewind(dataDir, { keepTable: true });
    const before = dump(libraryFile(dataDir));
    // On Windows the helper's stop ends the earlier runtime at once (no clean stop), so its runtime.json may still be there.
    const runtimeFile = path.join(dataDir, 'runtime.json');
    const runtimeBefore = existsSync(runtimeFile) ? readFileSync(runtimeFile, 'utf8') : null;
    const failed = await runExpectingExit({ dataDir });
    assert.notEqual(failed.code, 0, failed.text);
    assert.ok(
      failed.lines.includes(
        "Readnest could not start: Readnest could not update your library's database (update 8: table archive_jobs already exists). Nothing was changed. " +
          `To keep using your library, go back to the release you used before: ${GOING_BACK}`,
      ),
      failed.text,
    );
    assert.equal(dump(libraryFile(dataDir)), before, 'the library is untouched');
    assertBookFileUnchanged(dataDir, bookId, hash);
    assert.equal(copies(dataDir).length, 1, 'the copy made before the update is there');
    const lockFile = path.join(dataDir, 'owner.lock');
    assert.equal(existsSync(lockFile), false, `the lock was released (it holds ${existsSync(lockFile) ? JSON.stringify(readFileSync(lockFile, 'utf8')) : 'nothing'})\n${failed.text}`);
    assert.equal(existsSync(runtimeFile) ? readFileSync(runtimeFile, 'utf8') : null, runtimeBefore, 'the refused start wrote no runtime.json');
    const newest = path.join(copiesDir(dataDir), copies(dataDir)[0]);

    // A library made by a newer Readnest.
    withDatabase(libraryFile(dataDir), (db) => db.exec('PRAGMA user_version = 99'));
    const newer = dump(libraryFile(dataDir));
    const refused = await runExpectingExit({ dataDir });
    assert.notEqual(refused.code, 0, refused.text);
    const known = Number(/this version reads up to (\d+)\)/.exec(refused.text)?.[1]);
    assert.ok(known > BEFORE_MIGRATION_8, refused.text);
    assert.ok(
      refused.lines.includes(
        `Readnest could not start: This library was made by a newer version of Readnest (database version 99; this version reads up to ${known}). Nothing was changed. ` +
          `Start the newer release again, or restore the copy made before the update: ${GOING_BACK.slice(0, -1)}. The newest copy is ${newest}.`,
      ),
      refused.text,
    );
    assert.equal(dump(libraryFile(dataDir)), newer, 'the newer library is untouched');
    assert.equal(copies(dataDir).length, 1, 'no copy is made of a library this release cannot read');
    assertBookFileUnchanged(dataDir, bookId, hash);
  } finally {
    removeDir(dataDir);
  }
});

// A folder Readnest may not write to is how a failed copy is made here; Windows has no such mode bits, and root ignores them.
const canDenyWrites = process.platform !== 'win32' && process.getuid?.() !== 0;

test('AC-005-6 when the copy cannot be made, Readnest does not migrate or start, and says why', { skip: !canDenyWrites && 'needs POSIX permissions and a non-root user' }, async () => {
  const { dataDir, bookId, hash } = await libraryWithABook();
  try {
    // One update first, so the folder exists; then the library is rewound again and the folder made read-only.
    rewind(dataDir);
    const first = await startRuntime({ dataDir });
    await first.stop({ keepData: true });
    rewind(dataDir);
    const before = dump(libraryFile(dataDir));
    chmodSync(copiesDir(dataDir), 0o555);
    try {
      const result = await runExpectingExit({ dataDir });
      assert.notEqual(result.code, 0, result.text);
      assert.ok(
        result.lines.includes(
          "Readnest could not start: Readnest needs to update your library's database but could not copy it first (Readnest may not write to the migration-copies folder). " +
            'Nothing was changed. Free some disk space and start again.',
        ),
        result.text,
      );
    } finally {
      chmodSync(copiesDir(dataDir), 0o755);
    }
    assert.equal(dump(libraryFile(dataDir)), before, 'the library is untouched: still at version 7, without archive_jobs');
    assert.equal(copies(dataDir).length, 1, 'only the copy from the start before');
    assertBookFileUnchanged(dataDir, bookId, hash);
  } finally {
    removeDir(dataDir);
  }
});

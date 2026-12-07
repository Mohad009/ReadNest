// Start-up never deletes or adopts what Readnest did not create (R-0001/F1; DES-0001, "Data folder" and "Recovery"; AC-001-2).
// A folder of other people's files, or a library.sqlite Readnest did not make, is refused before anything is touched. A library
// Readnest made before it marked its database is still adopted and gets the mark. Reconcile removes only Readnest's own leftovers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openMemoryDatabase } from '../src/lib/local/database.ts';
import { reconcile } from '../src/lib/local/jobs.ts';
import { MIGRATIONS, migrate } from '../src/lib/local/migrations.ts';
import { DataFolderError } from '../src/lib/local/paths.ts';
import { startRuntime, type App, type Runtime } from '../src/lib/local/runtime.ts';
import {
  LOOKALIKE_BOOK,
  OLD_BOOK,
  READNEST_APPLICATION_ID,
  fillWithOtherFiles,
  marks,
  snapshot,
  writeForeignLibrary,
  writeLookalikeLibrary,
  writeLookalikeWithBook,
  writeUnmarkedLibrary,
} from './helpers/data-folder.ts';
import { bookRow } from './helpers/library.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-data-folder-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const dataDir = (name: string): string => mkdtempSync(path.join(scratch, `${name}-`));
const createApp = async (): Promise<App> => ({ handle: (_req, res) => void res.end() });
const startIn = (dir: string): Promise<Runtime> => startRuntime({ env: { READNEST_PORT: '0', READNEST_DATA_DIR: dir }, createApp });

/** Starts on `dir` and stops again at once; resolves to the start-up error, or null when the start went through. */
async function startError(dir: string): Promise<unknown> {
  let runtime: Runtime | undefined;
  try {
    runtime = await startIn(dir);
    return null;
  } catch (error) {
    return error;
  } finally {
    await runtime?.stop(); // a start that should have been refused must not leave a server running
  }
}

function assertRefused(error: unknown, dir: string, reason: RegExp): void {
  assert.ok(error instanceof DataFolderError, `a data-folder refusal, not ${String(error)}`);
  assert.match(error.message, reason);
  assert.ok(error.message.includes(dir), 'names the folder');
  assert.match(error.message, /new empty folder/);
  assert.match(error.message, /READNEST_DATA_DIR/);
  assert.ok(!/[\r\n]/.test(error.message), 'one line');
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('data folder: a folder of other files is refused, and every file in it is left as it was', async () => {
  const dir = dataDir('filled');
  fillWithOtherFiles(dir); // work\project\notes.txt, books\my-novel.epub, staging\draft.txt, other\keep.txt
  const before = snapshot(dir);
  assert.equal(Object.keys(before).length, 9, "four folders, four files and one subfolder");
  assertRefused(await startError(dir), dir, /not empty/);
  assert.deepEqual(snapshot(dir), before, 'nothing removed, changed or added: no library, no lock, no runtime.json');
});

test('data folder: any other content makes the folder not empty, even a lone file or an empty folder', async () => {
  const lone = dataDir('lone');
  writeFileSync(path.join(lone, 'readme.txt'), 'x');
  const empty = dataDir('empty-subfolder');
  mkdirSync(path.join(empty, 'work'));
  for (const dir of [lone, empty]) {
    const before = snapshot(dir);
    assertRefused(await startError(dir), dir, /not empty/);
    assert.deepEqual(snapshot(dir), before);
  }
});

const FOREIGN: [string, (dir: string) => void][] = [
  ['a database of some other program', (dir) => writeForeignLibrary(path.join(dir, 'library.sqlite'))],
  ['a database of some other program in WAL mode', (dir) => writeForeignLibrary(path.join(dir, 'library.sqlite'), { wal: true })],
  ['a database of some other program at user_version 2', (dir) => writeForeignLibrary(path.join(dir, 'library.sqlite'), { userVersion: 2 })],
  ['a database of some other program at a user_version newer than Readnest knows', (dir) => writeForeignLibrary(path.join(dir, 'library.sqlite'), { userVersion: MIGRATIONS.length + 5 })],
  ['a file that is not a database', (dir) => writeFileSync(path.join(dir, 'library.sqlite'), 'this is a text file, not a library. '.repeat(50))],
  [
    'Readnest-looking tables with a table of someone else beside them',
    (dir) => {
      const file = writeUnmarkedLibrary(dir, 3);
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE notes (body TEXT)');
      db.close();
    },
  ],
  [
    'Readnest-looking tables with a view of someone else',
    (dir) => {
      const file = writeUnmarkedLibrary(dir, 3);
      const db = new DatabaseSync(file);
      db.exec('CREATE VIEW mine AS SELECT id FROM profiles');
      db.close();
    },
  ],
  [
    'Readnest-looking tables at a user_version whose tables they are not',
    (dir) => {
      const file = writeUnmarkedLibrary(dir, 3);
      const db = new DatabaseSync(file);
      db.exec('PRAGMA user_version = 2'); // tables of version 3 under a version-2 label
      db.close();
    },
  ],
  // The next ones carry Readnest's table names, so a check of names alone adopts them (R-0001's review of T-0007, F1).
  ['the table names of Readnest with columns of another program (user_version 2)', (dir) => writeLookalikeLibrary(path.join(dir, 'library.sqlite'))],
  ['the table names and columns of Readnest with more of another program, a book and its file beside it (user_version 2)', (dir) => writeLookalikeWithBook(dir)],
  [
    'the tables of Readnest with an index of someone else',
    (dir) => {
      const db = new DatabaseSync(writeUnmarkedLibrary(dir, 3));
      db.exec('CREATE INDEX profiles_created ON profiles (created_at)');
      db.close();
    },
  ],
  [
    'the tables of Readnest with a column of someone else',
    (dir) => {
      const db = new DatabaseSync(writeUnmarkedLibrary(dir, 3));
      db.exec('ALTER TABLE profiles ADD COLUMN nickname TEXT');
      db.close();
    },
  ],
  [
    'the tables of Readnest with one of its indexes missing',
    (dir) => {
      const db = new DatabaseSync(writeUnmarkedLibrary(dir, 3));
      db.exec('DROP INDEX jobs_book');
      db.close();
    },
  ],
  [
    'the tables of Readnest with a table whose name only starts like an internal table of SQLite',
    (dir) => {
      const db = new DatabaseSync(writeUnmarkedLibrary(dir, 3));
      db.exec('CREATE TABLE sqlitenotes (body TEXT)');
      db.close();
    },
  ],
];

for (const [what, make] of FOREIGN) {
  test(`data folder: ${what} as library.sqlite is refused and left exactly as it was`, async () => {
    const dir = dataDir('foreign');
    make(dir);
    const before = snapshot(dir);
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.join(' '));
    let error: unknown;
    try {
      error = await startError(dir);
    } finally {
      console.error = original;
    }
    assertRefused(error, dir, /library\.sqlite/);
    assert.deepEqual(snapshot(dir), before, 'same files, same bytes, nothing deleted: no lock, no -wal or -shm, no migration');
    assert.deepEqual(lines.filter((line) => /removed/i.test(line)), [], 'reconcile removed nothing');
  });
}

test("a lookalike library's book file is still there after the refused start (R-0001's review of T-0007, F1)", async () => {
  const dir = dataDir('lookalike-book');
  writeLookalikeWithBook(dir);
  assertRefused(await startError(dir), dir, /library\.sqlite/);
  assert.equal(existsSync(path.join(dir, 'books', LOOKALIKE_BOOK, 'novel.epub')), true, 'novel.epub is kept');
  assert.equal(existsSync(path.join(dir, 'owner.sqlite')), true, 'owner.sqlite is kept');
  assert.deepEqual(marks(path.join(dir, 'library.sqlite')), { applicationId: 0, userVersion: 2 }, 'not migrated, not marked');
});

test('data folder: a foreign library.sqlite is refused even when the folder has Readnest-looking folders around it', async () => {
  const dir = dataDir('foreign-and-folders');
  writeForeignLibrary(path.join(dir, 'library.sqlite'));
  fillWithOtherFiles(dir);
  const before = snapshot(dir);
  assertRefused(await startError(dir), dir, /library\.sqlite/);
  assert.deepEqual(snapshot(dir), before);
});

test('data folder: a new empty folder is used, and its library carries the Readnest mark', async () => {
  const dir = dataDir('fresh');
  const runtime = await startIn(dir);
  await runtime.stop();
  assert.deepEqual(marks(path.join(dir, 'library.sqlite')), { applicationId: READNEST_APPLICATION_ID, userVersion: MIGRATIONS.length });
  const again = await startIn(dir); // and a marked library is adopted on the next start
  await again.stop();
});

test('data folder: a folder holding only an owner.lock and a runtime.json is still empty, and so is an empty library.sqlite', async () => {
  const left = dataDir('left-behind');
  writeFileSync(path.join(left, 'owner.lock'), '2147483646');
  writeFileSync(path.join(left, 'runtime.json'), '{"stale":true}');
  const blank = dataDir('blank-library');
  writeFileSync(path.join(blank, 'library.sqlite'), '');
  for (const dir of [left, blank]) {
    assert.equal(await startError(dir), null, dir);
    assert.deepEqual(marks(path.join(dir, 'library.sqlite')).applicationId, READNEST_APPLICATION_ID);
  }
});

for (const version of [1, 2, 3]) {
  test(`data folder: a library Readnest made before the mark (user_version ${version}) is adopted, keeps its books and gets the mark`, async () => {
    const dir = dataDir(`unmarked-${version}`);
    const file = writeUnmarkedLibrary(dir, version);
    writeFileSync(path.join(dir, 'notes.txt'), 'the owner kept a note here');
    assert.deepEqual(marks(file), { applicationId: 0, userVersion: version });
    const before = snapshot(dir);

    const runtime = await startIn(dir);
    try {
      if (version >= 2) assert.equal(bookRow(runtime.db, OLD_BOOK)?.state, 'ready');
    } finally {
      await runtime.stop();
    }
    assert.deepEqual(marks(file), { applicationId: READNEST_APPLICATION_ID, userVersion: MIGRATIONS.length });
    const after = snapshot(dir);
    for (const [name, kind] of Object.entries(before)) {
      if (name.startsWith('library.sqlite')) continue;
      assert.equal(after[name], kind, `${name} is as it was`);
    }
    assert.equal(existsSync(path.join(dir, 'notes.txt')), true);
  });
}

/**
 * What a library made before the mark is checked against (data-folder.ts): every table, index, view and trigger that migrations 1 to
 * `version` make, as type, name, table and CREATE text, in order, as one SHA-256. These three are on users' disks, so the digests
 * are pinned: the same ones come out of the migrations as they were at the revisions that first made each version (1009013,
 * 86d43e2, a03ec73). An edit to migrations 1 to 3, even to a comment or a space inside a statement, changes one of them, and
 * then every library made before the mark would be refused as foreign. Add a new migration instead; never edit these.
 */
const PRE_MARK_SCHEMA_SHA256 = [
  ['e3cf1aea685ca0fb71e097795986104a8997a1e3eecfaab6e7d078629e237ce5', 5],
  ['9e4ed1a45bb8d485499e5d2ca0ebd92c872e98eb2fadd0e15352f227c935ed64', 11],
  ['570f7b915343b59c51da09caa86a0ea78f137594ac0b887df5890460500749aa', 13],
] as const;

for (const [index, [digest, objects]] of PRE_MARK_SCHEMA_SHA256.entries()) {
  const version = index + 1;
  test(`migrations 1 to ${version} make the same schema as ever: their CREATE text is pinned, because it decides whether an older library is adopted`, () => {
    const db = openMemoryDatabase();
    try {
      for (const migration of MIGRATIONS.slice(0, version)) db.exec(migration.sql);
      const rows = (db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all() as { type: string; name: string; tbl_name: string; sql: string | null }[]).filter(
        (row) => !row.name.startsWith('sqlite_'),
      );
      assert.equal(rows.length, objects, 'tables, indexes, views and triggers');
      const actual = createHash('sha256').update(JSON.stringify(rows.map((row) => [row.type, row.name, row.tbl_name, row.sql]))).digest('hex');
      assert.equal(
        actual,
        digest,
        `the schema of migrations 1 to ${version} changed: a library Readnest made before it marked its database would no longer be adopted. Do not edit migrations 1 to 3; add a new migration.`,
      );
    } finally {
      db.close();
    }
  });
}

test("reconcile at start-up removes Readnest's own leftovers, logs each, and leaves every other entry alone", async () => {
  const dir = dataDir('leftovers');
  writeUnmarkedLibrary(dir, 3);
  const [stagedJob, workedJob, halfBook] = [uuid(1), uuid(2), uuid(3)];
  for (const own of [`staging/${stagedJob}/original`, `work/${workedJob}/partial`, `books/${halfBook}/prepared/text.txt`]) {
    mkdirSync(path.dirname(path.join(dir, own)), { recursive: true });
    writeFileSync(path.join(dir, own), 'leftover');
  }
  const others = ['staging/draft.txt', 'work/project/notes.txt', 'books/my-novel.epub', 'other/keep.txt'];
  for (const other of others) {
    mkdirSync(path.dirname(path.join(dir, other)), { recursive: true });
    writeFileSync(path.join(dir, other), 'not Readnest\'s');
  }

  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    const runtime = await startIn(dir);
    await runtime.stop();
  } finally {
    console.error = original;
  }

  for (const own of [`staging/${stagedJob}`, `work/${workedJob}`, `books/${halfBook}`]) {
    assert.equal(existsSync(path.join(dir, own)), false, `${own} is removed`);
    assert.ok(
      lines.some((line) => line.includes(own)),
      `${own} is logged to stderr: ${lines.join(' | ')}`,
    );
  }
  for (const other of others) assert.equal(existsSync(path.join(dir, other)), true, `${other} is still there`);
  assert.equal(existsSync(path.join(dir, 'books', OLD_BOOK, 'original')), true, 'the ready book is untouched');
});

// ---- the storage folders are Readnest's own, not links (R-0001's review of T-0007, F2) ----------------------------------------

/** A folder outside the data folder that holds one UUID-named folder with a file in it: what reconcile would delete if it followed a link. */
function outsideFolder(name: string): { folder: string; keep: string } {
  const folder = dataDir(`outside-${name}`);
  const keep = path.join(folder, uuid(9), 'keep.txt');
  mkdirSync(path.dirname(keep));
  writeFileSync(keep, 'not Readnest\'s');
  return { folder, keep };
}

for (const storage of ['staging', 'work', 'books']) {
  test(`data folder: a junction at ${storage}/ is refused, and the folder it points to is left as it is`, async () => {
    const dir = dataDir(`junction-${storage}`);
    await (await startIn(dir)).stop(); // a folder Readnest made and marked
    const { folder, keep } = outsideFolder(storage);
    rmSync(path.join(dir, storage), { recursive: true });
    symlinkSync(folder, path.join(dir, storage), 'junction');
    const before = snapshot(folder);

    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.join(' '));
    let error: unknown;
    try {
      error = await startError(dir);
    } finally {
      console.error = original;
    }
    try {
      assertRefused(error, dir, new RegExp(`${storage}.*(link|junction)`, 'i'));
      assert.equal(existsSync(keep), true, 'what the junction points to is not deleted');
      assert.deepEqual(snapshot(folder), before);
      assert.deepEqual(lines.filter((line) => /removed/i.test(line)), [], 'reconcile removed nothing');
    } finally {
      rmSync(path.join(dir, storage), { force: true }); // the link itself; never what it points to
    }
  });
}

test('data folder: a file where a storage folder belongs is refused too', async () => {
  const dir = dataDir('file-for-folder');
  await (await startIn(dir)).stop();
  rmSync(path.join(dir, 'books'), { recursive: true });
  writeFileSync(path.join(dir, 'books'), 'not a folder');
  assertRefused(await startError(dir), dir, /books/);
  assert.equal(readFileSync(path.join(dir, 'books'), 'utf8'), 'not a folder');
});

test('reconcile: a storage folder that has become a junction is not swept, whatever start-up checked before', async () => {
  const dir = dataDir('reconcile-junction');
  const db = openMemoryDatabase();
  migrate(db);
  for (const storage of ['staging', 'books']) mkdirSync(path.join(dir, storage));
  const { folder, keep } = outsideFolder('reconcile');
  symlinkSync(folder, path.join(dir, 'work'), 'junction');
  try {
    await assert.rejects(reconcile({ db, dataRoot: dir }), DataFolderError);
    assert.equal(existsSync(keep), true, 'what the junction points to is not deleted');
  } finally {
    rmSync(path.join(dir, 'work'), { force: true });
    db.close();
  }
});

// Storage locations (DES-0001, "Data folder": every storage path is built from internal IDs under the root). Carried in from
// T-0002's review: a route that reaches storage selects it by a parsed UUID and storagePath(), and never relies on the gate's
// check for dot segments, so the helpers themselves refuse anything that is not a canonical UUID.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { parseId } from '../src/lib/local/ids.ts';
import { bookDir, bookOriginal, ensureStorageFolders, preparedDir, preparedManifest, preparedText, removeTree, stagedOriginal, stagingDir, workDir } from '../src/lib/local/storage.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-storage-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const ID = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const root = path.join(scratch, 'root');

test('storage: the layout of DES-0001 under the data folder', () => {
  assert.equal(stagingDir(root, ID), path.join(root, 'staging', ID));
  assert.equal(stagedOriginal(root, ID), path.join(root, 'staging', ID, 'original'));
  assert.equal(workDir(root, ID), path.join(root, 'work', ID));
  assert.equal(bookDir(root, ID), path.join(root, 'books', ID));
  assert.equal(bookOriginal(root, ID), path.join(root, 'books', ID, 'original'));
  assert.equal(preparedDir(root, ID), path.join(root, 'books', ID, 'prepared'));
  assert.equal(preparedText(root, ID), path.join(root, 'books', ID, 'prepared', 'text.txt'));
  assert.equal(preparedManifest(root, ID), path.join(root, 'books', ID, 'prepared', 'manifest.json'));
});

test('storage: anything but a canonical UUID is refused, before a path exists', () => {
  const hostile = ['', '.', '..', '../..', '..\\..\\x', ID.toUpperCase(), ` ${ID}`, `${ID}\0`, `${ID}/..`, `${ID}\\..`, `${ID}.`, 'C:\\x', '\\\\server\\share', 'original', 'library.sqlite', ID.replaceAll('-', ''), `${ID}:stream`];
  for (const id of hostile) {
    for (const build of [stagingDir, stagedOriginal, workDir, bookDir, bookOriginal, preparedDir, preparedText, preparedManifest]) {
      assert.throws(() => build(root, id), /internal ID/, `${build.name}(${JSON.stringify(id)})`);
    }
  }
});

test('storage: parseId is the gate for a client-supplied ID, and its answer is what the builders accept', () => {
  assert.equal(parseId(ID), ID);
  assert.equal(parseId(ID.toUpperCase()), ID);
  assert.ok(bookDir(root, parseId(ID.toUpperCase())!).endsWith(ID));
  assert.equal(parseId('..'), null);
});

test('storage: ensureStorageFolders makes staging, work and books, and is safe to repeat', () => {
  const data = path.join(scratch, 'ensure');
  mkdirSync(data);
  ensureStorageFolders(data);
  ensureStorageFolders(data);
  for (const folder of ['staging', 'work', 'books']) assert.ok(existsSync(path.join(data, folder)), folder);
});

test('storage: removeTree deletes a tree and ignores a missing path, and leaves other folders alone', () => {
  const outside = path.join(scratch, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const tree = path.join(scratch, 'tree');
  mkdirSync(path.join(tree, 'a', 'b'), { recursive: true });
  writeFileSync(path.join(tree, 'a', 'b', 'file'), 'x');
  return removeTree(tree)
    .then(() => assert.equal(existsSync(tree), false))
    .then(() => removeTree(tree))
    .then(() => assert.ok(existsSync(path.join(outside, 'keep.txt'))));
});

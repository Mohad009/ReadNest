import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { WINDOWS_ONLY } from './helpers/data-folder.ts';
import {
  DataFolderError,
  assertNoLinks,
  checkDataPathString,
  inspectDataRoot,
  prepareDataRoot,
  resolveDataRoot,
  storagePath,
} from '../src/lib/local/paths.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-paths-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const refused = (value: string, platform: NodeJS.Platform = 'win32') => () => checkDataPathString(value, platform);
const isRefusal = (pattern: RegExp) => (error: unknown) => error instanceof DataFolderError && pattern.test(error.message) && !/[\r\n]/.test(error.message);

test('data path: UNC and device paths are refused', () => {
  for (const value of ['\\\\server\\share\\readnest', '\\\\localhost\\c$\\readnest', '\\\\?\\UNC\\server\\share\\x', '\\\\?\\C:\\readnest', '\\\\.\\C:\\readnest', '//server/share/readnest', '/\\server\\share']) {
    assert.throws(refused(value), isRefusal(/network \(UNC\) or device path/), value);
  }
});

test('data path: relative and drive-relative paths are refused', () => {
  for (const value of ['readnest', '.\\readnest', '..\\readnest', 'C:readnest', '\\readnest', '/readnest', 'C']) {
    assert.throws(refused(value), isRefusal(/not an absolute path|UNC/), value);
  }
  assert.throws(refused(''), isRefusal(/empty/));
});

test('data path: a colon after the drive letter (an alternate data stream) is refused', () => {
  for (const value of ['C:\\data:stream', 'C:\\data\\file.txt:hidden', 'C:\\data:stream:$DATA', 'C:\\da:ta\\x']) {
    assert.throws(refused(value), isRefusal(/alternate data stream/), value);
  }
});

test('data path: traversal segments are refused, not resolved', () => {
  for (const value of ['C:\\data\\..\\other', 'C:\\data\\..', 'C:\\..\\data', 'C:/data/../other', 'C:\\data\\.\\x']) {
    assert.throws(refused(value), isRefusal(/"\." or "\.\." segment/), value);
  }
});

test('data path: reserved device names, trailing dots and spaces, forbidden characters and control characters are refused', () => {
  for (const value of ['C:\\data\\CON', 'C:\\data\\nul.txt', 'C:\\data\\Com1', 'C:\\LPT9\\x', 'C:\\data\\aux.d\\x']) {
    assert.throws(refused(value), isRefusal(/reserved device name/), value);
  }
  for (const value of ['C:\\data.', 'C:\\data \\x', 'C:\\data\\x.']) assert.throws(refused(value), isRefusal(/ending in a dot or a space/), value);
  for (const value of ['C:\\da<ta', 'C:\\data\\a|b', 'C:\\data\\what?', 'C:\\data\\*', 'C:\\data\\"q"']) assert.throws(refused(value), isRefusal(/does not allow/), value);
  for (const value of ['C:\\data\u0000x', 'C:\\data\nx', 'C:\\data\u001fx']) assert.throws(refused(value), isRefusal(/control characters/));
});

test('data path: a plain absolute local path is accepted and normalised', () => {
  assert.equal(checkDataPathString('C:\\Users\\me\\Readnest', 'win32'), 'C:\\Users\\me\\Readnest');
  assert.equal(checkDataPathString('c:/Users//me/Readnest/', 'win32'), 'C:\\Users\\me\\Readnest');
  assert.equal(checkDataPathString('D:\\', 'win32'), 'D:\\');
  assert.equal(checkDataPathString('D:\\Read Nest\\data.v1', 'win32'), 'D:\\Read Nest\\data.v1');
});

test('data path: the POSIX rules refuse relative paths and traversal', () => {
  assert.equal(checkDataPathString('/home/me/readnest', 'linux'), '/home/me/readnest');
  assert.throws(refused('readnest', 'linux'), isRefusal(/not an absolute path/));
  assert.throws(refused('/home/me/../other', 'linux'), isRefusal(/"\.\." segment/));
});

test('data root: READNEST_DATA_DIR wins, then %LOCALAPPDATA%\\Readnest, otherwise a clear refusal', () => {
  assert.equal(resolveDataRoot({ READNEST_DATA_DIR: 'D:\\mine', LOCALAPPDATA: 'C:\\L' }), 'D:\\mine');
  assert.equal(resolveDataRoot({ READNEST_DATA_DIR: '', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }), 'C:\\Users\\me\\AppData\\Local\\Readnest');
  assert.equal(resolveDataRoot({ LOCALAPPDATA: 'C:\\L\\' }), 'C:\\L\\Readnest');
  assert.throws(() => resolveDataRoot({}), isRefusal(/LOCALAPPDATA is not set/));
});

test('data root: a junction or symbolic link, as the root or anywhere above it, is refused', () => {
  const real = path.join(scratch, 'real');
  mkdirSync(path.join(real, 'inner'), { recursive: true });
  const link = path.join(scratch, 'link');
  symlinkSync(real, link, 'junction');

  assert.throws(() => inspectDataRoot(link), isRefusal(/symbolic link or junction/));
  assert.throws(() => inspectDataRoot(path.join(link, 'inner')), isRefusal(/symbolic link or junction/));
  assert.throws(() => inspectDataRoot(path.join(link, 'not-created-yet', 'deeper')), isRefusal(/symbolic link or junction/));
  assert.throws(() => prepareDataRoot(path.join(link, 'new-folder')), isRefusal(/symbolic link or junction/));
  assert.throws(() => statSync(path.join(real, 'new-folder')), 'nothing was created through the junction');
});

test('data root: a file in the path is refused', () => {
  const file = path.join(scratch, 'a-file');
  writeFileSync(file, 'x');
  assert.throws(() => inspectDataRoot(file), isRefusal(/is a file, not a folder/));
  assert.throws(() => inspectDataRoot(path.join(file, 'below')), isRefusal(/is a file, not a folder/));
});

test('data root: prepareDataRoot creates a missing nested folder and accepts an existing one', () => {
  const nested = path.join(scratch, 'fresh', 'deeper', 'Readnest');
  assert.equal(prepareDataRoot(nested), nested);
  assert.ok(statSync(nested).isDirectory());
  assert.equal(prepareDataRoot(nested), nested, 'a second call on the existing folder');
  assert.doesNotThrow(() => assertNoLinks(nested, { mustExist: true }));
  assert.throws(() => assertNoLinks(path.join(scratch, 'missing'), { mustExist: true }), isRefusal(/could not be created/));
});

test('data root: unsafe values are refused before anything is created', { skip: WINDOWS_ONLY }, () => {
  assert.throws(() => prepareDataRoot('\\\\localhost\\c$\\readnest-unit'), isRefusal(/UNC/));
  assert.throws(() => prepareDataRoot('relative-readnest-unit'), isRefusal(/absolute/));
  assert.throws(() => statSync('relative-readnest-unit'));
});

test('storage paths: built from plain internal names and kept inside the root', () => {
  const root = path.join(scratch, 'store');
  const id = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
  assert.equal(storagePath(root, 'staging', id, 'original'), path.join(root, 'staging', id, 'original'));
  assert.equal(storagePath(root, 'library.sqlite'), path.join(root, 'library.sqlite'));
  for (const bad of ['..', '.', '', '../x', '..\\x', 'a/b', 'a\\b', 'C:', 'C:\\x', '\\\\server\\x', 'x:stream', '.hidden', 'name.', 'a b', 'a'.repeat(101), '%2e%2e', 'x\u0000', 'ünï']) {
    assert.throws(() => storagePath(root, 'books', bad), DataFolderError, JSON.stringify(bad));
  }
});

// The ustar writer of the backup archive (DES-0005, Data ownership: Archive format, version 1; Dependencies: Readnest's own tar code).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BLOCK_SIZE, END_OF_ARCHIVE, MAX_ENTRY_BYTES, checksumOf, entryBytes, fileEntry, fileHeader, paddingFor } from '../src/lib/local/ustar.ts';
import { readTar } from './helpers/tar.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-ustar-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const MTIME = Date.parse('2026-12-05T14:32:00.000Z');

test('ustar: a header holds the name, size, mode, time, type and magic, with a valid checksum', () => {
  const header = fileHeader('readnest-backup/manifest.json', 1234, MTIME);
  assert.equal(header.length, BLOCK_SIZE);
  const [entry] = readTar(Buffer.concat([header, Buffer.alloc(1234), paddingFor(1234), END_OF_ARCHIVE]));
  assert.equal(entry.name, 'readnest-backup/manifest.json');
  assert.equal(entry.size, 1234);
  assert.equal(entry.mode, 0o644);
  assert.equal(entry.typeflag, '0');
  assert.equal(entry.magic, 'ustar\0');
  assert.equal(entry.version, '00');
  assert.equal(entry.mtime, MTIME / 1000);
  assert.equal(parseInt(header.subarray(148, 154).toString('ascii'), 8), checksumOf(header));
  // No owner name or number from this PC.
  assert.equal(header.subarray(265, 329).every((byte) => byte === 0), true, 'uname and gname are empty');
});

test('ustar: entries are padded to whole blocks and read back byte for byte', () => {
  const files = [
    { name: 'readnest-backup/a', bytes: Buffer.alloc(0) },
    { name: 'readnest-backup/b', bytes: Buffer.from('x') },
    { name: 'readnest-backup/c', bytes: Buffer.alloc(512, 7) },
    { name: 'readnest-backup/originals/' + 'f'.repeat(64), bytes: Buffer.alloc(1500, 3) },
  ];
  const archive = Buffer.concat([...files.map((file) => fileEntry(file.name, file.bytes, MTIME)), END_OF_ARCHIVE]);
  assert.equal(archive.length, files.reduce((sum, file) => sum + entryBytes(file.bytes.length), 0) + 1024);
  const read = readTar(archive);
  assert.deepEqual(read.map((entry) => entry.name), files.map((file) => file.name));
  for (const [index, entry] of read.entries()) assert.ok(entry.bytes.equals(files[index].bytes), entry.name);
  assert.equal(paddingFor(0).length, 0);
  assert.equal(paddingFor(512).length, 0);
  assert.equal(paddingFor(513).length, 511);
});

test('ustar: a name that is not a short relative ASCII path, or a size out of range, is never written', () => {
  for (const name of ['', '/etc/passwd', '../x', 'a/../b', 'a/./b', 'a//b', 'a/', 'ü.txt', 'a b', 'a\\b', 'x'.repeat(100)]) {
    assert.throws(() => fileHeader(name, 1, MTIME), /relative ASCII path/, JSON.stringify(name));
  }
  for (const size of [-1, 1.5, MAX_ENTRY_BYTES + 1, Number.NaN]) assert.throws(() => fileHeader('a', size, MTIME), /size/, String(size));
  assert.equal(fileHeader('a', MAX_ENTRY_BYTES, MTIME).subarray(124, 136).toString('ascii'), '77777777777\0');
});

test('ustar: the system tar lists the archive and extracts the same bytes', (t) => {
  if (spawnSync('tar', ['--version']).status !== 0) {
    t.skip('no tar on this machine');
    return;
  }
  const bytes = Buffer.from('hello, archive\n');
  const file = path.join(scratch, 'a.tar');
  writeFileSync(file, Buffer.concat([fileEntry('readnest-backup/manifest.json', Buffer.from('{}'), MTIME), fileEntry('readnest-backup/originals/abc', bytes, MTIME), END_OF_ARCHIVE]));
  const listed = spawnSync('tar', ['-tf', file], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split(/\r?\n/), ['readnest-backup/manifest.json', 'readnest-backup/originals/abc']);
  const extracted = spawnSync('tar', ['-xOf', file, 'readnest-backup/originals/abc']);
  assert.equal(extracted.status, 0, String(extracted.stderr));
  assert.ok(Buffer.from(extracted.stdout).equals(bytes));
});

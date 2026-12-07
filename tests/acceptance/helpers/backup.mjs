// Shared helpers for the backup and restore acceptance tests (docs/specs/DES-0005-export-backup-restore-migration-copies.md,
// Interfaces and Data ownership: Archive format, version 1). A backup is started and waited for over HTTP as the page does, and
// its archive is read with a plain ustar reader written here. Nothing here imports the app's code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { operationId } from './books.mjs';
import { sendJson } from './annotations.mjs';
import { getBytes } from './exports.mjs';
import { request, waitFor } from './runtime.mjs';

/** POST /api/backups; returns the response. */
export function postBackup(rt, cookie, { opId = operationId('bak') } = {}) {
  return sendJson(rt, cookie, 'POST', '/api/backups', { operation_id: opId });
}

/** GET /api/archive-jobs/current's data. */
export async function currentJobs(rt, cookie) {
  const response = await sendJson(rt, cookie, 'GET', '/api/archive-jobs/current');
  assert.equal(response.status, 200, `GET /api/archive-jobs/current: ${response.status} ${response.text.slice(0, 200)}`);
  return response.json().data;
}

/** Starts a backup and waits until it is ready; returns the job. */
export async function readyBackup(rt, cookie, { timeoutMs = 60_000 } = {}) {
  const started = await postBackup(rt, cookie);
  assert.equal(started.status, 202, `POST /api/backups: ${started.status} ${started.text.slice(0, 200)}`);
  const job = started.json().data;
  let latest = job;
  await waitFor(
    async () => {
      latest = (await currentJobs(rt, cookie)).backup;
      assert.notEqual(latest?.state, 'failed', `the backup failed: ${JSON.stringify(latest)}`);
      return latest?.id === job.id && latest.state === 'ready';
    },
    { timeoutMs, what: 'the backup to be ready' },
  );
  return latest;
}

const text = (block, offset, width) => block.subarray(offset, offset + width).toString('latin1').replace(/\0.*$/s, '');
const octal = (block, offset, width) => parseInt(text(block, offset, width).trim() || '0', 8);

/** Every entry of a ustar archive: name, type flag, magic and bytes. Checks the checksums, the padding and the end marker. */
export function readTar(archive) {
  assert.equal(archive.length % 512, 0, 'the archive is whole 512-byte blocks');
  const entries = [];
  let offset = 0;
  for (;;) {
    assert.ok(offset + 1024 <= archive.length, 'the archive ends with its end marker');
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) {
      assert.equal(offset + 1024, archive.length, 'nothing follows the end marker');
      assert.ok(archive.subarray(offset).every((byte) => byte === 0), 'the end marker is two zero blocks');
      return entries;
    }
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index];
    assert.equal(octal(block, 148, 8), sum, 'a header checksum');
    const size = octal(block, 124, 12);
    const start = offset + 512;
    entries.push({ name: text(block, 0, 100), typeflag: text(block, 156, 1), magic: block.subarray(257, 263).toString('latin1'), size, bytes: Buffer.from(archive.subarray(start, start + size)) });
    offset = start + Math.ceil(size / 512) * 512;
  }
}

// ---- Restore (DES-0005, Interfaces: POST /api/restores, POST /api/restores/:id/confirm) ----

/** A ready backup's bytes, downloaded as the page does. */
export async function downloadedBackup(rt, cookie) {
  const job = await readyBackup(rt, cookie);
  const response = await getBytes(rt, `/api/backups/${job.id}/file`, { cookie });
  assert.equal(response.status, 200, `GET /api/backups/${job.id}/file: ${response.status}`);
  return response.bytes;
}

/** POST /api/restores with the archive as a raw body; returns the response. */
export function postRestore(rt, cookie, bytes, { opId = operationId('rst'), headers = {} } = {}) {
  return request(rt, {
    method: 'POST',
    path: '/api/restores',
    cookie,
    origin: rt.origin,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Operation-Id': opId, ...headers },
    body: bytes,
  });
}

/** Uploads an archive and waits until its restore is staged or has failed; returns the job. */
export async function settledRestore(rt, cookie, bytes, { timeoutMs = 90_000 } = {}) {
  const started = await postRestore(rt, cookie, bytes);
  assert.equal(started.status, 202, `POST /api/restores: ${started.status} ${started.text.slice(0, 200)}`);
  const job = started.json().data;
  assert.equal(job.kind, 'restore');
  return awaitRestore(rt, cookie, job.id, { timeoutMs });
}

/** Waits until the restore `jobId` is no longer being checked or prepared; returns the job. */
export async function awaitRestore(rt, cookie, jobId, { timeoutMs = 90_000 } = {}) {
  let latest = null;
  await waitFor(
    async () => {
      latest = (await currentJobs(rt, cookie)).restore;
      return latest?.id === jobId && !['validating', 'preparing'].includes(latest.state);
    },
    { timeoutMs, what: 'the restore to be staged or refused' },
  );
  return latest;
}

/** POST /api/restores/:id/confirm; returns the response. */
export function confirmRestore(rt, cookie, jobId, { opId = operationId('cfm') } = {}) {
  return sendJson(rt, cookie, 'POST', `/api/restores/${jobId}/confirm`, { operation_id: opId });
}

function checksummed(block) {
  block.write('        ', 148, 8, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

/** A ustar header for any name and type flag, as a hostile archive might hold (no checks: the restore is what refuses). */
export function tarHeader(name, size, typeflag = '0') {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'latin1');
  block.write('0000644\0', 100, 8, 'ascii');
  block.write('0000000\0', 108, 8, 'ascii');
  block.write('0000000\0', 116, 8, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  block.write('00000000000\0', 136, 12, 'ascii');
  block.write(typeflag, 156, 1, 'latin1');
  block.write('ustar\0', 257, 6, 'latin1');
  block.write('00', 263, 2, 'latin1');
  return checksummed(block);
}

/** A ustar archive of `entries` ({name, bytes, typeflag?}), padded and ended as the backup writes one, then `tail`. */
export function writeTar(entries, tail = Buffer.alloc(1024)) {
  const parts = [];
  for (const entry of entries) {
    parts.push(tarHeader(entry.name, entry.bytes.length, entry.typeflag));
    parts.push(entry.bytes);
    const rest = entry.bytes.length % 512;
    if (rest !== 0) parts.push(Buffer.alloc(512 - rest));
  }
  parts.push(tail);
  return Buffer.concat(parts);
}

/** The archive with its manifest and library.json changed by `change(manifest, library)`, and their sizes and hashes kept right. */
export function editedArchive(archive, change) {
  const entries = readTar(archive).map((entry) => ({ name: entry.name, bytes: entry.bytes }));
  const manifest = JSON.parse(entries[0].bytes.toString('utf8'));
  const library = JSON.parse(entries[1].bytes.toString('utf8'));
  change(manifest, library);
  const libraryBytes = Buffer.from(JSON.stringify(library), 'utf8');
  manifest.library = { ...manifest.library, byte_size: libraryBytes.length, sha256: createHash('sha256').update(libraryBytes).digest('hex') };
  entries[1] = { name: entries[1].name, bytes: libraryBytes };
  entries[0] = { name: entries[0].name, bytes: Buffer.from(JSON.stringify(manifest), 'utf8') };
  return writeTar(entries);
}

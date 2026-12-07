// Shared helpers for AC-004-4 (docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 9, Interfaces
// (DELETE /api/books/:id, GET /api/deletions, retry), invariants I21 and I24): the delete routes over HTTP, the data
// folder and database as the cleanup leaves them, and a file held open the way another Windows program would hold it.
// Nothing here imports the app's code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import { sendJson } from './annotations.mjs';
import { openDatabase, operationId } from './books.mjs';
import { waitFor } from './runtime.mjs';

/** A file held open without sharing deletes is a Windows facility (a sharing violation); the hold needs PowerShell. */
export const CAN_HOLD = process.platform === 'win32';

export function deleteBook(rt, cookie, bookId, { opId = operationId('del') } = {}) {
  return sendJson(rt, cookie, 'DELETE', `/api/books/${bookId}`, { operation_id: opId });
}

/** A delete that must answer 202 `{id, state: 'deleting'}`. */
export async function deletedBook(rt, cookie, bookId, what = `delete ${bookId}`) {
  const response = await deleteBook(rt, cookie, bookId);
  assert.equal(response.status, 202, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  assert.deepEqual(response.json().data, { id: bookId, state: 'deleting' }, `${what}: the answer`);
  return response;
}

/** GET /api/deletions: the pending and failed deletions. */
export async function deletions(rt, cookie) {
  const response = await sendJson(rt, cookie, 'GET', '/api/deletions');
  assert.equal(response.status, 200, `GET /api/deletions: ${response.status} ${response.text.slice(0, 300)}`);
  const data = response.json().data;
  assert.ok(Array.isArray(data), 'GET /api/deletions lists in data');
  return data;
}

export function retryDeletion(rt, cookie, bookId) {
  return sendJson(rt, cookie, 'POST', `/api/deletions/${bookId}/retry`, { operation_id: operationId('retry') });
}

export function bookFolder(rt, bookId) {
  return path.join(rt.dataDir, 'books', bookId);
}

const TABLES = ['reading_state', 'bookmarks', 'annotations', 'book_resources', 'collection_books', 'jobs', 'deletion_records'];

/** How many rows of the book are left in each table that holds something of it (tombstones count), and its own row. */
export function rowsLeft(rt, bookId) {
  const db = openDatabase(rt.dataDir);
  try {
    const left = { books: db.prepare('SELECT count(*) AS n FROM books WHERE id = ?').get(bookId).n };
    for (const table of TABLES) left[table] = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE book_id = ?`).get(bookId).n;
    return left;
  } finally {
    db.close();
  }
}

/** The book's state and its deletion record, read straight from the database. */
export function deletionRows(rt, bookId) {
  const db = openDatabase(rt.dataDir);
  try {
    return {
      book: db.prepare('SELECT state FROM books WHERE id = ?').get(bookId) ?? null,
      record: db.prepare('SELECT state, error_code, attempts FROM deletion_records WHERE book_id = ?').get(bookId) ?? null,
    };
  } finally {
    db.close();
  }
}

/** Waits until the cleanup of a book is complete: no deletion listed for it, no folder, no row anywhere. */
export async function awaitCleaned(rt, cookie, bookId, what, { timeoutMs = 30_000 } = {}) {
  await waitFor(
    async () => !(await deletions(rt, cookie)).some((entry) => entry.book_id === bookId) && !existsSync(bookFolder(rt, bookId)),
    { what: `${what}: the cleanup of ${bookId} to finish`, timeoutMs },
  );
  const left = rowsLeft(rt, bookId);
  for (const [table, count] of Object.entries(left)) assert.equal(count, 0, `${what}: ${table} still has ${count} row(s) of the deleted book`);
}

/** Waits until GET /api/deletions lists the book as failed with more than `after` attempts, and returns its entry. */
export async function awaitFailed(rt, cookie, bookId, what, { after = 0, timeoutMs = 30_000 } = {}) {
  let entry;
  await waitFor(
    async () => {
      entry = (await deletions(rt, cookie)).find((candidate) => candidate.book_id === bookId);
      return entry !== undefined && entry.state === 'failed' && entry.attempts > after;
    },
    { what: `${what}: the deletion of ${bookId} to fail`, timeoutMs },
  );
  return entry;
}

/** The file inside a book's folder the holds use: the original, which every format keeps (DES-0001, DES-0002). */
export function heldFileOf(rt, bookId) {
  const file = path.join(bookFolder(rt, bookId), 'original');
  assert.ok(existsSync(file), `books/${bookId}/original exists (setup)`);
  return file;
}

/**
 * Holds a file open for reading, sharing reads only, as another program that has a document open does: it cannot be
 * deleted or renamed until release(). A separate PowerShell process keeps the handle, since Node opens every file with
 * delete sharing. It proves the hold works by trying to rename the file; a file that can be renamed is a setup fault.
 */
export async function holdOpen(file) {
  assert.ok(CAN_HOLD, 'holdOpen needs Windows');
  const script =
    "$f = [System.IO.File]::Open($env:READNEST_HOLD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, READNEST_HOLD: file },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 10_000);
    await exited;
    clearTimeout(timer);
  };
  try {
    await waitFor(() => output.includes('held') || child.exitCode !== null, { what: `PowerShell to hold ${file}`, timeoutMs: 30_000 });
    assert.ok(output.includes('held'), `PowerShell could not hold the file open: ${output}`);
    let renamed = false;
    try {
      renameSync(file, `${file}.probe`);
      renamed = true;
    } catch {
      // A sharing violation is what a held file is for.
    }
    if (renamed) renameSync(`${file}.probe`, file);
    assert.equal(renamed, false, 'a held file cannot be renamed (setup: the hold works)');
  } catch (error) {
    await release();
    throw error;
  }
  return { release };
}

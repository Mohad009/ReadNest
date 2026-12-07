// Shared helpers for M-0002's black-box acceptance tests (docs/specs/DES-0002-epub-pdf-content-frame.md).
//
// They drive the runtime over HTTP as DES-0001's tests do, read the project-authored corpus (D-034) from
// web/tests/fixtures/, and, where DES-0002 names on-disk layout or tables (books/<id>/prepared/, staging/, work/,
// book_resources, sessions), look at the data folder directly. Nothing here imports the app's code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WEB_DIR, request, waitFor } from './runtime.mjs';

export const CORPUS_DIR = path.join(WEB_DIR, 'tests', 'fixtures');

/** The corpus builders (web/tests/fixtures/corpus.mjs), for files generated at test time. A static import: a
 * top-level await here would register the tests after node:test has finished collecting them. */
export * as corpus from '../../../web/tests/fixtures/corpus.mjs';

export function fixture(relative) {
  return readFileSync(path.join(CORPUS_DIR, ...relative.split('/')));
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The content origin of DES-0002 (rule 2): same port, host `localhost`. */
export function contentHost(rt) {
  return `localhost:${rt.port}`;
}

export function importFile(rt, cookie, filename, bytes) {
  return request(rt, {
    method: 'POST',
    path: '/api/imports',
    cookie,
    origin: rt.origin,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Filename': encodeURIComponent(filename) },
    body: bytes,
  });
}

/**
 * Sends a body the server refuses while it is still streaming (as AC-001-4 does). The server may answer and close
 * before the whole body is written, so a write error after the response arrived is ignored.
 */
export function importOversized(rt, cookie, filename, bytes) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const headers = {
      Host: rt.host,
      Origin: rt.origin,
      Cookie: cookie,
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.length,
      'X-Readnest-Filename': encodeURIComponent(filename),
    };
    const req = http.request({ host: '127.0.0.1', port: rt.port, method: 'POST', path: '/api/imports', headers, agent: false }, (res) => {
      answered = true;
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
      });
    });
    req.setTimeout(120_000, () => req.destroy(new Error('request timed out: POST /api/imports (oversized)')));
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    req.end(bytes);
  });
}

export async function importAccepted(rt, cookie, filename, bytes) {
  const response = await importFile(rt, cookie, filename, bytes);
  assert.equal(response.status, 202, `${filename}: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

export async function importStatus(rt, cookie, importId) {
  const response = await request(rt, { path: `/api/imports/${importId}`, cookie });
  assert.equal(response.status, 200, `GET /api/imports/${importId}: ${response.text.slice(0, 200)}`);
  return response.json().data;
}

const SETTLED = ['ready', 'failed', 'canceled'];

/** Polls an import until it is ready, failed or canceled, and returns its last status. */
export async function awaitSettled(rt, cookie, importId, { timeoutMs = 90_000 } = {}) {
  let last;
  await waitFor(
    async () => {
      last = await importStatus(rt, cookie, importId);
      return SETTLED.includes(last.state);
    },
    { what: `import ${importId} to settle`, timeoutMs },
  );
  return last;
}

export async function importReady(rt, cookie, filename, bytes) {
  const accepted = await importAccepted(rt, cookie, filename, bytes);
  const status = await awaitSettled(rt, cookie, accepted.import_id);
  assert.equal(status.state, 'ready', `${filename} should become ready, got ${status.state} (${status.error_code})`);
  return accepted;
}

export async function listBooks(rt, cookie) {
  const response = await request(rt, { path: '/api/books', cookie });
  assert.equal(response.status, 200, `GET /api/books: ${response.text.slice(0, 200)}`);
  return response.json().data;
}

export async function getBook(rt, cookie, bookId) {
  const response = await request(rt, { path: `/api/books/${bookId}`, cookie });
  assert.equal(response.status, 200, `GET /api/books/${bookId}: ${response.text.slice(0, 200)}`);
  return response.json().data;
}

/** POST /api/books/:id/open: a read grant (DES-0002, rule 3). */
export async function openBook(rt, cookie, bookId) {
  const response = await request(rt, { method: 'POST', path: `/api/books/${bookId}/open`, cookie, origin: rt.origin });
  assert.equal(response.status, 200, `POST /api/books/${bookId}/open: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

/** A GET on the content host, with no cookie (the content origin never has one). */
export function contentGet(rt, urlPath, options = {}) {
  return request(rt, { path: urlPath, host: contentHost(rt), ...options });
}

export function saveProgress(rt, cookie, bookId, { operationId, expectedRevision, locator }) {
  return request(rt, {
    method: 'PUT',
    path: `/api/books/${bookId}/progress`,
    cookie,
    origin: rt.origin,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation_id: operationId, expected_revision: expectedRevision, reading_locator: locator }),
  });
}

export async function getProgress(rt, cookie, bookId) {
  const response = await request(rt, { path: `/api/books/${bookId}/progress`, cookie });
  assert.equal(response.status, 200, `GET /api/books/${bookId}/progress: ${response.text.slice(0, 200)}`);
  return response.json().data;
}

let operationCounter = 0;
export function operationId(prefix = 'acc') {
  operationCounter += 1;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${operationCounter}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The data folder (DES-0001 and DES-0002 name its layout)
// ---------------------------------------------------------------------------------------------------------------

/** Every file under a folder, as paths relative to it with forward slashes. */
export function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) for (const inner of walk(full)) out.push(`${name}/${inner}`);
    else out.push(name);
  }
  return out;
}

export function preparedDir(dataDir, bookId) {
  return path.join(dataDir, 'books', bookId, 'prepared');
}

/** The names inside staging/ and work/ (DES-0001: no folder survives a finished job). */
export function leftoverJobFolders(dataDir) {
  const list = (name) => (existsSync(path.join(dataDir, name)) ? readdirSync(path.join(dataDir, name)) : []);
  return { staging: list('staging'), work: list('work') };
}

/** Opens the library database next to a running or stopped runtime (WAL allows a second connection). */
export function openDatabase(dataDir, { readOnly = true } = {}) {
  return new DatabaseSync(path.join(dataDir, 'library.sqlite'), { readOnly });
}

export function withDatabase(dataDir, body, options) {
  const db = openDatabase(dataDir, options);
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** Asserts invariant I7 for resources: every book_resources row has its file at prepared/r/<file_key>. */
export function assertResourceFiles(dataDir, bookId) {
  const rows = resourceRows(dataDir, bookId);
  assert.ok(rows.length > 0, 'book_resources lists the prepared resources');
  for (const row of rows) {
    assert.ok(existsSync(path.join(preparedDir(dataDir, bookId), 'r', row.file_key)), `the file of ${row.href} exists (I7)`);
  }
  return rows;
}

/** Rows of book_resources for a book (DES-0002, "Data ownership"). */
export function resourceRows(dataDir, bookId) {
  return withDatabase(dataDir, (db) => db.prepare('SELECT href, file_key, media_type FROM book_resources WHERE book_id = ?').all(bookId));
}

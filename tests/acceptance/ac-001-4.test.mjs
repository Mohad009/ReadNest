// AC-001-4 (UPL-04/05/08, LOC-05/07; docs/specs/DES-0001-local-runtime-and-txt-reading.md, Behaviour 4, Worker,
// Data ownership I2, Interfaces, Failure/retry): a binary or non-UTF-8 file named .txt, and a file over the size
// limit, fail with a stable safe error code. No partial book becomes ready, no staged file is left behind, and
// previously imported books and their progress are unchanged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { FIXTURE_DIR, request, signIn, waitFor, withRuntime } from './helpers/runtime.mjs';

// DES-0001 Interfaces: "TXT limit 32 MiB, refused while streaming with 413 file_too_large".
const TXT_LIMIT_BYTES = 32 * 1024 * 1024;
// While an import is not yet settled, its book is in one of these states (books.state, UPL-05).
const IN_FLIGHT = ['importing', 'validating', 'processing'];

function fixture(name) {
  return readFileSync(path.join(FIXTURE_DIR, name));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function importHeaders(rt, cookie, filename, length) {
  return {
    Host: rt.host,
    Origin: rt.origin,
    Cookie: cookie,
    'Content-Type': 'application/octet-stream',
    'Content-Length': length,
    'X-Readnest-Filename': encodeURIComponent(filename),
  };
}

function importFile(rt, cookie, filename, bytes) {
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
 * Sends a body the server refuses while it is still streaming. The server may answer and close before the
 * whole body is written, so a write error after the response arrived is ignored; only a missing response fails.
 */
function importOversized(rt, cookie, filename, bytes) {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request(
      { host: '127.0.0.1', port: rt.port, method: 'POST', path: '/api/imports', headers: importHeaders(rt, cookie, filename, bytes.length), agent: false },
      (res) => {
        answered = true;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.setTimeout(60_000, () => req.destroy(new Error('request timed out: POST /api/imports (oversized)')));
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    req.end(bytes);
  });
}

async function getJson(rt, cookie, urlPath) {
  const response = await request(rt, { path: urlPath, cookie });
  assert.equal(response.status, 200, `GET ${urlPath}: ${response.text.slice(0, 200)}`);
  return response.json().data;
}

async function listBooks(rt, cookie) {
  const data = await getJson(rt, cookie, '/api/books');
  assert.ok(Array.isArray(data), 'GET /api/books returns {data: [...]}');
  return data;
}

/** One ready book with a saved reading position, and a snapshot of everything the library reports about it. */
async function seedLibrary(rt, cookie) {
  const bytes = fixture('the-quiet-tide.txt');
  const response = await importFile(rt, cookie, 'the-quiet-tide.txt', bytes);
  assert.equal(response.status, 202, response.text.slice(0, 300));
  const accepted = response.json().data;
  await waitFor(async () => (await getJson(rt, cookie, `/api/imports/${accepted.import_id}`)).state === 'ready', { what: 'the seed import to become ready' });

  const save = await request(rt, {
    method: 'PUT',
    path: `/api/books/${accepted.book_id}/progress`,
    cookie,
    origin: rt.origin,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      operation_id: 'seed-progress-0001',
      expected_revision: 0,
      reading_locator: { format: 'txt', schema_version: 1, content_version: sha256(bytes), position: { text_offset: 40 } },
    }),
  });
  assert.equal(save.status, 200, save.text.slice(0, 300));

  const snapshot = async () => ({
    list: await listBooks(rt, cookie),
    detail: await getJson(rt, cookie, `/api/books/${accepted.book_id}`),
    progress: await getJson(rt, cookie, `/api/books/${accepted.book_id}/progress`),
  });
  const before = await snapshot();
  assert.equal(before.list.length, 1);
  assert.equal(before.progress.revision, save.json().data.revision);
  assert.equal(before.progress.locator.position.text_offset, 40);
  return { bookId: accepted.book_id, snapshot, before };
}

function filesUnder(dir) {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function entriesOf(dir) {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * I2: a failed import leaves no file under staging/ or work/ and no folder under books/ other than the ready
 * books. DES-0001 does not say whether the cleanup finishes before or after the failure is reported, so the
 * staging and work folders get a bounded wait.
 */
async function assertNothingLeftBehind(rt, readyBookIds) {
  await waitFor(() => filesUnder(path.join(rt.dataDir, 'staging')).length === 0 && filesUnder(path.join(rt.dataDir, 'work')).length === 0, {
    timeoutMs: 15_000,
    what: 'staging/ and work/ to hold no files',
  });
  assert.deepEqual(filesUnder(path.join(rt.dataDir, 'staging')), [], 'no staged file is left behind');
  assert.deepEqual(filesUnder(path.join(rt.dataDir, 'work')), [], 'no work file is left behind');
  assert.deepEqual(entriesOf(path.join(rt.dataDir, 'books')), [...readyBookIds].sort(), 'books/ holds only the ready books');
}

/**
 * Polls GET /api/imports/:id until the import settles as failed. On the way, the book must never be ready,
 * and must never be listed (the library lists ready books only).
 */
async function awaitFailed(rt, cookie, accepted) {
  const seen = [accepted.state];
  await waitFor(
    async () => {
      const data = await getJson(rt, cookie, `/api/imports/${accepted.import_id}`);
      assert.equal(data.import_id, accepted.import_id);
      assert.equal(data.book_id, accepted.book_id);
      seen.push(data.state);
      assert.ok([...IN_FLIGHT, 'failed'].includes(data.state), `a rejected file never reaches ${data.state}`);
      assert.ok(!(await listBooks(rt, cookie)).some((book) => book.id === accepted.book_id), 'a failing book is never listed');
      return data.state === 'failed';
    },
    { what: 'the import to fail' },
  );
  return seen;
}

const REJECTED = [
  {
    why: 'Latin-1 text (a lone 0xE9 is not valid UTF-8)',
    filename: 'latin1-note.txt',
    bytes: Buffer.concat([Buffer.from('Dear reader,\nwe met at the caf', 'latin1'), Buffer.from([0xe9]), Buffer.from(' by the harbour.\n', 'latin1')]),
    code: 'not_utf8',
  },
  {
    why: 'a UTF-8 sequence cut off at the end of the file',
    filename: 'cut-off.txt',
    bytes: Buffer.concat([Buffer.from('The price was 5 ', 'utf8'), Buffer.from([0xe2, 0x82])]),
    code: 'not_utf8',
  },
  {
    why: 'a PDF (%PDF signature)',
    filename: 'scanned-letter.txt',
    bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1'),
    code: 'binary_content',
  },
  {
    why: 'a ZIP container (PK\\x03\\x04 signature)',
    filename: 'archive.txt',
    bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetypeapplication/epub+zip', 'latin1')]),
    code: 'binary_content',
  },
  {
    why: 'NUL bytes in the first 8 KiB',
    filename: 'nul-bytes.txt',
    bytes: Buffer.concat([Buffer.from('Hello', 'utf8'), Buffer.from([0x00, 0x00]), Buffer.from(' world\n', 'utf8')]),
    code: 'binary_content',
  },
];

test('AC-001-4 a binary or non-UTF-8 file named .txt fails with a stable error code, and nothing is published or left behind', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seedLibrary(rt, cookie);

    for (const { why, filename, bytes, code } of REJECTED) {
      const response = await importFile(rt, cookie, filename, bytes);
      assert.equal(response.status, 202, `${why}: ${response.text.slice(0, 300)}`);
      const accepted = response.json().data;
      assert.ok(IN_FLIGHT.includes(accepted.state), `${why}: the accepted import is not ready: ${accepted.state}`);

      const seen = await awaitFailed(rt, cookie, accepted);
      assert.ok(!seen.includes('ready'), `${why}: never ready (${seen.join(', ')})`);
      const failed = await getJson(rt, cookie, `/api/imports/${accepted.import_id}`);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error_code, code, why);
      // The code is stable: asking again gives the same answer.
      assert.equal((await getJson(rt, cookie, `/api/imports/${accepted.import_id}`)).error_code, code);

      assert.deepEqual(await listBooks(rt, cookie), seeded.before.list, `${why}: the library still lists only the earlier book`);
      await assertNothingLeftBehind(rt, [seeded.bookId]);
      assert.deepEqual(await seeded.snapshot(), seeded.before, `${why}: the earlier book and its progress are unchanged`);
    }
  });
});

test('AC-001-4 a file over the size limit is refused with 413 file_too_large, and nothing is published or left behind', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seedLibrary(rt, cookie);

    const filename = 'secret-diary-marker.txt';
    // Valid UTF-8 text one byte over the limit, so the only reason to refuse it is its size.
    const response = await importOversized(rt, cookie, filename, Buffer.alloc(TXT_LIMIT_BYTES + 1, 0x61));
    assert.equal(response.status, 413, response.text.slice(0, 300));
    const body = response.json();
    assert.equal(body.error.code, 'file_too_large');
    assert.equal(typeof body.error.message, 'string');
    assert.equal(typeof body.request_id, 'string', 'the error carries request_id');
    // Messages are safe: no paths, file names or book text (DES-0001, error codes).
    assert.ok(!body.error.message.includes('secret-diary-marker'), 'the message carries no file name');
    assert.ok(!body.error.message.includes(rt.dataDir), 'the message carries no path');

    assert.deepEqual(await listBooks(rt, cookie), seeded.before.list, 'no book was added');
    await assertNothingLeftBehind(rt, [seeded.bookId]);
    assert.deepEqual(await seeded.snapshot(), seeded.before, 'the earlier book and its progress are unchanged');
  });
});

test('AC-001-4 a rejected file is not reported as a duplicate when it is imported again', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seedLibrary(rt, cookie);
    const { filename, bytes, code } = REJECTED[2];

    // DES-0001: content_hash is unique only among books that are not failed or canceled, so the same bytes
    // are a fresh attempt, not duplicate_of, and they fail with the same code.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const response = await importFile(rt, cookie, filename, bytes);
      assert.equal(response.status, 202, `attempt ${attempt}: ${response.text.slice(0, 300)}`);
      const accepted = response.json().data;
      await awaitFailed(rt, cookie, accepted);
      assert.equal((await getJson(rt, cookie, `/api/imports/${accepted.import_id}`)).error_code, code);
    }

    assert.deepEqual(await listBooks(rt, cookie), seeded.before.list);
    await assertNothingLeftBehind(rt, [seeded.bookId]);
    assert.deepEqual(await seeded.snapshot(), seeded.before);
  });
});

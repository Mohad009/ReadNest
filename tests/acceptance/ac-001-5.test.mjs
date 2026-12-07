// AC-001-5 (READ-01/10, LOC-03, D-029; docs/specs/DES-0001-local-runtime-and-txt-reading.md, Interfaces
// (TxtLocatorV1, Mutation, GET/PUT /api/books/:id/progress), Data ownership (reading_state, operations, I4, I5),
// Failure/retry (Progress)): a progress save with operation_id and expected_revision is acknowledged with a new
// revision only after a durable commit; after the runtime restarts on the same data folder the book returns the
// same locator; replaying an operation_id returns the stored result; a stale revision gets 409 with the current
// record; a locator whose format or content_version does not match the book is rejected.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FIXTURE_DIR, request, signIn, startRuntime, waitFor, withRuntime } from './helpers/runtime.mjs';

const FILENAME = 'the-quiet-tide.txt';
const BYTES = readFileSync(path.join(FIXTURE_DIR, FILENAME));
const CONTENT_HASH = createHash('sha256').update(BYTES).digest('hex');

function locator(textOffset, overrides = {}) {
  return { format: 'txt', schema_version: 1, content_version: CONTENT_HASH, position: { text_offset: textOffset }, ...overrides };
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

async function getData(rt, cookie, urlPath) {
  const response = await request(rt, { path: urlPath, cookie });
  assert.equal(response.status, 200, `GET ${urlPath}: ${response.text.slice(0, 300)}`);
  return response.json().data;
}

/** Imports the fixture and waits until it is ready. Returns the new book's id. */
async function readyBook(rt, cookie) {
  const response = await importFile(rt, cookie, FILENAME, BYTES);
  assert.equal(response.status, 202, response.text.slice(0, 300));
  const accepted = response.json().data;
  await waitFor(async () => (await getData(rt, cookie, `/api/imports/${accepted.import_id}`)).state === 'ready', { what: 'the import to become ready' });
  return accepted.book_id;
}

/** PUT /api/books/:id/progress with the exact Origin and the session cookie. */
function saveProgress(rt, cookie, bookId, { operationId, expectedRevision, readingLocator }) {
  return request(rt, {
    method: 'PUT',
    path: `/api/books/${bookId}/progress`,
    cookie,
    origin: rt.origin,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation_id: operationId, expected_revision: expectedRevision, reading_locator: readingLocator }),
  });
}

function progress(rt, cookie, bookId) {
  return getData(rt, cookie, `/api/books/${bookId}/progress`);
}

/** A save the test expects to be accepted; returns its `data` ({revision, saved_at}). */
async function save(rt, cookie, bookId, args) {
  const response = await saveProgress(rt, cookie, bookId, args);
  assert.equal(response.status, 200, response.text.slice(0, 300));
  const data = response.json().data;
  assert.ok(Number.isInteger(data.revision), 'the acknowledgement carries an integer revision');
  assert.equal(typeof data.saved_at, 'string', 'the acknowledgement carries saved_at');
  return data;
}

test('AC-001-5 a save is acknowledged with a new revision, and the book returns the same locator after the runtime restarts', async () => {
  const first = await startRuntime();
  let second;
  try {
    const cookie = await signIn(first);
    const bookId = await readyBook(first, cookie);
    assert.deepEqual(await progress(first, cookie, bookId), { revision: 0, locator: null }, 'nothing is saved yet');

    // "starts at 1 on first save" (reading_state.revision).
    const one = await save(first, cookie, bookId, { operationId: 'save-one-0001', expectedRevision: 0, readingLocator: locator(40) });
    assert.equal(one.revision, 1);
    const two = await save(first, cookie, bookId, { operationId: 'save-two-0002', expectedRevision: one.revision, readingLocator: locator(120) });
    assert.ok(two.revision > one.revision, `a new save gets a new revision: ${one.revision} then ${two.revision}`);

    const before = await progress(first, cookie, bookId);
    assert.equal(before.revision, two.revision);
    assert.deepEqual(before.locator, locator(120));
    const listed = (await getData(first, cookie, '/api/books')).find((book) => book.id === bookId);
    assert.equal(listed.progress.text_offset, 120, 'the library reports the saved position');

    // The runtime is killed outright (no graceful stop) straight after the acknowledgement. An acknowledged save
    // was committed durably (I4), so the new runtime on the same data folder must hold it.
    await first.stop({ keepData: true });
    second = await startRuntime({ dataDir: first.dataDir });
    const secondCookie = await signIn(second);

    const after = await progress(second, secondCookie, bookId);
    assert.equal(after.revision, two.revision, 'the revision survives the restart');
    assert.deepEqual(after.locator, locator(120), 'the same locator is returned after the restart');
    assert.equal((await getData(second, secondCookie, `/api/books/${bookId}`)).state, 'ready');
    const relisted = (await getData(second, secondCookie, '/api/books')).find((book) => book.id === bookId);
    assert.equal(relisted.progress.text_offset, 120);

    // The saved revision is still the one to build on: the next save with it is accepted.
    const three = await save(second, secondCookie, bookId, { operationId: 'save-three-0003', expectedRevision: after.revision, readingLocator: locator(200) });
    assert.ok(three.revision > after.revision);
  } finally {
    await first.stop({ keepData: Boolean(second) });
    if (second) await second.stop();
  }
});

test('AC-001-5 replaying an operation_id with the same body returns the stored result and changes nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bookId = await readyBook(rt, cookie);
    const firstArgs = { operationId: 'replay-me-0001', expectedRevision: 0, readingLocator: locator(40) };
    const stored = await save(rt, cookie, bookId, firstArgs);

    // Replayed straight away (a retry after a lost response), the same body gets the stored response.
    const replay = await saveProgress(rt, cookie, bookId, firstArgs);
    assert.equal(replay.status, 200, replay.text.slice(0, 300));
    assert.deepEqual(replay.json().data, stored, 'the replay returns the stored revision and saved_at');
    assert.equal((await progress(rt, cookie, bookId)).revision, stored.revision, 'a replay does not create a revision');

    // Replayed after a later save: still the stored result, and the later position is not undone.
    const later = await save(rt, cookie, bookId, { operationId: 'replay-me-0002', expectedRevision: stored.revision, readingLocator: locator(300) });
    const lateReplay = await saveProgress(rt, cookie, bookId, firstArgs);
    assert.equal(lateReplay.status, 200, lateReplay.text.slice(0, 300));
    assert.deepEqual(lateReplay.json().data, stored);
    const current = await progress(rt, cookie, bookId);
    assert.equal(current.revision, later.revision);
    assert.deepEqual(current.locator, locator(300));

    // The same operation_id with a different body is not a replay.
    const reused = await saveProgress(rt, cookie, bookId, { operationId: 'replay-me-0001', expectedRevision: 0, readingLocator: locator(41) });
    assert.equal(reused.status, 409, reused.text.slice(0, 300));
    assert.equal(reused.json().error.code, 'operation_id_reused');
    assert.deepEqual(await progress(rt, cookie, bookId), current, 'the refused save changes nothing');
  });
});

test('AC-001-5 a stale expected_revision gets 409 revision_conflict with the current record, and nothing changes', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bookId = await readyBook(rt, cookie);
    await save(rt, cookie, bookId, { operationId: 'stale-one-0001', expectedRevision: 0, readingLocator: locator(40) });
    const latest = await save(rt, cookie, bookId, { operationId: 'stale-two-0002', expectedRevision: 1, readingLocator: locator(90) });
    const current = await progress(rt, cookie, bookId);
    assert.equal(current.revision, latest.revision);

    // Another tab still believes no save exists (expected_revision 0), and a second still believes revision 1.
    for (const [operationId, expectedRevision, offset] of [['stale-three-0003', 0, 10], ['stale-four-0004', 1, 20]]) {
      const response = await saveProgress(rt, cookie, bookId, { operationId, expectedRevision, readingLocator: locator(offset) });
      assert.equal(response.status, 409, `expected_revision ${expectedRevision}: ${response.text.slice(0, 300)}`);
      const body = response.json();
      assert.equal(body.error.code, 'revision_conflict');
      assert.deepEqual(body.data.current, current, 'the 409 carries the current record {revision, locator, saved_at}');
      assert.deepEqual(await progress(rt, cookie, bookId), current, 'a conflicting save changes nothing');
    }

    // The client adopts the current revision and saves its own position on top (D-029).
    const retried = await save(rt, cookie, bookId, { operationId: 'stale-three-0005', expectedRevision: current.revision, readingLocator: locator(10) });
    assert.ok(retried.revision > current.revision);
    assert.deepEqual((await progress(rt, cookie, bookId)).locator, locator(10));
  });
});

test('AC-001-5 a locator whose format or content_version does not match the book, or whose offset is out of range, is rejected with 422 invalid_locator', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bookId = await readyBook(rt, cookie);
    await save(rt, cookie, bookId, { operationId: 'valid-one-0001', expectedRevision: 0, readingLocator: locator(40) });
    const stored = await progress(rt, cookie, bookId);
    const listed = (await getData(rt, cookie, '/api/books')).find((book) => book.id === bookId);
    const textLength = listed.progress.text_length;
    assert.ok(Number.isInteger(textLength) && textLength > 0, 'the library reports the normalised text length of a book with saved progress');

    const otherHash = createHash('sha256').update('some other edition of the book\n').digest('hex');
    const cases = [
      ['a format other than the book\'s', locator(10, { format: 'pdf' })],
      ['a content_version of other content', locator(10, { content_version: otherHash })],
      ['a negative offset', locator(-1)],
      ['an offset past the end of the text', locator(textLength + 1)],
    ];
    for (const [index, [why, readingLocator]] of cases.entries()) {
      const response = await saveProgress(rt, cookie, bookId, { operationId: `invalid-locator-${index}`, expectedRevision: stored.revision, readingLocator });
      assert.equal(response.status, 422, `${why}: ${response.text.slice(0, 300)}`);
      assert.equal(response.json().error.code, 'invalid_locator', why);
      assert.deepEqual(await progress(rt, cookie, bookId), stored, `${why}: the stored record is unchanged`);
    }

    // The end of the text is inside [0, text_length], so it is accepted.
    const atEnd = await save(rt, cookie, bookId, { operationId: 'valid-end-0002', expectedRevision: stored.revision, readingLocator: locator(textLength) });
    assert.ok(atEnd.revision > stored.revision);
    assert.deepEqual((await progress(rt, cookie, bookId)).locator, locator(textLength));
  });
});

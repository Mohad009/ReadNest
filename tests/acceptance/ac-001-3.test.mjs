// AC-001-3 (UPL-04/05/06/07/09, LOC-05; docs/specs/DES-0001-local-runtime-and-txt-reading.md, Behaviour 4 and
// Interfaces): importing a valid UTF-8 TXT file returns 202, its import moves through explicit states to ready,
// and the library lists it with a filename-derived title, format txt and its content hash; importing identical
// content again reports the existing book (duplicate_of) and creates nothing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FIXTURE_DIR, request, signIn, waitFor, withRuntime } from './helpers/runtime.mjs';

// The explicit states of UPL-05 / DES-0001 (books.state). A good import passes through LIFECYCLE in this order.
const LIFECYCLE = ['importing', 'validating', 'processing', 'ready'];
const ALL_STATES = [...LIFECYCLE, 'failed', 'canceled', 'deleting'];

function fixture(name) {
  return readFileSync(path.join(FIXTURE_DIR, name));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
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

async function listBooks(rt, cookie) {
  const response = await request(rt, { path: '/api/books', cookie });
  assert.equal(response.status, 200, `GET /api/books: ${response.text.slice(0, 200)}`);
  const body = response.json();
  assert.ok(Array.isArray(body.data), 'GET /api/books returns {data: [...]}');
  return body.data;
}

async function importState(rt, cookie, accepted) {
  const status = await request(rt, { path: `/api/imports/${accepted.import_id}`, cookie });
  assert.equal(status.status, 200, `GET /api/imports/:id: ${status.text.slice(0, 200)}`);
  const data = status.json().data;
  assert.equal(data.import_id, accepted.import_id);
  assert.equal(data.book_id, accepted.book_id);
  assert.ok(ALL_STATES.includes(data.state), `state "${data.state}" is one of the explicit states`);
  assert.ok(!['failed', 'canceled', 'deleting'].includes(data.state), `a valid TXT import must not end ${data.state} (${data.error_code})`);
  return data.state;
}

/**
 * Polls GET /api/imports/:id until the import is ready, recording every state seen. Along the way it checks that
 * the library lists only ready books: once a book is seen in the list, its next status read must be `ready`.
 */
async function awaitReady(rt, cookie, accepted) {
  const seen = [accepted.state];
  await waitFor(
    async () => {
      seen.push(await importState(rt, cookie, accepted));
      if ((await listBooks(rt, cookie)).some((book) => book.id === accepted.book_id)) {
        seen.push(await importState(rt, cookie, accepted));
        assert.equal(seen[seen.length - 1], 'ready', 'a book is listed only once it is ready');
      }
      return seen[seen.length - 1] === 'ready';
    },
    { what: 'the import to become ready' },
  );
  const order = seen.map((state) => LIFECYCLE.indexOf(state));
  assert.ok(order.every((index) => index >= 0), `only lifecycle states are seen on a good import: ${seen.join(', ')}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), `states never go backwards: ${seen.join(', ')}`);
  return seen;
}

test('AC-001-3 importing a valid UTF-8 TXT file returns 202 and the import reaches ready through explicit states', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const response = await importFile(rt, cookie, 'the-quiet-tide.txt', fixture('the-quiet-tide.txt'));
    assert.equal(response.status, 202, response.text.slice(0, 300));
    const body = response.json();
    assert.equal(typeof body.meta?.request_id, 'string', 'the response carries meta.request_id');
    const accepted = body.data;
    assert.equal(typeof accepted.import_id, 'string');
    assert.equal(typeof accepted.book_id, 'string');
    assert.ok(LIFECYCLE.slice(0, 3).includes(accepted.state), `the accepted import is not yet ready: ${accepted.state}`);

    await awaitReady(rt, cookie, accepted);

    const detail = await request(rt, { path: `/api/books/${accepted.book_id}`, cookie });
    assert.equal(detail.status, 200, detail.text.slice(0, 200));
    assert.equal(detail.json().data.state, 'ready');
  });
});

test('AC-001-3 the library lists the ready book with a filename-derived title, format txt and its content hash', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    assert.deepEqual(await listBooks(rt, cookie), [], 'a fresh library is empty');

    const bytes = fixture('the-quiet-tide.txt');
    const response = await importFile(rt, cookie, 'the-quiet-tide.txt', bytes);
    assert.equal(response.status, 202, response.text.slice(0, 300));
    const accepted = response.json().data;
    await awaitReady(rt, cookie, accepted);

    const books = await listBooks(rt, cookie);
    assert.equal(books.length, 1);
    const [book] = books;
    assert.equal(book.id, accepted.book_id);
    assert.equal(book.title, 'The quiet tide', 'the-quiet-tide.txt -> "The quiet tide"');
    assert.equal(book.format, 'txt');
    assert.equal(book.state, 'ready');
    assert.equal(book.content_hash, sha256(bytes), 'content_hash is the SHA-256 hex of the original bytes');
  });
});

test('AC-001-3 the title is the file name minus extension, - and _ as spaces, first letter upper-cased, and the name travels percent-encoded', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const cases = [
      { filename: 'night_train-to_dawn.txt', bytes: Buffer.from('A short story.\n', 'utf8'), title: 'Night train to dawn' },
      { filename: 'كتاب_الليل.txt', bytes: fixture('arabic-sample.txt'), title: 'كتاب الليل' },
    ];
    for (const { filename, bytes, title } of cases) {
      const response = await importFile(rt, cookie, filename, bytes);
      assert.equal(response.status, 202, `${filename}: ${response.text.slice(0, 300)}`);
      const accepted = response.json().data;
      await awaitReady(rt, cookie, accepted);
      const book = (await listBooks(rt, cookie)).find((entry) => entry.id === accepted.book_id);
      assert.ok(book, `${filename} is listed`);
      assert.equal(book.title, title);
      assert.equal(book.format, 'txt');
      assert.equal(book.content_hash, sha256(bytes));
    }
  });
});

test('AC-001-3 importing identical content again reports the existing book and creates nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('the-quiet-tide.txt');
    const first = await importFile(rt, cookie, 'the-quiet-tide.txt', bytes);
    assert.equal(first.status, 202, first.text.slice(0, 300));
    const accepted = first.json().data;
    await awaitReady(rt, cookie, accepted);
    assert.equal((await listBooks(rt, cookie)).length, 1);

    // The same bytes under the same name, and again under a different name: the hash decides, not the name.
    for (const filename of ['the-quiet-tide.txt', 'a-copy-of-it.txt']) {
      const again = await importFile(rt, cookie, filename, bytes);
      assert.equal(again.status, 200, `${filename}: ${again.text.slice(0, 300)}`);
      assert.deepEqual(again.json().data, { duplicate_of: accepted.book_id });
    }

    const books = await listBooks(rt, cookie);
    assert.equal(books.length, 1, 'no duplicate book is created');
    assert.equal(books[0].id, accepted.book_id);
    assert.equal(books[0].content_hash, sha256(bytes));

    // Different bytes are a different book (UPL-09: a different edition is a separate book).
    const other = await importFile(rt, cookie, 'the-quiet-tide.txt', Buffer.concat([bytes, Buffer.from('One more line.\n', 'utf8')]));
    assert.equal(other.status, 202, other.text.slice(0, 300));
    const otherAccepted = other.json().data;
    assert.notEqual(otherAccepted.book_id, accepted.book_id);
    await awaitReady(rt, cookie, otherAccepted);
    assert.equal((await listBooks(rt, cookie)).length, 2);
  });
});

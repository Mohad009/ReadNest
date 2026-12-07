// The import request (DES-0001, "Import request"): file name metadata, the size limit while streaming, the disk reservation,
// duplicates by content hash, and that nothing is left in staging/ unless the import was accepted (I2, I3).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { MAX_BYTES, TXT_MAX_BYTES } from '../src/lib/contracts.ts';
import { DISK_HEADROOM_BYTES, MAX_FILENAME_LENGTH, OVERRUN, parseSourceName, reservationFor, titleFromFilename } from '../src/lib/local/imports.ts';
import { stagedOriginal } from '../src/lib/local/storage.ts';
import { PROFILE, bodyOf, bookRow, count, encodedName, entriesOf, filesUnder, fixture, jobRow, makeHarness, sha256 } from './helpers/library.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-imports-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (options = {}) => makeHarness(scratch, `h${(sequence += 1)}`, { manualWake: true, ...options });

test('titleFromFilename: the file name minus extension, - and _ as spaces, first letter upper-cased', () => {
  assert.equal(titleFromFilename('the-quiet-tide.txt'), 'The quiet tide');
  assert.equal(titleFromFilename('night_train-to_dawn.txt'), 'Night train to dawn');
  assert.equal(titleFromFilename('كتاب_الليل.txt'), 'كتاب الليل');
  assert.equal(titleFromFilename('already Fine.TXT'), 'Already Fine');
  assert.equal(titleFromFilename('a.b.c.txt'), 'A.b.c');
  assert.equal(titleFromFilename('émile_zola.txt'), 'Émile zola');
  assert.equal(titleFromFilename('--double__gap--.txt'), 'Double gap');
  assert.equal(titleFromFilename('\u{1f600}-smile.txt'), '\u{1f600} smile', 'a first character outside the BMP is not split');
  assert.equal(titleFromFilename('.txt'), 'Untitled');
  assert.equal(titleFromFilename('---.txt'), 'Untitled');
});

test('parseSourceName: percent-encoded, NFC, at most 255 characters, a name and never a path', () => {
  assert.deepEqual(parseSourceName(encodedName('the-quiet-tide.txt')), { filename: 'the-quiet-tide.txt', title: 'The quiet tide', format: 'txt' });
  assert.deepEqual(parseSourceName(encodedName('كتاب_الليل.txt')), { filename: 'كتاب_الليل.txt', title: 'كتاب الليل', format: 'txt' });
  assert.deepEqual(parseSourceName(encodedName('cafe\u0301.txt')), { filename: 'caf\u00e9.txt', title: 'Caf\u00e9', format: 'txt' }, 'NFC');
  assert.deepEqual(parseSourceName(encodedName('C:\\Users\\me\\story.txt')), { filename: 'story.txt', title: 'Story', format: 'txt' }, 'a directory part is dropped');
  assert.deepEqual(parseSourceName(encodedName('../../etc/story.TXT')), { filename: 'story.TXT', title: 'Story', format: 'txt' });
  assert.deepEqual(parseSourceName(encodedName(`${'a'.repeat(MAX_FILENAME_LENGTH - 4)}.txt`))?.valueOf(), { filename: `${'a'.repeat(MAX_FILENAME_LENGTH - 4)}.txt`, title: `A${'a'.repeat(MAX_FILENAME_LENGTH - 5)}`, format: 'txt' });
  assert.equal(parseSourceName(encodedName(`${'a'.repeat(MAX_FILENAME_LENGTH - 3)}.txt`)), 'invalid', '256 characters');
  for (const header of [null, '', '%', '%E0%A4%A', '%ZZ', '%C3%28', encodedName('\u0000.txt'), encodedName('bad\nname.txt'), encodedName('dir/'), encodedName('/')]) {
    assert.equal(parseSourceName(header), 'invalid', JSON.stringify(header));
  }
  for (const filename of ['book.docx', 'book.mobi', 'book', 'txt', 'book.txt.exe', 'book.txt ', 'book.epub.zip']) assert.equal(parseSourceName(encodedName(filename)), 'unsupported', filename);
  // DES-0002: the extension chooses the format.
  assert.deepEqual(parseSourceName(encodedName('The-Lantern_Walk.EPUB')), { filename: 'The-Lantern_Walk.EPUB', title: 'The Lantern Walk', format: 'epub' });
  assert.deepEqual(parseSourceName(encodedName('river.pdf')), { filename: 'river.pdf', title: 'River', format: 'pdf' });
});

test('accept: a valid file is staged, hashed and queued, and the runner is told', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const outcome = await h.imports.accept({ filename: encodedName('the-quiet-tide.txt'), contentLength: bytes.length, body: bodyOf(bytes, 100) });
  assert.equal(outcome.kind, 'accepted');
  if (outcome.kind !== 'accepted') return;
  assert.equal(outcome.data.state, 'validating');
  assert.deepEqual(readFileSync(stagedOriginal(h.root, outcome.data.import_id)), bytes, 'the staged original is the upload');

  const book = h.db.prepare('SELECT * FROM books WHERE id = ?').get(outcome.data.book_id) as Record<string, unknown>;
  assert.equal(book.profile_id, PROFILE);
  assert.equal(book.format, 'txt');
  assert.equal(book.content_hash, sha256(bytes));
  assert.equal(book.byte_size, bytes.length);
  assert.equal(book.source_filename, 'the-quiet-tide.txt');
  assert.equal(book.source_title, 'The quiet tide');
  assert.equal(book.edited_title, null);
  assert.equal(book.state, 'validating');
  assert.equal(book.reading_status, 'to_read');
  assert.match(String(book.added_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  const job = jobRow(h.db, outcome.data.import_id);
  assert.equal(job?.book_id, outcome.data.book_id);
  assert.equal(job?.state, 'queued');
  assert.equal(job?.attempts, 0);
  assert.equal(job?.reserved_bytes, reservationFor(bytes.length), '2 x size + 1 MiB');
  assert.equal(h.wakes.count, 1);
  await h.close();
});

test('accept: identical bytes report the existing book and create nothing, whatever the file is called', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const first = await h.imports.accept({ filename: encodedName('one.txt'), contentLength: bytes.length, body: bodyOf(bytes) });
  assert.equal(first.kind, 'accepted');
  if (first.kind !== 'accepted') return;
  for (const name of ['one.txt', 'another-name.txt']) {
    const again = await h.imports.accept({ filename: encodedName(name), contentLength: null, body: bodyOf(bytes) });
    assert.deepEqual(again, { kind: 'duplicate', data: { duplicate_of: first.data.book_id } }, 'also while the first is still being validated');
  }
  assert.equal(count(h.db, 'books'), 1);
  assert.equal(count(h.db, 'jobs'), 1);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), [first.data.import_id], 'the duplicates left nothing in staging');
  assert.equal(h.wakes.count, 1);

  const other = await h.imports.accept({ filename: encodedName('one.txt'), contentLength: null, body: bodyOf(Buffer.concat([bytes, Buffer.from('More.\n')])) });
  assert.equal(other.kind, 'accepted', 'different bytes are a different book (UPL-09)');
  assert.equal(count(h.db, 'books'), 2);
  await h.close();
});

test('accept: a file over the limit is refused while streaming, and nothing is kept', async () => {
  const h = harness();
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(chunk);
      if (pulled > (TXT_MAX_BYTES + OVERRUN.bytes) / chunk.length + 8) controller.close();
    },
  });
  const outcome = await h.imports.accept({ filename: encodedName('big.txt'), contentLength: null, body });
  assert.deepEqual(outcome, { kind: 'refused', status: 413, code: 'file_too_large', closeConnection: true });
  assert.ok(pulled <= (TXT_MAX_BYTES + OVERRUN.bytes) / chunk.length + 2, `it stopped reading soon after the limit and the bounded read-on past it (${pulled} MiB)`);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.equal(count(h.db, 'books'), 0);
  assert.equal(count(h.db, 'jobs'), 0);
  assert.equal(h.wakes.count, 0);
  await h.close();
});

test('accept: exactly the limit is accepted, one byte more is not', async () => {
  const h = harness();
  const exact = Buffer.alloc(TXT_MAX_BYTES, 0x61);
  assert.equal((await h.imports.accept({ filename: encodedName('exact.txt'), contentLength: exact.length, body: bodyOf(exact, 1024 * 1024) })).kind, 'accepted');
  const over = Buffer.alloc(TXT_MAX_BYTES + 1, 0x62);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('over.txt'), contentLength: null, body: bodyOf(over, 1024 * 1024) }), { kind: 'refused', status: 413, code: 'file_too_large', closeConnection: true });
  assert.equal(count(h.db, 'books'), 1);
  await h.close();
});

test('accept: a declared length over the limit is read up to the limit and the bounded read-on, then refused with the connection ended (R-0001/F3, T-0021)', async () => {
  const MIB = 1024 * 1024;
  const h = harness();
  const declared = TXT_MAX_BYTES + OVERRUN.bytes + 8 * MIB;
  const { body, state } = watched(declared, MIB);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('big.txt'), contentLength: declared, body }), { kind: 'refused', status: 413, code: 'file_too_large', closeConnection: true });
  assert.ok(state.read >= TXT_MAX_BYTES + OVERRUN.bytes, `the body was read up to the limit and the read-on past it before the answer (${state.read / MIB} MiB)`);
  assert.ok(state.read <= TXT_MAX_BYTES + OVERRUN.bytes + 2 * MIB, `and no further, give or take what the stream reads ahead (${state.read / MIB} MiB)`);
  assert.equal(state.ended, false, 'the rest of it is not read');
  assert.equal(state.cancelled, true, 'and is let go');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), [], 'nothing is staged');
  await h.close();
});

/** A body that records how much of it was read and whether it was read to its end. */
function watched(bytes: number, chunkSize = 64 * 1024) {
  const state = { read: 0, ended: false, cancelled: false };
  const chunk = new Uint8Array(chunkSize).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.read >= bytes) {
        state.ended = true;
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, bytes - state.read);
      controller.enqueue(size === chunkSize ? chunk : chunk.subarray(0, size));
      state.read += size;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

test('accept: a bad or unsupported file name is refused with nothing written, and the body is read to its end before the answer (R-0001/F3)', async () => {
  const h = harness();
  for (const [filename, status, code] of [
    [null, 400, 'invalid_request'],
    ['', 400, 'invalid_request'],
    ['%', 400, 'invalid_request'],
    [encodedName('book.docx'), 415, 'unsupported_format'],
    [encodedName('no-extension'), 415, 'unsupported_format'],
  ] as const) {
    const { body, state } = watched(5 * 1024 * 1024);
    assert.deepEqual(await h.imports.accept({ filename, contentLength: 5 * 1024 * 1024, body }), { kind: 'refused', status, code }, String(filename));
    assert.equal(state.ended, true, `${filename}: the body was read to its end, so the connection can carry on`);
    assert.equal(state.read, 5 * 1024 * 1024, `${filename}: every byte was read and none kept`);
    assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  }
  assert.equal(count(h.db, 'books'), 0);
  await h.close();
});

test('accept: not enough free disk reads the body to its end before answering 507, and keeps nothing (R-0001/F3)', async () => {
  const h = harness({ freeBytes: async () => 1024 });
  const { body, state } = watched(3 * 1024 * 1024);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('a.txt'), contentLength: 3 * 1024 * 1024, body }), { kind: 'refused', status: 507, code: 'disk_full' });
  assert.equal(state.ended, true);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  await h.close();
});

test('accept: a refused body that runs past the limit is read only up to the limit and the bounded read-on, then the answer ends the connection (R-0001/F3, T-0021)', async () => {
  const MIB = 1024 * 1024;
  const h = harness({ freeBytes: async () => 1024 });
  // A refused name could have been any format, so its body is read up to the largest limit (100 MiB, DES-0002).
  const LARGEST = Math.max(...Object.values(MAX_BYTES));
  const unsupported = watched(LARGEST + OVERRUN.bytes + 8 * MIB, MIB);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('book.docx'), contentLength: null, body: unsupported.body }), {
    kind: 'refused',
    status: 415,
    code: 'unsupported_format',
    closeConnection: true,
  });
  assert.ok(unsupported.state.read >= LARGEST + OVERRUN.bytes, `it read past the limit for the bounded read-on (${unsupported.state.read / MIB} MiB)`);
  assert.ok(unsupported.state.read <= LARGEST + OVERRUN.bytes + 2 * MIB, `and stopped there, give or take what the stream reads ahead (${unsupported.state.read / MIB} MiB)`);
  assert.equal(unsupported.state.ended, false);
  assert.equal(unsupported.state.cancelled, true, 'the rest of the body is let go');

  const noDisk = watched(TXT_MAX_BYTES + OVERRUN.bytes + 8 * MIB, MIB);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('big.txt'), contentLength: null, body: noDisk.body }), {
    kind: 'refused',
    status: 507,
    code: 'disk_full',
    closeConnection: true,
  });
  assert.ok(noDisk.state.read <= TXT_MAX_BYTES + OVERRUN.bytes + 2 * MIB, `507 too: it stopped reading at the limit and the read-on, give or take what the stream reads ahead (${noDisk.state.read / MIB} MiB)`);
  assert.equal(noDisk.state.ended, false);
  assert.equal(noDisk.state.cancelled, true);

  // Exactly the limit is not past it.
  const exact = watched(LARGEST, MIB);
  assert.deepEqual(await h.imports.accept({ filename: encodedName('book.docx'), contentLength: LARGEST, body: exact.body }), { kind: 'refused', status: 415, code: 'unsupported_format' });
  assert.equal(exact.state.ended, true);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  await h.close();
});

test('accept: not enough free disk is 507 disk_full, counting the jobs already queued, before anything is written', async () => {
  let free = 10 * 1024 * 1024 * 1024;
  const h = harness({ freeBytes: async () => free });
  const bytes = fixture('the-quiet-tide.txt');
  const send = (length: number | null = bytes.length) => h.imports.accept({ filename: encodedName('a.txt'), contentLength: length, body: bodyOf(bytes) });

  free = reservationFor(bytes.length) + DISK_HEADROOM_BYTES - 1;
  assert.deepEqual(await send(), { kind: 'refused', status: 507, code: 'disk_full' }, 'one byte short of the reservation plus headroom');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.equal(count(h.db, 'books'), 0);

  free = reservationFor(bytes.length) + DISK_HEADROOM_BYTES;
  assert.equal((await send()).kind, 'accepted', 'exactly enough');

  // The accepted job's reservation is still to be written to disk, so it counts against the next import.
  const second = await h.imports.accept({ filename: encodedName('b.txt'), contentLength: 5, body: bodyOf(Buffer.from('hello')) });
  assert.deepEqual(second, { kind: 'refused', status: 507, code: 'disk_full' });
  assert.equal(count(h.db, 'books'), 1);

  free = 1;
  assert.deepEqual(await send(null), { kind: 'refused', status: 507, code: 'disk_full' }, 'with no declared length the limit is reserved');
  await h.close();
});

test('accept: a write that fails with ENOSPC is disk_full and leaves nothing behind', async () => {
  const h = harness();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.from('some text'));
      controller.error(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
    },
  });
  assert.deepEqual(await h.imports.accept({ filename: encodedName('a.txt'), contentLength: null, body }), { kind: 'refused', status: 507, code: 'disk_full', closeConnection: true });
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.equal(count(h.db, 'books'), 0);
  await h.close();
});

test('accept: a body that fails half way leaves nothing behind and the error reaches the caller', async () => {
  const h = harness();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.from('some text'));
      controller.error(new Error('the client went away'));
    },
  });
  await assert.rejects(h.imports.accept({ filename: encodedName('a.txt'), contentLength: null, body }), /client went away/);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  assert.equal(count(h.db, 'books'), 0);
  await h.close();
});

test('accept: an empty body is accepted as a file, for the worker to reject', async () => {
  const h = harness();
  const outcome = await h.imports.accept({ filename: encodedName('empty.txt'), contentLength: 0, body: null });
  assert.equal(outcome.kind, 'accepted');
  if (outcome.kind !== 'accepted') return;
  assert.equal(readFileSync(stagedOriginal(h.root, outcome.data.import_id)).length, 0);
  assert.equal((h.db.prepare('SELECT content_hash FROM books').get() as { content_hash: string }).content_hash, sha256(Buffer.alloc(0)));
  await h.close();
});

test('accept: a failed or canceled book of the same bytes is replaced, not reported as a duplicate', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const first = await h.imports.accept({ filename: encodedName('a.txt'), contentLength: null, body: bodyOf(bytes) });
  assert.equal(first.kind, 'accepted');
  if (first.kind !== 'accepted') return;
  h.db.prepare("UPDATE books SET state = 'failed', error_code = 'not_utf8' WHERE id = ?").run(first.data.book_id);
  h.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(first.data.import_id);

  const again = await h.imports.accept({ filename: encodedName('a.txt'), contentLength: null, body: bodyOf(bytes) });
  assert.equal(again.kind, 'accepted');
  if (again.kind !== 'accepted') return;
  assert.notEqual(again.data.book_id, first.data.book_id);
  assert.equal(bookRow(h.db, first.data.book_id), undefined, 'the failed row is gone');
  assert.equal(jobRow(h.db, first.data.import_id), undefined, 'and so is its job');
  assert.equal(count(h.db, 'books'), 1);
  assert.equal(bookRow(h.db, again.data.book_id)?.state, 'validating');
  await h.close();
});

test('accept: a book is named by internal IDs only, whatever the file is called', async () => {
  const h = harness();
  const outcome = await h.imports.accept({ filename: encodedName('..\\..\\owner.lock.txt'), contentLength: null, body: bodyOf(Buffer.from('hello\n')) });
  assert.equal(outcome.kind, 'accepted');
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')).every((name) => /^[0-9a-f-]{36}$/.test(name)), true);
  assert.deepEqual(filesUnder(path.join(h.root, 'staging')).map((file) => path.basename(file)), ['original']);
  const row = h.db.prepare('SELECT source_filename FROM books').get() as { source_filename: string };
  assert.equal(row.source_filename, 'owner.lock.txt');
  await h.close();
});

test('accept: the same bytes arriving together make one book, not two (I3)', async () => {
  const h = harness();
  const bytes = fixture('the-quiet-tide.txt');
  const outcomes = await Promise.all(
    ['one', 'two', 'three', 'four'].map((name) => h.imports.accept({ filename: encodedName(`${name}.txt`), contentLength: bytes.length, body: bodyOf(bytes, 50) })),
  );
  const accepted = outcomes.filter((outcome) => outcome.kind === 'accepted');
  const duplicates = outcomes.filter((outcome) => outcome.kind === 'duplicate');
  assert.equal(accepted.length, 1);
  assert.equal(duplicates.length, 3);
  assert.equal(count(h.db, 'books'), 1);
  assert.equal(count(h.db, 'jobs'), 1);
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')).length, 1, 'only the accepted import is staged');
  await h.close();
});

test('accept: a refused upload that declares more than the limit is still read up to the limit and the bounded read-on, then answered with the connection ended (R-0001, T-0007 review F4, T-0021)', async () => {
  const MIB = 1024 * 1024;
  const h = harness();
  const LARGEST = Math.max(...Object.values(MAX_BYTES));
  for (const [filename, status, code] of [
    [encodedName('book.docx'), 415, 'unsupported_format'],
    [null, 400, 'invalid_request'],
  ] as const) {
    const declared = LARGEST + OVERRUN.bytes + 8 * MIB;
    const { body, state } = watched(declared, MIB);
    assert.deepEqual(await h.imports.accept({ filename, contentLength: declared, body }), { kind: 'refused', status, code, closeConnection: true }, String(filename));
    assert.ok(state.read >= LARGEST + OVERRUN.bytes, `${filename}: the body was read up to the limit and the read-on past it before the answer, not answered at once (${state.read / MIB} MiB)`);
    assert.ok(state.read <= LARGEST + OVERRUN.bytes + 2 * MIB, `${filename}: and no further, give or take what the stream reads ahead (${state.read / MIB} MiB)`);
    assert.equal(state.ended, false, `${filename}: the rest of it is not read`);
    assert.equal(state.cancelled, true, `${filename}: the rest of the body is let go`);
  }
  assert.deepEqual(entriesOf(path.join(h.root, 'staging')), []);
  await h.close();
});

/**
 * A body that goes quiet after `stallAt` bytes, for `stallMs` (for good when null), and then carries on to `bytes`: a client whose
 * tail is late. Records how much of it was read, whether to its end, and whether it was let go.
 */
function stalling(bytes: number, stallAt: number, stallMs: number | null, chunkSize = 1024 * 1024) {
  const state = { read: 0, ended: false, cancelled: false };
  const chunk = new Uint8Array(chunkSize).fill(0x61);
  let wake: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stalled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!stalled && state.read >= stallAt) {
        stalled = true;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (stallMs !== null) timer = setTimeout(resolve, stallMs);
        });
        if (state.cancelled) return;
      }
      if (state.read >= bytes) {
        state.ended = true;
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, bytes - state.read);
      controller.enqueue(size === chunkSize ? chunk : chunk.subarray(0, size));
      state.read += size;
    },
    cancel() {
      state.cancelled = true;
      clearTimeout(timer);
      wake?.();
    },
  });
  return { body, state };
}

test('accept: a client whose tail is late past the limit is read to its end before the answer, one that stops is let go at the time bound (R-0001/F3, T-0021)', async () => {
  const MIB = 1024 * 1024;
  const refused = { kind: 'refused', status: 413, code: 'file_too_large', closeConnection: true };
  // Declared past the limit (refused once it is read up to it) and not declared (refused while it is staged): both read on.
  for (const [how, declared] of [['declared', true], ['not declared', false]] as const) {
    const total = TXT_MAX_BYTES + 4 * MIB;
    const contentLength = declared ? total : null;

    const late = harness({ overrun: { bytes: 8 * MIB, ms: 10_000 } });
    const tail = stalling(total, TXT_MAX_BYTES + MIB, 300);
    assert.deepEqual(await late.imports.accept({ filename: encodedName('big.txt'), contentLength, body: tail.body }), refused, how);
    assert.equal(tail.state.ended, true, `${how}: the late tail was waited for and read, so the answer goes to a client that has finished writing`);
    assert.equal(tail.state.cancelled, false, how);
    assert.deepEqual(entriesOf(path.join(late.root, 'staging')), [], how);
    await late.close();

    const quiet = harness({ overrun: { bytes: 8 * MIB, ms: 200 } });
    const stopped = stalling(total, TXT_MAX_BYTES + MIB, null);
    const started = Date.now();
    assert.deepEqual(await quiet.imports.accept({ filename: encodedName('big.txt'), contentLength, body: stopped.body }), refused, how);
    const waited = Date.now() - started;
    assert.ok(waited >= 150 && waited < 10_000, `${how}: it waited for the time bound and no longer (${waited} ms)`);
    assert.equal(stopped.state.ended, false, how);
    assert.equal(stopped.state.cancelled, true, `${how}: and let the rest go`);
    assert.deepEqual(entriesOf(path.join(quiet.root, 'staging')), [], how);
    await quiet.close();
  }
});

test('accept: a body that never ends is read on past the limit by the byte bound only, however long the time bound (R-0001/F3, T-0021)', async () => {
  const MIB = 1024 * 1024;
  const h = harness({ overrun: { bytes: 2 * MIB, ms: 60_000 } });
  const LARGEST = Math.max(...Object.values(MAX_BYTES));
  for (const [filename, limit] of [[encodedName('book.docx'), LARGEST], [encodedName('big.txt'), TXT_MAX_BYTES]] as const) {
    const endless = watched(Infinity, MIB);
    const outcome = await h.imports.accept({ filename, contentLength: null, body: endless.body });
    assert.equal(outcome.kind, 'refused', filename);
    assert.equal('closeConnection' in outcome && outcome.closeConnection, true, filename);
    assert.ok(endless.state.read >= limit + 2 * MIB && endless.state.read <= limit + 4 * MIB, `${filename}: read ${endless.state.read / MIB} MiB: the limit, the read-on and what the stream reads ahead`);
    assert.equal(endless.state.cancelled, true, filename);
  }
  await h.close();
});

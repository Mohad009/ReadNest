// A book's details and the changes made to it (DES-0004, Behaviour 4 to 6; Interfaces; Failure; I23): the serial saver, a status or
// favourite change on a stale revision, a membership change, the title and author rules and conflict verdicts, and the client's
// requests. The screens themselves are exercised by AC-004-6.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BookDetail, BookProgress } from '../src/lib/contracts.ts';
import { ApiFailure, createApiClient } from '../src/features/api/client.ts';
import {
  SerialSaver,
  bookFieldsJob,
  changeFailureMessage,
  checkBookText,
  clockTime,
  intendedText,
  isBookRecord,
  isRetryable,
  membershipJob,
  replayOf,
  resolveTextConflict,
  textProblem,
  type SaverView,
} from '../src/features/library/book-changes.ts';
import { capabilityRows, dateLabel } from '../src/features/library/format.ts';

type Book = BookDetail<BookProgress>;
const ID = '11111111-2222-4333-8444-555555555555';
const COLLECTION = '9f8e7d6c-1111-4222-8333-444455556666';

const book = (over: Partial<Book> = {}): Book => ({
  id: ID,
  title: 'Harbour Lights',
  author: 'Mira Haddad',
  language: 'en',
  has_cover: false,
  direction_override: null,
  format: 'epub',
  state: 'ready',
  reading_status: 'to_read',
  favorite: false,
  revision: 2,
  collection_ids: [],
  content_hash: 'h',
  added_at: '2026-12-01T10:00:00.000Z',
  last_opened_at: null,
  progress: null,
  error_code: null,
  capabilities: null,
  source_title: 'The Lantern Walk',
  source_author: 'Readnest fixture authors',
  edited_title: 'Harbour Lights',
  edited_author: 'Mira Haddad',
  byte_size: 1234,
  ...over,
});

const conflict = (current: Book): ApiFailure => new ApiFailure('conflict', 409, 'revision_conflict', current);
const refused = (status = 422): ApiFailure => new ApiFailure('http', status, status === 422 ? 'invalid_text' : null);
const stopped = (): ApiFailure => new ApiFailure('runtime_stopped', 0, null);

function ids(): () => string {
  let n = 0;
  return () => `op-${++n}`;
}

type Sent = { id: string; request: { operation_id: string; expected_revision: number; reading_status?: string; favorite?: boolean } };
function fakeApi(answers: (Error | Book)[]) {
  const sent: Sent[] = [];
  return {
    sent,
    updateBook: async (id: string, request: Sent['request']): Promise<Book> => {
      sent.push({ id, request });
      const next = answers.shift();
      if (next === undefined) throw new Error('no answer left');
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('the saver runs jobs one at a time, in the order they were added, and ends Saved', async () => {
  const views: SaverView[] = [];
  const saver = new SerialSaver((view) => views.push(view));
  const log: string[] = [];
  let release: () => void = () => {};
  saver.enqueue(async () => {
    log.push('a:start');
    await new Promise<void>((resolve) => (release = resolve));
    log.push('a:end');
  });
  saver.enqueue(async () => {
    log.push('b');
  });
  await Promise.resolve();
  assert.deepEqual(log, ['a:start'], 'b waits for a');
  release();
  await saver.drain();
  assert.deepEqual(log, ['a:start', 'a:end', 'b']);
  assert.equal(saver.view.state, 'saved');
  assert.deepEqual(views.map((v) => v.state), ['saving', 'saved']);
});

test('a job that gets no answer pauses the saver with Needs attention; Retry runs the same job again and then the ones behind it', async () => {
  const saver = new SerialSaver(() => {});
  const log: string[] = [];
  let attempts = 0;
  saver.enqueue(async () => {
    attempts += 1;
    log.push(`first:${attempts}`);
    if (attempts === 1) throw stopped();
  });
  saver.enqueue(async () => {
    log.push('second');
  });
  await saver.drain();
  assert.equal(saver.view.state, 'attention');
  assert.equal(saver.view.retryable, true);
  assert.deepEqual(log, ['first:1'], 'the job behind it is held back');
  saver.retry();
  await saver.drain();
  assert.deepEqual(log, ['first:1', 'first:2', 'second']);
  assert.equal(saver.view.state, 'saved');
});

test('a refused job is dropped, the ones behind it still go, and the end is Needs attention without Retry', async () => {
  const saver = new SerialSaver(() => {});
  const log: string[] = [];
  saver.enqueue(async () => {
    throw refused(404);
  });
  saver.enqueue(async () => {
    log.push('second');
  });
  await saver.drain();
  assert.deepEqual(log, ['second']);
  assert.equal(saver.view.state, 'attention');
  assert.equal(saver.view.retryable, false);
  assert.equal(saver.view.failure?.status, 404);
  saver.retry();
  assert.equal(saver.view.state, 'idle', 'Retry on a refusal only dismisses it');
});

test('a disposed saver reports nothing more', async () => {
  const views: SaverView[] = [];
  const saver = new SerialSaver((view) => views.push(view));
  saver.dispose();
  saver.enqueue(async () => {});
  await saver.drain();
  assert.deepEqual(views, []);
});

test('a status change goes on the revision the book has, with a new operation ID', async () => {
  const api = fakeApi([book({ revision: 3, reading_status: 'finished' })]);
  const held = { revision: 2 };
  await bookFieldsJob(api, ID, { reading_status: 'finished' }, { current: () => held.revision, adopt: (b) => (held.revision = b.revision) }, ids())();
  assert.deepEqual(api.sent[0], { id: ID, request: { operation_id: 'op-1', expected_revision: 2, reading_status: 'finished' } });
  assert.equal(held.revision, 3);
});

test('a status or favourite change that meets a revision conflict is sent again on the current revision, as the latest intent (no question asked)', async () => {
  const api = fakeApi([conflict(book({ revision: 5, favorite: false })), book({ revision: 6, favorite: true })]);
  const held = { revision: 2 };
  await bookFieldsJob(api, ID, { favorite: true }, { current: () => held.revision, adopt: (b) => (held.revision = b.revision) }, ids())();
  assert.equal(api.sent.length, 2);
  assert.deepEqual(api.sent[0]?.request, { operation_id: 'op-1', expected_revision: 2, favorite: true });
  assert.deepEqual(api.sent[1]?.request, { operation_id: 'op-2', expected_revision: 5, favorite: true }, 'another revision is another request');
  assert.equal(held.revision, 6);
});

test('a change that got no answer is retried as the same request (same operation ID and revision), even when the book has moved on since', async () => {
  const api = fakeApi([stopped(), book({ revision: 3 })]);
  const held = { revision: 2 };
  const job = bookFieldsJob(api, ID, { reading_status: 'reading' }, { current: () => held.revision, adopt: (b) => (held.revision = b.revision) }, ids());
  await assert.rejects(job(), (error: unknown) => error instanceof ApiFailure && error.kind === 'runtime_stopped');
  held.revision = 9;
  await job();
  assert.deepEqual(api.sent[1]?.request, api.sent[0]?.request, 'the retry replays the first request');
});

test('conflicts that never end are not followed for ever', async () => {
  const answers = Array.from({ length: 20 }, (_, n) => conflict(book({ revision: 10 + n })));
  const api = fakeApi(answers);
  await assert.rejects(bookFieldsJob(api, ID, { favorite: true }, { current: () => 1, adopt: () => {} }, ids())(), (error: unknown) => error instanceof ApiFailure && error.kind === 'conflict');
  assert.ok(api.sent.length <= 6);
});

test('a collection choice is one idempotent request that keeps its operation ID for a retry', async () => {
  const seen: string[] = [];
  const api = {
    addToCollection: async (c: string, b: string, r: { operation_id: string }) => {
      seen.push(`add ${c} ${b} ${r.operation_id}`);
      if (seen.length === 1) throw stopped();
      return { collection_id: c, book_id: b, member: true };
    },
    removeFromCollection: async (c: string, b: string, r: { operation_id: string }) => {
      seen.push(`remove ${c} ${b} ${r.operation_id}`);
      return { collection_id: c, book_id: b, member: false };
    },
  };
  const add = membershipJob(api, COLLECTION, ID, true, ids());
  await assert.rejects(add());
  await add();
  assert.deepEqual(seen, [`add ${COLLECTION} ${ID} op-1`, `add ${COLLECTION} ${ID} op-1`]);
  await membershipJob(api, COLLECTION, ID, false, ids())();
  assert.equal(seen[2], `remove ${COLLECTION} ${ID} op-1`);
});

test('a title is 1 to 500 characters, an author 0 to 500, and neither has a control character (DES-0004, Behaviour 6)', () => {
  assert.deepEqual(checkBookText({ title: '  Harbour Lights  ', author: '' }), { title: 'Harbour Lights', author: '' });
  assert.deepEqual(checkBookText({ title: 'x', author: ' Mira ' }), { title: 'x', author: 'Mira' });
  assert.deepEqual(checkBookText({ title: '   ', author: 'a' }), { problem: 'Enter a title.', field: 'title' });
  assert.equal('problem' in checkBookText({ title: 'a'.repeat(500), author: 'b'.repeat(500) }), false);
  assert.equal('problem' in checkBookText({ title: 'a'.repeat(501), author: '' }), true);
  assert.equal('problem' in checkBookText({ title: 'a', author: 'b'.repeat(501) }), true);
  assert.equal('problem' in checkBookText({ title: '\u{1F600}'.repeat(500), author: '' }), false, 'characters are counted by code point');
  assert.equal((checkBookText({ title: 'two\nlines', author: '' }) as { field: string }).field, 'title');
  assert.equal((checkBookText({ title: 'a', author: 'tab\there' }) as { field: string }).field, 'author');
  assert.deepEqual(checkBookText({ title: 'Café', author: '' }), { title: 'Café', author: '' }, 'NFC, as the runtime keeps it');
});

test('what a title or author change leaves the book showing: null is the file value, an empty author is no author', () => {
  const b = book();
  assert.deepEqual(intendedText({ title: null, author: null }, b), { title: 'The Lantern Walk', author: 'Readnest fixture authors' });
  assert.deepEqual(intendedText({ author: '' }, b), { author: '' });
  assert.deepEqual(intendedText({}, b), {});
  assert.deepEqual(intendedText({ author: null }, book({ source_author: null })), { author: '' });
});

test('another tab changed the title this tab is setting: ask with both versions; the same title is saved already; a status change is not a conflict', () => {
  const base = { title: 'Harbour Lights', author: 'Mira Haddad' };
  const mine = { title: 'Evening Harbour' };
  const theirs = book({ title: 'Lamps on the Quay', revision: 4 });
  const verdict = resolveTextConflict(mine, base, theirs);
  assert.deepEqual(verdict, { kind: 'ask', rows: [{ field: 'Title', theirs: 'Lamps on the Quay', mine: 'Evening Harbour' }] });
  assert.deepEqual(resolveTextConflict({ title: 'Lamps on the Quay' }, base, theirs), { kind: 'same' });
  assert.deepEqual(resolveTextConflict(mine, base, book({ reading_status: 'finished', revision: 4 })), { kind: 'resend' }, 'only a status moved: send again on the current revision');
  assert.deepEqual(resolveTextConflict({ title: 'Evening Harbour', author: 'Z' }, base, book({ author: 'Other', revision: 4 })), { kind: 'ask', rows: [{ field: 'Author', theirs: 'Other', mine: 'Z' }] }, 'only the field that conflicts is listed');
  const original = resolveTextConflict({ title: null, author: null }, base, book({ title: 'Lamps on the Quay', revision: 4 }));
  assert.deepEqual(original, { kind: 'ask', rows: [{ field: 'Title', theirs: 'Lamps on the Quay', mine: 'The Lantern Walk' }] }, 'Use original details conflicts like a typed title');
});

test('a 409 carries the book as the other tab left it, and only a book is taken for one', () => {
  assert.equal(isBookRecord(book()), true);
  assert.equal(isBookRecord({ id: 'c', name: 'Weekend', revision: 1, book_count: 0 }), false);
  assert.equal(isBookRecord(null), false);
});

test('the words of a failed change and whether Retry can help', () => {
  assert.equal(isRetryable(stopped()), true);
  assert.equal(isRetryable(new ApiFailure('http', 503, null)), true);
  assert.equal(isRetryable(refused()), false);
  assert.match(changeFailureMessage(stopped()), /isn't running/);
  assert.match(changeFailureMessage(refused(404)), /not in your library any more/);
  assert.match(changeFailureMessage(refused(422)), /control characters/);
});

test('the time of the other tab\'s version is hours and minutes', () => {
  assert.equal(clockTime(new Date(2026, 11, 3, 14, 2), 'en-GB'), '14:02');
});

test('the client sends a book change, and a collection choice, as DES-0004 Interfaces says', async () => {
  const seen: { path: string; init?: RequestInit }[] = [];
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    const body = path.includes('/books/') && path.startsWith('/api/collections') ? { collection_id: COLLECTION, book_id: ID, member: init?.method === 'PUT' } : book();
    return new Response(JSON.stringify({ data: body, meta: { request_id: 'r' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  await api.updateBook(ID, { operation_id: 'o1', expected_revision: 2, title: null, reading_status: 'finished' });
  assert.equal(seen[0]?.path, `/api/books/${ID}`);
  assert.equal(seen[0]?.init?.method, 'PATCH');
  assert.deepEqual(JSON.parse(seen[0]?.init?.body as string), { operation_id: 'o1', expected_revision: 2, title: null, reading_status: 'finished' });
  assert.deepEqual(await api.addToCollection(COLLECTION, ID, { operation_id: 'o2' }), { collection_id: COLLECTION, book_id: ID, member: true });
  assert.equal(seen[1]?.path, `/api/collections/${COLLECTION}/books/${ID}`);
  assert.equal(seen[1]?.init?.method, 'PUT');
  assert.equal((await api.removeFromCollection(COLLECTION, ID, { operation_id: 'o3' })).member, false);
  assert.equal(seen[2]?.init?.method, 'DELETE');
  assert.deepEqual(JSON.parse(seen[2]?.init?.body as string), { operation_id: 'o3' });
});

test('a book change on a stale revision rejects with a conflict that carries the book', async () => {
  const current = book({ revision: 7 });
  const api = createApiClient(async () => new Response(JSON.stringify({ error: { code: 'revision_conflict', message: 'm' }, data: { current }, request_id: 'r' }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(api.updateBook(ID, { operation_id: 'o', expected_revision: 1, favorite: true }), (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.equal(error.kind, 'conflict');
    assert.deepEqual(error.current, current);
    return true;
  });
});

test('the details name what the reader offers for each format (DES-0004, Behaviour 6; DES-0003)', () => {
  const by = (format: 'txt' | 'epub' | 'pdf') => Object.fromEntries(capabilityRows(format).map((row) => [row.name, row.available]));
  assert.deepEqual(by('txt'), { Bookmarks: true, Highlights: true, Notes: true, Search: true });
  assert.deepEqual(by('epub'), { Bookmarks: true, Highlights: true, Notes: true, Search: true });
  assert.deepEqual(by('pdf'), { Bookmarks: true, Highlights: false, Notes: false, Search: true });
  assert.match(capabilityRows('pdf')[1]?.note ?? '', /PDF/);
  assert.equal(dateLabel(null), 'Never');
  assert.equal(dateLabel('not a date'), 'Never');
  assert.match(dateLabel('2026-12-02T10:00:00.000Z', 'en-GB'), /2 Dec 2026/);
});

test('Retry of a failed edit replays that edit, never "use original details" (T-0027 review F1)', () => {
  const base = { title: 'A', author: 'Mira Haddad' };
  const edit = { title: 'B' };
  const problem = textProblem(stopped(), edit, base);
  assert.equal(problem.retry, true);
  // The page's Retry sends this: the failed change, not { title: null, author: null }.
  assert.deepEqual(replayOf(problem), { change: { title: 'B' }, base });
  // A refused change has no Retry, and no problem has nothing to replay.
  assert.equal(replayOf(textProblem(refused(), edit, base)), null);
  assert.equal(replayOf(null), null);
});

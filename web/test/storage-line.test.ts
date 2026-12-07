// The sidebar's storage line (DES-0004, Behaviour 9 and Failure): the client's two requests, the words of the line, and what the
// watch over GET /api/deletions does: reads again while a deletion is pending, stops when none is, reports a failed cleanup and a
// Retry that did not work, and never takes a list it could not read for "nothing is pending". The runtime's side is deletions.test.ts.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ApiFailure, createApiClient } from '../src/features/api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../src/features/api/messages.ts';
import { forgetGoneBooks, isBookGone, onApiNotFound } from '../src/features/api/gone-books.ts';
import type { DeletionEntry } from '../src/lib/contracts.ts';
import {
  FAILED_HINT,
  POLL_MS,
  countsOf,
  createDeletionsWatch,
  failedLine,
  removingLine,
  retryProblem,
  type DeletionsView,
} from '../src/features/library/deletions-watch.ts';

const A = '7c1f0e0a-2b3d-4c5e-8f60-718293a4b5c6';
const B = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

afterEach(() => forgetGoneBooks());

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const error = (code: string) => ({ error: { code, message: 'x' }, meta: { request_id: 'r' } });
const entry = (book_id: string, state: 'pending' | 'failed', attempts = 0): DeletionEntry => ({ book_id, title: `Book ${book_id.slice(0, 2)}`, state, error_code: state === 'failed' ? 'cleanup_failed' : null, attempts });

// ---- The client ----

test('listDeletions reads GET /api/deletions and returns the entries', async () => {
  const seen: { path: string; init: RequestInit | undefined }[] = [];
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    return jsonResponse(200, { data: [entry(A, 'pending'), entry(B, 'failed', 2)], meta: { request_id: 'r' } });
  });
  assert.deepEqual(await api.listDeletions(), [entry(A, 'pending'), entry(B, 'failed', 2)]);
  assert.equal(seen[0].path, '/api/deletions');
  assert.equal(seen[0].init?.method, undefined, 'a plain GET');
});

test('retryDeletion posts the operation ID to the book\'s retry route and returns the 202 answer', async () => {
  const seen: { path: string; init: RequestInit | undefined }[] = [];
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    return jsonResponse(202, { data: { book_id: A, state: 'pending' }, meta: { request_id: 'r' } });
  });
  assert.deepEqual(await api.retryDeletion(A, { operation_id: 'op-1-abcdef' }), { book_id: A, state: 'pending' });
  assert.equal(seen[0].path, `/api/deletions/${A}/retry`);
  assert.equal(seen[0].init?.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].init?.body as string), { operation_id: 'op-1-abcdef' });
});

test('a refused retry rejects with the runtime\'s code, and a 404 there is not taken for a deleted book', async () => {
  const heard: string[] = [];
  const stop = onApiNotFound((path) => heard.push(path));
  try {
    const gone = createApiClient(async () => jsonResponse(404, error('not_found')));
    await assert.rejects(gone.retryDeletion(A, { operation_id: 'op-2-abcdef' }), (failure: ApiFailure) => failure.status === 404 && failure.code === 'not_found');
    assert.equal(isBookGone(A), false, 'a deletion that finished is not a book the tab was reading');
    const busy = createApiClient(async () => jsonResponse(409, error('not_retryable')));
    await assert.rejects(busy.retryDeletion(A, { operation_id: 'op-3-abcdef' }), (failure: ApiFailure) => failure.status === 409 && failure.code === 'not_retryable');
    const stopped = createApiClient(async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(stopped.listDeletions(), (failure: ApiFailure) => failure.kind === 'runtime_stopped');
  } finally {
    stop();
  }
  assert.deepEqual(heard, [`/api/deletions/${A}/retry`]);
});

// ---- The words ----

test('the line says Removing N book(s)… and N deleted book(s) could not be fully removed from this PC.', () => {
  assert.equal(removingLine(1), 'Removing 1 book…');
  assert.equal(removingLine(3), 'Removing 3 books…');
  assert.equal(failedLine(1), '1 deleted book could not be fully removed from this PC.');
  assert.equal(failedLine(2), '2 deleted books could not be fully removed from this PC.');
  assert.match(FAILED_HINT, /next time it starts/, 'it says the runtime tries again at its next start');
});

test('countsOf counts the pending and the failed entries, and nothing before the first answer', () => {
  const base: DeletionsView = { entries: null, unreadable: false, retrying: false, problem: null, failedAgain: false };
  assert.deepEqual(countsOf(base), { pending: 0, failed: 0 });
  assert.deepEqual(countsOf({ ...base, entries: [entry(A, 'pending'), entry(B, 'failed')] }), { pending: 1, failed: 1 });
  assert.deepEqual(countsOf({ ...base, entries: [] }), { pending: 0, failed: 0 });
});

test('a Retry that failed says why in the screen\'s words, with nothing of the runtime\'s own; a deletion that finished needs no word', () => {
  assert.equal(retryProblem(new ApiFailure('runtime_stopped', 0, null)), RUNTIME_STOPPED_MESSAGE);
  assert.equal(retryProblem(new ApiFailure('session_expired', 401, 'session_expired')), SESSION_EXPIRED_MESSAGE);
  assert.match(retryProblem(new ApiFailure('http', 500, 'cleanup_failed')) ?? '', /could not try again just now/);
  assert.equal(retryProblem(new ApiFailure('http', 422, 'invalid_request')), 'Readnest could not try again (error 422).');
  assert.equal(retryProblem(new ApiFailure('http', 404, 'not_found')), null);
  assert.equal(retryProblem(new ApiFailure('http', 409, 'not_retryable')), null);
});

// ---- The watch ----

type Timer = { run: () => void; ms: number; cleared: boolean };

/** A watch over a scripted runtime: each read takes the next scripted answer (the last one repeats), a timer runs only when asked to. */
function harness(reads: (DeletionEntry[] | Error | Promise<DeletionEntry[]>)[], retries: (Error | 'ok')[] = []) {
  const views: DeletionsView[] = [];
  const timers: Timer[] = [];
  const retried: { book_id: string; operation_id: string }[] = [];
  let read = 0;
  let retry = 0;
  const api = {
    listDeletions: async (): Promise<DeletionEntry[]> => {
      const next = reads[Math.min(read, reads.length - 1)];
      read += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    retryDeletion: async (book_id: string, request: { operation_id: string }) => {
      retried.push({ book_id, operation_id: request.operation_id });
      const next = retries[Math.min(retry, retries.length - 1)] ?? 'ok';
      retry += 1;
      if (next !== 'ok') throw next;
      return { book_id, state: 'pending' as const };
    },
  };
  let ids = 0;
  const watch = createDeletionsWatch({
    api,
    onView: (view) => views.push(view),
    newOperationId: () => `operation-${(ids += 1)}`,
    setTimer: (run, ms) => {
      const timer: Timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as Timer).cleared = true;
    },
  });
  const live = (): Timer[] => timers.filter((timer) => !timer.cleared && !('ran' in timer));
  /** Runs the one timer that is waiting, and lets its read finish. */
  const tick = async (): Promise<void> => {
    const waiting = live();
    assert.equal(waiting.length, 1, 'exactly one read is waiting');
    (waiting[0] as Timer & { ran?: true }).ran = true;
    waiting[0].run();
    await settle();
  };
  return { watch, views, timers, retried, live, tick, reads: () => read };
}

const settle = async (): Promise<void> => {
  for (let n = 0; n < 8; n += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

test('the first read shows what is pending; while any is, the list is read again, and when none is the line goes and nothing more is read', async () => {
  const h = harness([[entry(A, 'pending'), entry(B, 'pending')], [entry(B, 'pending')], []]);
  assert.equal(h.watch.view().entries, null, 'nothing is known before the first answer');
  h.watch.refresh();
  await settle();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 2, failed: 0 });
  assert.equal(h.live().length, 1);
  assert.equal(h.live()[0].ms, POLL_MS);
  await h.tick();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 1, failed: 0 });
  await h.tick();
  assert.deepEqual(h.watch.view().entries, []);
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 0 });
  assert.equal(h.live().length, 0, 'no pending deletion, no more reads');
  assert.equal(h.reads(), 3);
});

test('an empty first answer is quiet and never polls', async () => {
  const h = harness([[]]);
  h.watch.refresh();
  await settle();
  assert.deepEqual(h.watch.view(), { entries: [], unreadable: false, retrying: false, problem: null, failedAgain: false });
  assert.equal(h.timers.length, 0);
});

test('a pending deletion that fails shows as failed and stops the polling: Retry, or the next start, is what tries it again', async () => {
  const h = harness([[entry(A, 'pending')], [entry(A, 'failed', 1)]]);
  h.watch.refresh();
  await settle();
  await h.tick();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 1 });
  assert.equal(h.live().length, 0);
  assert.equal(h.watch.view().failedAgain, false, 'a failure this tab did not retry is not a second failure');
});

test('a list that could not be read keeps what was shown and says so; the first read failing says nothing; the next answer clears it', async () => {
  const first = harness([new TypeError('fetch failed'), [entry(A, 'failed', 1)]]);
  first.watch.refresh();
  await settle();
  assert.deepEqual(first.watch.view(), { entries: null, unreadable: false, retrying: false, problem: null, failedAgain: false }, 'no answer is no news');
  assert.equal(first.live().length, 0);
  first.watch.refresh();
  await settle();
  assert.deepEqual(countsOf(first.watch.view()), { pending: 0, failed: 1 });

  const h = harness([[entry(A, 'pending')], new TypeError('fetch failed'), new TypeError('fetch failed'), []]);
  h.watch.refresh();
  await settle();
  await h.tick();
  assert.equal(h.watch.view().unreadable, true);
  assert.deepEqual(countsOf(h.watch.view()), { pending: 1, failed: 0 }, 'the line still says what was last known');
  assert.equal(h.live().length, 1, 'it keeps trying while a deletion was pending');
  await h.tick();
  assert.equal(h.watch.view().unreadable, true);
  await h.tick();
  assert.equal(h.watch.view().unreadable, false);
  assert.deepEqual(h.watch.view().entries, []);
});

test('an answer to an older read never replaces the answer to a newer one', async () => {
  let release: (entries: DeletionEntry[]) => void = () => undefined;
  const slow = new Promise<DeletionEntry[]>((resolve) => {
    release = resolve;
  });
  const h = harness([slow, [entry(A, 'failed', 1)]]);
  h.watch.refresh();
  h.watch.refresh();
  await settle();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 1 });
  release([entry(A, 'pending')]);
  await settle();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 1 }, 'the late answer is dropped');
  assert.equal(h.live().length, 0, 'and it started no polling');
});

test('Retry asks for every failed deletion with its own operation ID, shows it pending, and reads the list', async () => {
  const h = harness([[entry(A, 'failed', 1), entry(B, 'failed', 3)], [entry(A, 'pending', 1), entry(B, 'pending', 3)], []]);
  h.watch.refresh();
  await settle();
  const before = h.views.length;
  const done = h.watch.retry();
  assert.equal(h.watch.view().retrying, true, 'the button is disabled while the requests are on their way');
  const second = h.watch.retry();
  assert.equal(h.retried.length, 1, 'a second Retry while one is running starts nothing');
  await second;
  await done;
  await settle();
  assert.deepEqual(h.retried, [
    { book_id: A, operation_id: 'operation-1' },
    { book_id: B, operation_id: 'operation-2' },
  ]);
  assert.equal(h.watch.view().retrying, false);
  assert.equal(h.watch.view().problem, null);
  assert.deepEqual(countsOf(h.watch.view()), { pending: 2, failed: 0 });
  assert.ok(h.views.length > before);
  await h.tick();
  assert.deepEqual(h.watch.view().entries, [], 'once the cleanup has run, the line is gone');
});

test('Retry with nothing failed sends nothing', async () => {
  const h = harness([[entry(A, 'pending')]]);
  h.watch.refresh();
  await settle();
  await h.watch.retry();
  assert.deepEqual(h.retried, []);
  assert.equal(h.watch.view().retrying, false);
});

test('a Retry that got no answer says so and is sent again with the same operation ID; one that was refused is not', async () => {
  const h = harness([[entry(A, 'failed', 1)]], [new ApiFailure('runtime_stopped', 0, null), new ApiFailure('http', 500, 'cleanup_failed'), new ApiFailure('http', 422, 'invalid_request'), 'ok']);
  h.watch.refresh();
  await settle();
  await h.watch.retry();
  assert.equal(h.watch.view().problem, RUNTIME_STOPPED_MESSAGE);
  assert.equal(h.watch.view().retrying, false, 'Retry is there to be chosen again');
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 1 }, 'the deletion is still reported failed');
  await h.watch.retry();
  assert.match(h.watch.view().problem ?? '', /could not try again just now/);
  await h.watch.retry();
  assert.equal(h.watch.view().problem, 'Readnest could not try again (error 422).');
  await h.watch.retry();
  assert.deepEqual(
    h.retried.map((sent) => sent.operation_id),
    ['operation-1', 'operation-1', 'operation-1', 'operation-2'],
    'the same request is sent while it got no answer; a refusal ends it, and the next Retry is a new one',
  );
});

test('a Retry for a deletion that has finished, or was tried again meanwhile, says nothing and reads the list', async () => {
  const h = harness([[entry(A, 'failed', 1)], []], [new ApiFailure('http', 404, 'not_found')]);
  h.watch.refresh();
  await settle();
  await h.watch.retry();
  await settle();
  assert.equal(h.watch.view().problem, null);
  assert.deepEqual(h.watch.view().entries, []);

  const again = harness([[entry(A, 'failed', 1)], [entry(A, 'pending', 1)]], [new ApiFailure('http', 409, 'not_retryable')]);
  again.watch.refresh();
  await settle();
  await again.watch.retry();
  await settle();
  assert.equal(again.watch.view().problem, null);
  assert.deepEqual(countsOf(again.watch.view()), { pending: 1, failed: 0 });
});

test('a deletion tried again from this tab that fails again is reported as failed again, and the next Retry clears that until it fails once more', async () => {
  const h = harness([[entry(A, 'failed', 1)], [entry(A, 'pending', 1)], [entry(A, 'failed', 2)], [entry(A, 'pending', 2)], [entry(A, 'failed', 3)]]);
  h.watch.refresh();
  await settle();
  await h.watch.retry();
  await settle();
  assert.equal(h.watch.view().failedAgain, false, 'still running');
  await h.tick();
  assert.deepEqual(countsOf(h.watch.view()), { pending: 0, failed: 1 });
  assert.equal(h.watch.view().failedAgain, true, 'one more attempt, and still failed');
  await h.watch.retry();
  assert.equal(h.watch.view().failedAgain, false);
  await settle();
  await h.tick();
  assert.equal(h.watch.view().failedAgain, true);
});

test('a problem with the last Retry goes away when no failed deletion is left', async () => {
  const h = harness([[entry(A, 'failed', 1)], [entry(A, 'failed', 1)], []], [new ApiFailure('runtime_stopped', 0, null)]);
  h.watch.refresh();
  await settle();
  await h.watch.retry();
  await settle();
  assert.equal(h.watch.view().problem, RUNTIME_STOPPED_MESSAGE, 'a list that still has the failed deletion keeps the problem');
  h.watch.refresh();
  await settle();
  assert.deepEqual(h.watch.view().entries, []);
  assert.equal(h.watch.view().problem, null);
});

test('after dispose nothing is shown and no read is waiting', async () => {
  const h = harness([[entry(A, 'pending')]]);
  h.watch.refresh();
  await settle();
  const shown = h.views.length;
  assert.equal(h.live().length, 1);
  h.watch.dispose();
  assert.equal(h.live().length, 0, 'the waiting read is canceled');
  h.watch.refresh();
  await h.watch.retry();
  await settle();
  assert.equal(h.views.length, shown);
});

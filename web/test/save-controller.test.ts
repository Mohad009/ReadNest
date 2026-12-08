// The save controller: the machine wired to a clock, a timer, the network and sessionStorage, here with fakes. It must send the
// body the server expects (DES-0001, Interfaces), hold the pending save in storage until the server acknowledges it, retry with
// the same operation_id, and take a failure as the right kind.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProgressSaved, ReadingLocator, SaveProgressRequest } from '../src/lib/contracts.ts';
import { ApiFailure } from '../src/features/api/client.ts';
import { createSaveController, failureOf, pendingKey, readPending, type PendingStorage } from '../src/features/reader/save-controller.ts';
import { describeSave, SAVE_INTERVAL_MS, type SaveState } from '../src/features/reader/save-machine.ts';

const BOOK = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const HASH = 'a'.repeat(64);

class MemoryStorage implements PendingStorage {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

type Call = { request: SaveProgressRequest<ReadingLocator>; keepalive: boolean; resolve: (saved: ProgressSaved) => void; reject: (error: unknown) => void };

function rig(initial = { revision: 0, savedOffset: null as number | null, pending: null as ReturnType<typeof readPending> }, storage: MemoryStorage | null = new MemoryStorage(), readOnly = false) {
  let clock = 1_000;
  let timer: { at: number; callback: () => void } | null = null;
  let ids = 0;
  const calls: Call[] = [];
  const states: SaveState[] = [];
  const controller = createSaveController(
    {
      bookId: BOOK,
      contentVersion: HASH,
      storage,
      now: () => clock,
      setTimer: (callback, ms) => {
        timer = { at: clock + ms, callback };
        return timer;
      },
      clearTimer: (handle) => {
        if (timer === handle) timer = null;
      },
      newOperationId: () => `op-${(ids += 1)}-abcdef`,
      put: (request, options) =>
        new Promise<ProgressSaved>((resolve, reject) => {
          calls.push({ request, keepalive: options.keepalive, resolve, reject });
        }),
      onChange: (state) => states.push(state),
      readOnly,
    },
    initial,
  );
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    controller,
    storage,
    calls,
    states,
    settle,
    advance: (ms: number) => {
      clock += ms;
      const due = timer;
      if (due !== null && due.at <= clock) {
        timer = null;
        due.callback();
      }
    },
    timerAt: () => (timer === null ? null : (timer as { at: number }).at - clock),
    label: () => describeSave(controller.state(), { runtimeStopped: 'runtime', sessionExpired: 'session' }).label,
  };
}

test('the first save is PUT with a TXT locator for this book version, the offset and the quote', async () => {
  const r = rig();
  r.controller.position({ offset: 42, quote: 'the quote' });
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0].request, {
    operation_id: 'op-1-abcdef',
    expected_revision: 0,
    reading_locator: { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 42 }, quote: 'the quote' },
  });
  assert.equal(r.calls[0].keepalive, false);
  assert.match(r.calls[0].request.operation_id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.ok(JSON.stringify(r.calls[0].request).length < 16 * 1024);
});

test('an empty quote is left out of the locator', () => {
  const r = rig();
  r.controller.position({ offset: 5, quote: '' });
  assert.equal('quote' in r.calls[0].request.reading_locator, false);
});

test('the pending save is held in sessionStorage until the server acknowledges it, then removed', async () => {
  const r = rig();
  r.controller.position({ offset: 42, quote: 'q' });
  const stored = JSON.parse(r.storage!.getItem(pendingKey(BOOK)) as string);
  assert.deepEqual(stored, { operation_id: 'op-1-abcdef', expected_revision: 0, offset: 42, quote: 'q', content_version: HASH });
  assert.equal(r.label(), 'Saving…');
  r.calls[0].resolve({ revision: 1, saved_at: '2026-11-16T10:00:00.000Z' });
  await r.settle();
  assert.equal(r.storage!.getItem(pendingKey(BOOK)), null);
  assert.equal(r.label(), 'Saved to this PC');
});

test('a failed save stays in sessionStorage and is retried with the same operation_id and body until it is acknowledged', async () => {
  const r = rig();
  r.controller.position({ offset: 42 });
  r.calls[0].reject(new ApiFailure('runtime_stopped', 0, null));
  await r.settle();
  assert.equal(r.label(), 'Not saved — retrying');
  assert.notEqual(r.storage!.getItem(pendingKey(BOOK)), null);
  assert.equal(r.timerAt(), 1000);
  r.advance(1000);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls[1].request, r.calls[0].request);
  r.calls[1].reject(new ApiFailure('session_expired', 401, 'session_expired'));
  await r.settle();
  assert.equal(r.timerAt(), 2000);
  r.advance(2000);
  assert.deepEqual(r.calls[2].request, r.calls[0].request);
  r.calls[2].resolve({ revision: 1, saved_at: 'x' });
  await r.settle();
  assert.equal(r.storage!.getItem(pendingKey(BOOK)), null);
  assert.equal(r.label(), 'Saved to this PC');
});

test('the 5 second rule: a second change waits for the timer, then goes out with the new revision', async () => {
  const r = rig();
  r.controller.position({ offset: 10 });
  r.calls[0].resolve({ revision: 1, saved_at: 'x' });
  await r.settle();
  r.advance(1000);
  r.controller.position({ offset: 99 });
  assert.equal(r.calls.length, 1);
  assert.equal(r.timerAt(), SAVE_INTERVAL_MS - 1000);
  r.advance(SAVE_INTERVAL_MS - 1000 - 1);
  assert.equal(r.calls.length, 1);
  r.advance(1);
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[1].request.expected_revision, 1);
  assert.equal((r.calls[1].request.reading_locator.position as { text_offset: number }).text_offset, 99);
});

test('flush sends at once in a keepalive request, and dispose keeps a failing save in storage for the next page', async () => {
  const r = rig();
  r.controller.position({ offset: 10 });
  r.calls[0].resolve({ revision: 1, saved_at: 'x' });
  await r.settle();
  r.controller.position({ offset: 70 });
  r.controller.flush();
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[1].keepalive, true);
  r.controller.dispose();
  r.calls[1].reject(new ApiFailure('runtime_stopped', 0, null));
  await r.settle();
  assert.deepEqual(readPending(r.storage, BOOK, HASH), { operation_id: r.calls[1].request.operation_id, expected_revision: 1, offset: 70 });
});

test('after dispose a late acknowledgement still clears the pending save', async () => {
  const r = rig();
  r.controller.position({ offset: 10 });
  r.controller.dispose();
  r.calls[0].resolve({ revision: 1, saved_at: 'x' });
  await r.settle();
  assert.equal(r.storage!.getItem(pendingKey(BOOK)), null);
});

test('a conflict answer is adopted: the next PUT builds on the server revision under a new operation_id', async () => {
  const r = rig({ revision: 1, savedOffset: 5, pending: null });
  r.controller.position({ offset: 300 });
  r.calls[0].reject(new ApiFailure('conflict', 409, 'revision_conflict', { revision: 6, locator: { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 9 } }, saved_at: 'x' }));
  await r.settle();
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[1].request.expected_revision, 6);
  assert.notEqual(r.calls[1].request.operation_id, r.calls[0].request.operation_id);
  assert.equal((r.calls[1].request.reading_locator.position as { text_offset: number }).text_offset, 300);
  assert.equal(JSON.parse(r.storage!.getItem(pendingKey(BOOK)) as string).operation_id, r.calls[1].request.operation_id);
});

test('a pending save from an earlier page of this tab is sent when the controller starts', () => {
  const storage = new MemoryStorage();
  storage.setItem(pendingKey(BOOK), JSON.stringify({ operation_id: 'earlier-op-1', expected_revision: 3, offset: 800, quote: 'z', content_version: HASH }));
  const pending = readPending(storage, BOOK, HASH);
  assert.deepEqual(pending, { operation_id: 'earlier-op-1', expected_revision: 3, offset: 800, quote: 'z' });
  const r = rig({ revision: 3, savedOffset: 100, pending }, storage);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].request.operation_id, 'earlier-op-1');
  assert.equal((r.calls[0].request.reading_locator.position as { text_offset: number }).text_offset, 800);
});

test('readPending ignores a save for another version of the book, damaged JSON and a missing store', () => {
  const storage = new MemoryStorage();
  storage.setItem(pendingKey(BOOK), JSON.stringify({ operation_id: 'earlier-op-1', expected_revision: 3, offset: 800, content_version: 'b'.repeat(64) }));
  assert.equal(readPending(storage, BOOK, HASH), null);
  storage.setItem(pendingKey(BOOK), '{not json');
  assert.equal(readPending(storage, BOOK, HASH), null);
  storage.setItem(pendingKey(BOOK), JSON.stringify({ operation_id: 5 }));
  assert.equal(readPending(storage, BOOK, HASH), null);
  assert.equal(readPending(null, BOOK, HASH), null);
});

test('without sessionStorage the save still goes to the server', () => {
  const r = rig(undefined, null);
  r.controller.position({ offset: 1 });
  assert.equal(r.calls.length, 1);
});

test('failureOf: an API failure keeps its kind, anything else counts as a stopped runtime', () => {
  assert.deepEqual(failureOf(new ApiFailure('session_expired', 401, 'session_expired')), { kind: 'session_expired' });
  assert.deepEqual(failureOf(new ApiFailure('runtime_stopped', 0, null)), { kind: 'runtime_stopped' });
  assert.deepEqual(failureOf(new ApiFailure('operation_reused', 409, 'operation_id_reused')), { kind: 'operation_reused' });
  assert.deepEqual(failureOf(new ApiFailure('http', 422, 'invalid_locator')), { kind: 'error', status: 422, code: 'invalid_locator' });
  assert.deepEqual(failureOf(new TypeError('x')), { kind: 'runtime_stopped' });
});

test('T-0081: a read-only controller (the hosted demo) keeps and sends nothing, and never retries', async () => {
  const pending = { operation_id: 'op-old-abcdef', expected_revision: 0, offset: 7, quote: 'old' } as unknown as ReturnType<typeof readPending>;
  const storage = new MemoryStorage();
  const r = rig({ revision: 0, savedOffset: null, pending }, storage, true);
  r.controller.position({ offset: 42, quote: 'the quote' });
  r.advance(SAVE_INTERVAL_MS * 3);
  r.controller.flush();
  r.controller.retryNow();
  await r.settle();
  assert.equal(r.calls.length, 0, 'no save is sent, not even the pending one');
  assert.equal(storage.items.size, 0, 'nothing is kept in sessionStorage');
  assert.equal(r.controller.state().status, 'idle', 'a pending save from an earlier page is not shown as "Saving…" (T-0081 review)');
  r.controller.dispose();
});

test('T-0081 review: a read-only controller starts idle even when the book has a saved position', () => {
  const r = rig({ revision: 3, savedOffset: 10, pending: null }, new MemoryStorage(), true);
  assert.equal(r.controller.state().status, 'idle', 'no "Saved to this PC" in a reader that saves nothing');
  r.controller.dispose();
});

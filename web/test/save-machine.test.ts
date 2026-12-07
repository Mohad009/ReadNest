// The save state machine (DES-0001, Behaviour 5 and "Failure, retry, conflict, concurrency and recovery"): at most one save every
// 5 seconds, a flush on hide, one operation_id per save across retries, back-off 1, 2, 4 ... 30 s, conflict adoption, and
// `Saved to this PC` only after an acknowledgement. The machine is pure, so these tests run it by hand with explicit times.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backoffMs,
  CONFLICTS_BEFORE_BACKOFF,
  describeSave,
  initialState,
  SAVE_INTERVAL_MS,
  start,
  step,
  type MachineDeps,
  type SaveEffect,
  type SaveEvent,
  type SaveState,
} from '../src/features/reader/save-machine.ts';

const messages = { runtimeStopped: 'runtime stopped', sessionExpired: 'session ended' };

function machine(initial: Parameters<typeof initialState>[0] = { revision: 0, savedOffset: null, pending: null }, at = 0) {
  let counter = 0;
  const deps: MachineDeps = { newOperationId: () => `operation-${(counter += 1)}` };
  const first = start(initialState(initial), at, deps);
  const run = {
    state: first.state,
    effects: first.effects as SaveEffect[],
    send(event: SaveEvent): SaveEffect[] {
      const result = step(run.state, event, deps);
      run.state = result.state;
      run.effects = result.effects;
      return result.effects;
    },
  };
  return run;
}

const sends = (effects: SaveEffect[]) => effects.filter((e): e is Extract<SaveEffect, { type: 'send' }> => e.type === 'send');
const persists = (effects: SaveEffect[]) => effects.filter((e): e is Extract<SaveEffect, { type: 'persist' }> => e.type === 'persist');
const label = (state: SaveState): string | null => describeSave(state, messages).label;

test('a book opened with nothing saved says nothing, one opened with a saved position says Saved to this PC', () => {
  assert.equal(label(machine().state), null);
  const saved = machine({ revision: 3, savedOffset: 120, pending: null });
  assert.equal(label(saved.state), 'Saved to this PC');
  assert.deepEqual(saved.effects, []);
});

test('the first change is sent at once with a new operation_id, expected_revision 0 and a persisted pending save', () => {
  const m = machine();
  const effects = m.send({ type: 'position', at: 100, position: { offset: 40, quote: 'abc' } });
  assert.deepEqual(persists(effects), [{ type: 'persist', save: { operation_id: 'operation-1', expected_revision: 0, offset: 40, quote: 'abc' } }]);
  assert.deepEqual(sends(effects).map((e) => [e.save.offset, e.keepalive]), [[40, false]]);
  assert.equal(m.state.inFlight, true);
  assert.equal(label(m.state), 'Saving…');
});

test('Saved to this PC appears only after the acknowledgement, and the pending save is cleared then', () => {
  const m = machine();
  m.send({ type: 'position', at: 100, position: { offset: 40 } });
  assert.notEqual(label(m.state), 'Saved to this PC');
  const effects = m.send({ type: 'acknowledged', at: 130, revision: 1 });
  assert.deepEqual(persists(effects), [{ type: 'persist', save: null }]);
  assert.equal(label(m.state), 'Saved to this PC');
  assert.equal(m.state.revision, 1);
  assert.equal(m.state.saved, 40);
  assert.equal(m.state.pending, null);
});

test('a second change within 5 seconds waits for the 5 s mark, and is then sent with the acknowledged revision', () => {
  const m = machine();
  m.send({ type: 'position', at: 1000, position: { offset: 10 } });
  m.send({ type: 'acknowledged', at: 1100, revision: 1 });
  const early = m.send({ type: 'position', at: 2000, position: { offset: 90 } });
  assert.deepEqual(early, []);
  assert.equal(m.state.wakeAt, 1000 + SAVE_INTERVAL_MS);
  assert.equal(label(m.state), 'Saving…');
  assert.deepEqual(m.send({ type: 'wake', at: 5999 }), []);
  const due = m.send({ type: 'wake', at: 6000 });
  assert.deepEqual(sends(due).map((e) => [e.save.offset, e.save.expected_revision, e.save.operation_id]), [[90, 1, 'operation-2']]);
});

test('many changes inside one interval send only the newest position', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 1 } });
  m.send({ type: 'acknowledged', at: 10, revision: 1 });
  for (let t = 100; t < 4000; t += 100) m.send({ type: 'position', at: t, position: { offset: t } });
  const effects = m.send({ type: 'wake', at: SAVE_INTERVAL_MS });
  assert.deepEqual(sends(effects).map((e) => e.save.offset), [3900]);
});

test('a change while a save is in flight is held, and sent after the acknowledgement once the interval allows', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  assert.deepEqual(m.send({ type: 'position', at: 7000, position: { offset: 50 } }), []);
  const effects = m.send({ type: 'acknowledged', at: 7100, revision: 1 });
  assert.deepEqual(sends(effects).map((e) => [e.save.offset, e.save.expected_revision]), [[50, 1]]);
});

test('a position the server already holds is not sent, and returning to it cancels a held change', () => {
  const m = machine({ revision: 2, savedOffset: 300, pending: null });
  assert.deepEqual(m.send({ type: 'position', at: 1000, position: { offset: 300 } }), []);
  assert.equal(label(m.state), 'Saved to this PC');
  m.send({ type: 'position', at: 2000, position: { offset: 310 } });
  m.send({ type: 'acknowledged', at: 2100, revision: 3 });
  m.send({ type: 'position', at: 2200, position: { offset: 500 } });
  assert.equal(label(m.state), 'Saving…');
  m.send({ type: 'position', at: 2300, position: { offset: 310 } });
  assert.equal(label(m.state), 'Saved to this PC');
  assert.equal(m.state.wakeAt, null);
});

test('flush (the page is hidden or closing) sends a changed position now, without waiting for the 5 s mark, in a keepalive request', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'acknowledged', at: 10, revision: 1 });
  m.send({ type: 'position', at: 1000, position: { offset: 80 } });
  const effects = m.send({ type: 'flush', at: 1200 });
  assert.deepEqual(sends(effects).map((e) => [e.save.offset, e.keepalive]), [[80, true]]);
});

test('flush with nothing changed sends nothing', () => {
  const m = machine({ revision: 1, savedOffset: 5, pending: null });
  assert.deepEqual(m.send({ type: 'flush', at: 10 }), []);
});

test('flush while a save is in flight sends the newer position as soon as it is acknowledged', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'position', at: 100, position: { offset: 60 } });
  assert.deepEqual(m.send({ type: 'flush', at: 150 }), []);
  const effects = m.send({ type: 'acknowledged', at: 200, revision: 1 });
  assert.deepEqual(sends(effects).map((e) => [e.save.offset, e.keepalive]), [[60, true]]);
});

test('a failure keeps the same pending save, shows Not saved — retrying, and retries with the same operation_id after 1, 2, 4 ... 30 s', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  const waits: number[] = [];
  let now = 0;
  const ids = new Set<string>();
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    m.send({ type: 'failed', at: now, failure: { kind: 'error', status: 500, code: null } });
    assert.equal(label(m.state), 'Not saved — retrying');
    assert.equal(m.state.pending?.offset, 10);
    waits.push((m.state.wakeAt as number) - now);
    assert.deepEqual(m.send({ type: 'wake', at: (m.state.wakeAt as number) - 1 }), []);
    now = m.state.wakeAt as number;
    const effects = m.send({ type: 'wake', at: now });
    const [retry] = sends(effects);
    assert.equal(retry.save.expected_revision, 0);
    ids.add(retry.save.operation_id);
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.deepEqual([...ids], ['operation-1']);
  assert.equal(backoffMs(1), 1000);
  assert.equal(backoffMs(7), 30000);
});

test('a change measured while a save is failing does not change the pending save: it is retried as it was, then the newer one follows', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'failed', at: 100, failure: { kind: 'runtime_stopped' } });
  m.send({ type: 'position', at: 500, position: { offset: 200 } });
  assert.equal(m.state.pending?.offset, 10);
  const retry = sends(m.send({ type: 'wake', at: 1100 }));
  assert.deepEqual(retry.map((e) => [e.save.operation_id, e.save.offset]), [['operation-1', 10]]);
  const after = m.send({ type: 'acknowledged', at: 1200, revision: 1 });
  assert.deepEqual(sends(after), []);
  assert.equal(m.state.wakeAt, 1100 + SAVE_INTERVAL_MS);
  const next = sends(m.send({ type: 'wake', at: 6100 }));
  assert.deepEqual(next.map((e) => [e.save.offset, e.save.expected_revision]), [[200, 1]]);
});

test('Retry now tries at once, ignoring the wait', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'failed', at: 0, failure: { kind: 'error', status: 503, code: null } });
  m.send({ type: 'failed', at: 0, failure: { kind: 'error', status: 503, code: null } });
  const effects = m.send({ type: 'retry-now', at: 10 });
  assert.deepEqual(sends(effects).map((e) => e.save.operation_id), ['operation-1']);
});

test('a 401 keeps the save pending and names the session, a stopped runtime names the runtime, and both recover on acknowledgement', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'failed', at: 5, failure: { kind: 'session_expired' } });
  assert.equal(describeSave(m.state, messages).detail, 'session ended');
  assert.equal(m.state.pending?.operation_id, 'operation-1');
  m.send({ type: 'wake', at: 1005 });
  m.send({ type: 'failed', at: 1010, failure: { kind: 'runtime_stopped' } });
  assert.equal(describeSave(m.state, messages).detail, 'runtime stopped');
  m.send({ type: 'wake', at: 3010 });
  m.send({ type: 'acknowledged', at: 3020, revision: 1 });
  assert.equal(label(m.state), 'Saved to this PC');
  assert.equal(describeSave(m.state, messages).detail, null);
});

test('any other failure shows its status in the detail', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'failed', at: 0, failure: { kind: 'error', status: 500, code: 'processing_failed' } });
  assert.equal(describeSave(m.state, messages).detail, 'Readnest answered with an error (500, processing_failed).');
});

test('a revision conflict adopts the server revision and sends this tab\'s own position on top, under a new operation_id', () => {
  const m = machine({ revision: 1, savedOffset: 5, pending: null });
  m.send({ type: 'position', at: 0, position: { offset: 700, quote: 'q' } });
  const effects = m.send({ type: 'failed', at: 50, failure: { kind: 'conflict', revision: 4 } });
  assert.deepEqual(persists(effects).map((e) => e.save?.operation_id), ['operation-2']);
  assert.deepEqual(sends(effects).map((e) => [e.save.offset, e.save.expected_revision, e.save.operation_id, e.save.quote]), [[700, 4, 'operation-2', 'q']]);
  m.send({ type: 'acknowledged', at: 60, revision: 5 });
  assert.equal(m.state.revision, 5);
  assert.equal(m.state.saved, 700);
  assert.equal(label(m.state), 'Saved to this PC');
});

test('repeated conflicts back off after a few answers instead of sending in a tight loop', () => {
  const m = machine();
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  let sent = 0;
  for (let revision = 1; revision <= CONFLICTS_BEFORE_BACKOFF + 3; revision += 1) {
    const effects = m.send({ type: 'failed', at: 100 + revision, failure: { kind: 'conflict', revision } });
    sent += sends(effects).length;
  }
  assert.equal(sent, CONFLICTS_BEFORE_BACKOFF);
  assert.equal(label(m.state), 'Not saved — retrying');
  assert.ok((m.state.wakeAt as number) > 100);
});

test('a reused operation_id gets a new one and is sent again with the same revision', () => {
  const m = machine({ revision: 2, savedOffset: null, pending: null });
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  const effects = m.send({ type: 'failed', at: 5, failure: { kind: 'operation_reused' } });
  assert.deepEqual(sends(effects).map((e) => [e.save.operation_id, e.save.expected_revision]), [['operation-2', 2]]);
});

test('a conflict answer to a save flushed while the page was hiding is re-sent with keepalive', () => {
  const m = machine({ revision: 1, savedOffset: 5, pending: null });
  m.send({ type: 'position', at: 0, position: { offset: 700 } });
  m.send({ type: 'flush', at: 10 }); // in flight: marks the hide
  const effects = m.send({ type: 'failed', at: 50, failure: { kind: 'conflict', revision: 4 } });
  assert.deepEqual(sends(effects).map((e) => [e.save.expected_revision, e.keepalive]), [[4, true]]);
  assert.equal(m.state.flushNext, false);
});

test('a reused operation_id answer to a save flushed while the page was hiding is re-sent with keepalive', () => {
  const m = machine({ revision: 2, savedOffset: null, pending: null });
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  m.send({ type: 'flush', at: 3 });
  const effects = m.send({ type: 'failed', at: 5, failure: { kind: 'operation_reused' } });
  assert.deepEqual(sends(effects).map((e) => [e.save.operation_id, e.keepalive]), [['operation-2', true]]);
});

test('a pending save left by an earlier page is sent at once with its own operation_id and body', () => {
  const pending = { operation_id: 'left-over-id', expected_revision: 2, offset: 900, quote: 'x' };
  const m = machine({ revision: 2, savedOffset: 100, pending }, 40);
  assert.deepEqual(sends(m.effects), [{ type: 'send', save: pending, keepalive: false }]);
  assert.equal(label(m.state), 'Saving…');
  m.send({ type: 'acknowledged', at: 60, revision: 3 });
  assert.equal(m.state.saved, 900);
  assert.equal(label(m.state), 'Saved to this PC');
});

test('the timer: wakeAt is set while a change waits or a retry is due, and null when idle or in flight', () => {
  const m = machine();
  assert.equal(m.state.wakeAt, null);
  m.send({ type: 'position', at: 0, position: { offset: 10 } });
  assert.equal(m.state.wakeAt, null);
  m.send({ type: 'acknowledged', at: 10, revision: 1 });
  assert.equal(m.state.wakeAt, null);
  m.send({ type: 'position', at: 20, position: { offset: 30 } });
  assert.equal(m.state.wakeAt, SAVE_INTERVAL_MS);
});

test('a save the read-only demo refuses shows nothing, where any other refusal shows Not saved — retrying (T-0073)', () => {
  const demo = machine();
  demo.send({ type: 'position', at: 0, position: { offset: 10 } });
  demo.send({ type: 'failed', at: 0, failure: { kind: 'error', status: 403, code: 'demo_read_only' } });
  assert.equal(describeSave(demo.state, messages).label, null);
  assert.equal(describeSave(demo.state, messages).tone, 'neutral');
  const other = machine();
  other.send({ type: 'position', at: 0, position: { offset: 10 } });
  other.send({ type: 'failed', at: 0, failure: { kind: 'error', status: 403, code: 'origin_refused' } });
  assert.equal(describeSave(other.state, messages).label, 'Not saved — retrying');
});

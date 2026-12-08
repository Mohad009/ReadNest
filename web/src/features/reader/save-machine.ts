// The reading-position save state machine (DES-0001, Behaviour 5 and "Failure, retry, conflict, concurrency and recovery").
// It is a pure function from (state, event) to (state, effects): it never reads a clock, a timer, a store or the network.
// save-controller.ts does that and feeds the results back as events.
//
// Rules it implements:
//  - A changed position is sent at most every SAVE_INTERVAL_MS (5 s, measured from the previous send), at once when the page is
//    hidden or closed, and without waiting when a start finds an unacknowledged save left from before.
//  - A save has one operation_id for its whole life, and it is retried with the same body until the server acknowledges it
//    (a replay of the same operation_id returns the stored answer). The pending save is an effect (`persist`) so that the
//    caller keeps it in sessionStorage until it is acknowledged.
//  - Failures retry with 1, 2, 4 ... up to 30 s between tries. A 401 and a stopped runtime keep the save pending too.
//  - A revision conflict adopts the server's revision and sends this tab's own position on top of it, under a new
//    operation_id (D-029: the latest tab's position wins). `Saved to this PC` is shown only after an acknowledgement.
import type { PdfPlace } from '../../lib/contracts.ts';


export const SAVE_INTERVAL_MS = 5000;
export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 30000;
/** Conflicts answered in a row before the machine backs off instead of re-sending at once. */
export const CONFLICTS_BEFORE_BACKOFF = 3;

/**
 * An EPUB passage (DES-0002, Locators): the href in the reading order, the progression within it, and the overall
 * progression for display. It rides along with its position unchanged; the machine compares positions by `offset` only.
 */
export type EpubPlace = { href: string; progression: number; total_progression: number };

/**
 * A reading position. `offset` is what the machine compares: a TXT book's text offset, or for an EPUB or a PDF an integer that
 * orders its places (epubOrdinal, pdfOrdinal), with the place itself in `epub` or `pdf`.
 */
export type Position = { offset: number; quote?: string; epub?: EpubPlace; pdf?: PdfPlace };

/** What is being saved. `operation_id` and `expected_revision` stay fixed across retries. */
export type PendingSave = { operation_id: string; expected_revision: number; offset: number; quote?: string; epub?: EpubPlace; pdf?: PdfPlace };

/** The integer an EPUB passage is compared by: the resource's index in the reading order, then millionths of its progression. */
export function epubOrdinal(chapterIndex: number, progression: number): number {
  return chapterIndex * 1_000_000 + Math.round(Math.min(1, Math.max(0, progression)) * 999_999);
}

export type SaveStatus =
  /** Nothing saved yet and nothing to save. */
  | 'idle'
  | 'saving'
  | 'saved'
  /** The last try failed; another is scheduled. See `problem`. */
  | 'retrying';

/** Why the last try failed, for the words next to `Not saved — retrying`. */
export type SaveProblem =
  | { kind: 'session_expired' }
  | { kind: 'runtime_stopped' }
  | { kind: 'error'; status: number; code: string | null };

export type SaveFailure =
  | { kind: 'session_expired' }
  | { kind: 'runtime_stopped' }
  /** 409 revision_conflict: the server's current revision. */
  | { kind: 'conflict'; revision: number }
  /** 409 operation_id_reused. */
  | { kind: 'operation_reused' }
  | { kind: 'error'; status: number; code: string | null };

export type SaveState = {
  /** The last revision the server acknowledged or reported (`expected_revision` of the next new save). */
  revision: number;
  /** The offset the server holds (acknowledged, or loaded when the book was opened), null when nothing is saved. */
  saved: number | null;
  /** The newest position measured that the server does not hold yet, null when there is none. */
  latest: Position | null;
  pending: PendingSave | null;
  inFlight: boolean;
  /** When the last send started (the 5 s are counted from it), null before the first. */
  lastSendAt: number | null;
  /** Failures in a row (conflicts excluded). */
  failures: number;
  conflicts: number;
  /** Not before this time may a failed save be tried again. */
  retryAt: number | null;
  /** Send the next change at once (the page was hidden while a save was in flight). */
  flushNext: boolean;
  status: SaveStatus;
  problem: SaveProblem | null;
  /** When the caller should send a `wake` event, null when no timer is needed. */
  wakeAt: number | null;
};

export type SaveEvent =
  /** The reading position was measured. */
  | { type: 'position'; at: number; position: Position }
  /** The timer set for `wakeAt` fired. */
  | { type: 'wake'; at: number }
  /** The page is hidden or closing, or the reader is closing: send what changed now. */
  | { type: 'flush'; at: number }
  /** The person asked to try again now. */
  | { type: 'retry-now'; at: number }
  | { type: 'acknowledged'; at: number; revision: number }
  | { type: 'failed'; at: number; failure: SaveFailure };

export type SaveEffect =
  /** Send this save. `keepalive` is set when the page may be going away. */
  | { type: 'send'; save: PendingSave; keepalive: boolean }
  /** Keep this pending save in sessionStorage (null: nothing is pending any more). */
  | { type: 'persist'; save: PendingSave | null };

export type SaveStep = { state: SaveState; effects: SaveEffect[] };

/** The integer a PDF place is compared by: the page, then millionths of the way down it. */
export function pdfOrdinal(page: number, offsetY: number): number {
  return page * 1_000_000 + Math.round(Math.min(1, Math.max(0, offsetY)) * 999_999);
}

export type MachineDeps = { newOperationId: () => string };

export type InitialSave = {
  /** The revision the server reports for this book (0 when nothing is saved). */
  revision: number;
  /** The offset it holds, null when nothing is saved. */
  savedOffset: number | null;
  /** An unacknowledged save left in sessionStorage by an earlier page of this tab. */
  pending: PendingSave | null;
};

/**
 * Where a read-only reader (the hosted demo) starts (T-0081 review): nothing pending and nothing saved, so the status is idle
 * and no "Saving…" or "Saved to this PC" stays on screen from a save it will never make.
 */
export const readOnlyInitial = (initial: InitialSave): InitialSave => ({ ...initial, revision: 0, pending: null });

export function initialState(initial: InitialSave): SaveState {
  return {
    revision: initial.revision,
    saved: initial.savedOffset,
    latest: null,
    pending: initial.pending,
    inFlight: false,
    lastSendAt: null,
    failures: 0,
    conflicts: 0,
    retryAt: null,
    flushNext: false,
    status: initial.pending !== null ? 'saving' : initial.revision > 0 ? 'saved' : 'idle',
    problem: null,
    wakeAt: null,
  };
}

/** The wait before try number `failures` (1-based): 1 s, 2 s, 4 s ... at most 30 s. */
export function backoffMs(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
}

const isDirty = (state: SaveState): boolean => state.latest !== null && state.latest.offset !== state.saved;

/** 'due': only what the 5 s interval and the retry wait allow; 'force': now; 'flush': now, in a request that outlives the page. */
type SendMode = 'due' | 'force' | 'flush';

/**
 * Start sending whatever is due. `now` decides whether it is due; `force` ignores the 5 s interval and the retry wait
 * (a hide, a close, a first start, a person asking to retry, a conflict answer).
 */
function advance(state: SaveState, now: number, mode: SendMode, deps: MachineDeps): SaveStep {
  const force = mode !== 'due';
  const effects: SaveEffect[] = [];
  let next = state;
  if (!next.inFlight) {
    if (next.pending !== null) {
      if (force || next.retryAt === null || now >= next.retryAt) {
        next = { ...next, inFlight: true, lastSendAt: now, retryAt: null, flushNext: false };
        effects.push({ type: 'send', save: next.pending as PendingSave, keepalive: mode === 'flush' });
      }
    } else if (next.latest !== null && isDirty(next)) {
      const due = force || next.lastSendAt === null || now - next.lastSendAt >= SAVE_INTERVAL_MS;
      if (due) {
        const save: PendingSave = { operation_id: deps.newOperationId(), expected_revision: next.revision, offset: next.latest.offset };
        if (next.latest.quote !== undefined) save.quote = next.latest.quote;
        if (next.latest.epub !== undefined) save.epub = next.latest.epub;
        if (next.latest.pdf !== undefined) save.pdf = next.latest.pdf;
        next = { ...next, pending: save, latest: null, inFlight: true, lastSendAt: now, flushNext: false };
        effects.push({ type: 'persist', save }, { type: 'send', save, keepalive: mode === 'flush' });
      }
    }
  }
  return { state: settle(next), effects };
}

/** The status and the timer that follow from the state. */
function settle(state: SaveState): SaveState {
  let wakeAt: number | null = null;
  if (!state.inFlight) {
    if (state.pending !== null) wakeAt = state.retryAt;
    else if (isDirty(state) && state.lastSendAt !== null) wakeAt = state.lastSendAt + SAVE_INTERVAL_MS;
  }
  let status: SaveStatus;
  if (state.pending !== null || isDirty(state)) status = state.failures > 0 || state.retryAt !== null ? 'retrying' : 'saving';
  else status = state.saved !== null || state.revision > 0 ? 'saved' : 'idle';
  const problem = status === 'retrying' ? state.problem : null;
  return { ...state, wakeAt, status, problem };
}

/** Begin a page's life: an unacknowledged save from before is sent at once. */
export function start(state: SaveState, at: number, deps: MachineDeps): SaveStep {
  return advance(state, at, state.pending !== null ? 'force' : 'due', deps);
}

export function step(state: SaveState, event: SaveEvent, deps: MachineDeps): SaveStep {
  switch (event.type) {
    case 'position': {
      const { offset } = event.position;
      // A position the server already holds, with nothing waiting to be sent, needs nothing.
      const latest = offset === state.saved && state.pending === null ? null : event.position;
      return advance({ ...state, latest }, event.at, 'due', deps);
    }
    case 'wake':
      return advance(state, event.at, 'due', deps);
    case 'flush':
      if (state.inFlight) return { state: settle({ ...state, flushNext: true }), effects: [] };
      return advance(state, event.at, 'flush', deps);
    case 'retry-now':
      return advance(state, event.at, 'force', deps);
    case 'acknowledged': {
      const sent = state.pending;
      const acknowledged: SaveState = {
        ...state,
        revision: event.revision,
        saved: sent === null ? state.saved : sent.offset,
        pending: null,
        inFlight: false,
        failures: 0,
        conflicts: 0,
        retryAt: null,
        problem: null,
      };
      // The position moved back to what is now saved: nothing more to send.
      if (acknowledged.latest !== null && acknowledged.latest.offset === acknowledged.saved) acknowledged.latest = null;
      const after = advance(acknowledged, event.at, state.flushNext ? 'flush' : 'due', deps);
      return { state: after.state, effects: [{ type: 'persist', save: null }, ...after.effects] };
    }
    case 'failed':
      return failed(state, event.at, event.failure, deps);
  }
}

function failed(state: SaveState, now: number, failure: SaveFailure, deps: MachineDeps): SaveStep {
  const stopped: SaveState = { ...state, inFlight: false };
  const pending = state.pending;
  if (pending !== null && (failure.kind === 'conflict' || failure.kind === 'operation_reused')) {
    const conflicts = state.conflicts + 1;
    const revision = failure.kind === 'conflict' ? failure.revision : state.revision;
    const replacement: PendingSave = { ...pending, operation_id: deps.newOperationId(), expected_revision: revision };
    const adopted: SaveState = { ...stopped, revision, pending: replacement, conflicts };
    const effects: SaveEffect[] = [{ type: 'persist', save: replacement }];
    if (conflicts > CONFLICTS_BEFORE_BACKOFF) {
      const failures = state.failures + 1;
      const waiting: SaveState = { ...adopted, failures, retryAt: now + backoffMs(failures), problem: { kind: 'error', status: 409, code: failure.kind === 'conflict' ? 'revision_conflict' : 'operation_id_reused' } };
      return { state: settle(waiting), effects };
    }
    // A hide while the save was in flight: the resend must outlive the page too.
    const after = advance({ ...adopted, flushNext: false }, now, state.flushNext ? 'flush' : 'force', deps);
    return { state: after.state, effects: [...effects, ...after.effects] };
  }
  const failures = state.failures + 1;
  const problem: SaveProblem =
    failure.kind === 'session_expired' ? { kind: 'session_expired' } : failure.kind === 'runtime_stopped' ? { kind: 'runtime_stopped' } : failure.kind === 'error' ? { kind: 'error', status: failure.status, code: failure.code } : { kind: 'error', status: 409, code: null };
  const waiting: SaveState = { ...stopped, failures, retryAt: now + backoffMs(failures), problem };
  // A hide while the save was failing: one more try with keepalive.
  const after = state.flushNext ? advance({ ...waiting, flushNext: false }, now, 'flush', deps) : { state: settle(waiting), effects: [] };
  return after;
}

/** What the toolbar says (DES-0001, Behaviour 5): the words, and the detail line for a failure. `null` label: say nothing. */
export type SaveView = { label: string | null; detail: string | null; tone: 'neutral' | 'success' | 'danger' };

export function describeSave(state: SaveState, messages: { runtimeStopped: string; sessionExpired: string }): SaveView {
  switch (state.status) {
    case 'idle':
      return { label: null, detail: null, tone: 'neutral' };
    case 'saving':
      return { label: 'Saving…', detail: null, tone: 'neutral' };
    case 'saved':
      return { label: 'Saved to this PC', detail: null, tone: 'success' };
    case 'retrying': {
      const problem = state.problem;
      // The read-only demo refuses every position save; that is not a fault the visitor can mend, so nothing is shown (T-0067).
      if (problem !== null && problem.kind === 'error' && problem.code === 'demo_read_only') return { label: null, detail: null, tone: 'neutral' };
      let detail: string;
      if (problem === null) detail = 'Trying again shortly.';
      else if (problem.kind === 'session_expired') detail = messages.sessionExpired;
      else if (problem.kind === 'runtime_stopped') detail = messages.runtimeStopped;
      else detail = `Readnest answered with an error${problem.status > 0 ? ` (${problem.status}${problem.code === null ? '' : `, ${problem.code}`})` : ''}.`;
      return { label: 'Not saved — retrying', detail, tone: 'danger' };
    }
  }
}

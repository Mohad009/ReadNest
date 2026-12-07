// Wires the save state machine to the real world: the clock, one timer, the network and sessionStorage. Everything it
// touches comes in through `deps`, so web/test/save-controller.test.ts runs it with a fake clock and a fake server.
import type { PdfPlace, ProgressSaved, ReadingLocator, SaveProgressRequest } from '../../lib/contracts.ts';
import { isApiFailure } from '../api/client.ts';
import { isBookGone } from '../api/gone-books.ts';
import type { SaveFailure } from './save-machine.ts';
import {
  initialState,
  readOnlyInitial,
  start,
  step,
  type EpubPlace,
  type InitialSave,
  type PendingSave,
  type Position,
  type SaveEffect,
  type SaveEvent,
  type SaveState,
  type SaveStep,
} from './save-machine.ts';

/** The part of sessionStorage the controller uses. */
export type PendingStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export type ControllerDeps = {
  bookId: string;
  /** The book's `content_hash`: a stored pending save for another version of the book is dropped. */
  contentVersion: string;
  storage: PendingStorage | null;
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  newOperationId: () => string;
  /** PUT /api/books/:id/progress. Rejects with an ApiFailure (anything else counts as a stopped runtime). */
  put: (request: SaveProgressRequest<ReadingLocator>, options: { keepalive: boolean }) => Promise<ProgressSaved>;
  onChange: (state: SaveState) => void;
  /** The hosted demo (T-0081, N6): the gate refuses every save, so nothing is kept or sent, and nothing is retried. */
  readOnly?: boolean;
};

export type SaveController = {
  /** The reading position changed (measured after a scroll, a resize or a restore). */
  position(position: Position): void;
  /** The page is hidden or closing, or the reader is closing. */
  flush(): void;
  retryNow(): void;
  /** Stop timers. Whatever is pending stays in sessionStorage. */
  dispose(): void;
  state(): SaveState;
};

export const pendingKey = (bookId: string): string => `readnest.pending-save.${bookId}`;

type StoredPending = PendingSave & { content_version: string };

function isEpubPlace(value: unknown): value is EpubPlace {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const unit = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
  return typeof v.href === 'string' && v.href !== '' && v.href.length <= 1024 && unit(v.progression) && unit(v.total_progression);
}

function isPdfPlace(value: unknown): value is PdfPlace {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const { page, offset_y: offsetY } = v;
  return typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 && typeof offsetY === 'number' && Number.isFinite(offsetY) && offsetY >= 0 && offsetY <= 1;
}

function isStoredPending(value: unknown): value is StoredPending {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.operation_id === 'string' &&
    typeof v.expected_revision === 'number' &&
    typeof v.offset === 'number' &&
    Number.isInteger(v.offset) &&
    typeof v.content_version === 'string' &&
    (v.quote === undefined || typeof v.quote === 'string') &&
    (v.epub === undefined || isEpubPlace(v.epub)) &&
    (v.pdf === undefined || isPdfPlace(v.pdf))
  );
}

/** The unacknowledged save a page of this tab left behind for this version of the book, or null. */
export function readPending(storage: PendingStorage | null, bookId: string, contentVersion: string): PendingSave | null {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(pendingKey(bookId));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (!isStoredPending(value) || value.content_version !== contentVersion) return null;
    const pending: PendingSave = { operation_id: value.operation_id, expected_revision: value.expected_revision, offset: value.offset };
    if (value.quote !== undefined) pending.quote = value.quote;
    if (value.epub !== undefined) pending.epub = { href: value.epub.href, progression: value.epub.progression, total_progression: value.epub.total_progression };
    if (value.pdf !== undefined) pending.pdf = { page: value.pdf.page, offset_y: value.pdf.offset_y };
    return pending;
  } catch {
    return null;
  }
}

/** The save a failed request counts as in the machine. */
export function failureOf(error: unknown): SaveFailure {
  if (!isApiFailure(error)) return { kind: 'runtime_stopped' };
  switch (error.kind) {
    case 'session_expired':
      return { kind: 'session_expired' };
    case 'runtime_stopped':
      return { kind: 'runtime_stopped' };
    case 'conflict':
      return { kind: 'conflict', revision: error.current?.revision ?? 0 };
    case 'operation_reused':
      return { kind: 'operation_reused' };
    default:
      return { kind: 'error', status: error.status, code: error.code };
  }
}

/**
 * The locator a save sends: an EPUB passage or a PDF place when it carries one (DES-0002, Locators), a TXT offset otherwise
 * (DES-0001). A PDF locator has no quote.
 */
export function locatorOf(save: PendingSave, contentVersion: string): ReadingLocator {
  if (save.pdf !== undefined) {
    return { format: 'pdf', schema_version: 1, content_version: contentVersion, position: { page: save.pdf.page, offset_y: save.pdf.offset_y } };
  }
  const quote = save.quote !== undefined && save.quote !== '' ? { quote: save.quote } : {};
  if (save.epub !== undefined) {
    return {
      format: 'epub',
      schema_version: 1,
      content_version: contentVersion,
      position: { href: save.epub.href, progression: save.epub.progression },
      total_progression: save.epub.total_progression,
      ...quote,
    };
  }
  return { format: 'txt', schema_version: 1, content_version: contentVersion, position: { text_offset: save.offset }, ...quote };
}

export function createSaveController(deps: ControllerDeps, initial: InitialSave): SaveController {
  const machine = { newOperationId: deps.newOperationId };
  let state = initialState(deps.readOnly ? readOnlyInitial(initial) : initial);
  let timer: unknown = null;
  let disposed = false;

  const persist = (save: PendingSave | null): void => {
    if (deps.storage === null) return;
    try {
      // Nothing is kept for a book the tab knows was deleted (DES-0004, Behaviour 8).
      if (save === null || isBookGone(deps.bookId)) deps.storage.removeItem(pendingKey(deps.bookId));
      else deps.storage.setItem(pendingKey(deps.bookId), JSON.stringify({ ...save, content_version: deps.contentVersion }));
    } catch {
      // sessionStorage may be full or refused; the save still goes to the server.
    }
  };

  const send = (save: PendingSave, keepalive: boolean): void => {
    const request: SaveProgressRequest<ReadingLocator> = {
      operation_id: save.operation_id,
      expected_revision: save.expected_revision,
      reading_locator: locatorOf(save, deps.contentVersion),
    };
    deps.put(request, { keepalive }).then(
      (saved) => dispatch({ type: 'acknowledged', at: deps.now(), revision: saved.revision }),
      (error: unknown) => dispatch({ type: 'failed', at: deps.now(), failure: failureOf(error) }),
    );
  };

  const apply = ({ state: next, effects }: SaveStep): void => {
    state = next;
    for (const effect of deps.readOnly ? [] : (effects as SaveEffect[])) {
      if (effect.type === 'persist') persist(effect.save);
      else send(effect.save, effect.keepalive);
    }
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    if (!disposed && state.wakeAt !== null) {
      const wait = Math.max(0, state.wakeAt - deps.now());
      timer = deps.setTimer(() => {
        timer = null;
        dispatch({ type: 'wake', at: deps.now() });
      }, wait);
    }
    if (!disposed) deps.onChange(state);
  };

  function dispatch(event: SaveEvent): void {
    // A read-only reader has no save to make: a moved position or a flush changes nothing (T-0081, N6).
    if (deps.readOnly) return;
    // After dispose only the answers to saves already sent, and one last flush, still count (the pending save is cleared on acknowledgement).
    if (disposed && event.type !== 'flush' && event.type !== 'acknowledged' && event.type !== 'failed') return;
    apply(step(state, event, machine));
  }

  if (!deps.readOnly) apply(start(state, deps.now(), machine));

  return {
    position: (position) => dispatch({ type: 'position', at: deps.now(), position }),
    flush: () => dispatch({ type: 'flush', at: deps.now() }),
    retryNow: () => dispatch({ type: 'retry-now', at: deps.now() }),
    dispose: () => {
      disposed = true;
      if (timer !== null) deps.clearTimer(timer);
      timer = null;
    },
    state: () => state,
  };
}

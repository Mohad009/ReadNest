// The client side of a book's highlights and their notes (DES-0003, Behaviour 2, 3, 9 and Failure): the list the Notes panel and the
// readers draw from, and every change with its own save state. As for bookmarks (bookmark-controller.ts), a create, an update of
// the colour or the note, or a delete that has not been acknowledged keeps its request, with its `operation_id`, in `sessionStorage`
// and in the panel as Needs attention with Retry; a retry sends the same request again and the server's operation record makes the
// replay safe. Nothing is Saved to this PC before the server's answer (LOC-07).
//
// A 409 `revision_conflict` or `record_deleted` is kept on the item as the state `conflict` or `deleted`, with the other version,
// for the dialogs of Behaviour 9: Keep this tab's version (`keepMine`), Keep the other version (`keepTheirs`), Keep both (`keepBoth`:
// this tab's note as a new highlight on the same passage) and, for a deleted highlight, Save as new (`saveAsNew`) or Dismiss. A
// deleted highlight is never brought back by an edit. A change this tab acknowledges is announced to the other tabs of the book,
// and a reload of the list keeps every change that is waiting. No React imports: use-annotations.ts wraps it.
import {
  ANNOTATION_NOTE_MAX,
  type Annotation,
  type AnnotationColor,
  type CreateAnnotationRequest,
  type DeleteRecordRequest,
  QUOTE_CONTEXT_MAX,
  ANNOTATION_RANGE_MAX,
  type RecordTombstone,
  type TextQuote,
  type TextRange,
  type UpdateAnnotationRequest,
} from '../../lib/contracts.ts';
import { isApiFailure } from '../api/client.ts';
import { isBookGone } from '../api/gone-books.ts';
import { failureMessage } from '../api/messages.ts';

/** The highlight routes the controller uses (the app's `api` client has them; tests give a fake). */
export interface AnnotationApi {
  listAnnotations(bookId: string, cursor: string | null): Promise<{ annotations: Annotation[]; nextCursor: string | null }>;
  createAnnotation(bookId: string, request: CreateAnnotationRequest): Promise<Annotation>;
  updateAnnotation(id: string, request: UpdateAnnotationRequest): Promise<Annotation>;
  deleteAnnotation(id: string, request: DeleteRecordRequest): Promise<RecordTombstone>;
}

/**
 * What Save as new needs of the record an update is about, kept with the update (never sent): after a reload of the page the record
 * may be gone from the server, and the deleted dialog still has to offer this tab's note on the same passage. A change an earlier
 * version stored has none; its dialog then offers Dismiss alone.
 */
export type AnnotationOrigin = { range: TextRange; color: AnnotationColor };

/** A change not yet acknowledged: exactly the request that is sent, kept as it is for a retry. */
export type AnnotationOp =
  | { type: 'create'; operation_id: string; range: TextRange; color: AnnotationColor; note: string }
  | { type: 'update'; operation_id: string; id: string; expected_revision: number; color?: AnnotationColor; note?: string; origin?: AnnotationOrigin }
  | { type: 'delete'; operation_id: string; id: string; expected_revision: number };

export type AnnotationStatus = 'saved' | 'saving' | 'attention' | 'conflict' | 'deleted';

export type AnnotationItem = {
  /** The record's ID once it has one, else `new:` and its create's `operation_id`: stable while the item is in the list. */
  key: string;
  /** The record as the server last gave it; null for a create that has not been acknowledged. */
  base: Annotation | null;
  /** The change waiting for an answer or for Retry. */
  op: AnnotationOp | null;
  status: AnnotationStatus;
  /** Why the change needs attention, in a sentence. */
  problem: string | null;
  /** `conflict`: the version saved in another tab. */
  current: Annotation | null;
  /** `deleted`: what is left of the record. */
  tombstone: RecordTombstone | null;
  /** True after this tab's own change was acknowledged: the panel says Saved to this PC beside it. */
  fresh: boolean;
  /** The reader closed the dialog of a `conflict` or `deleted` without choosing: the panel offers Choose to open it again. */
  deferred: boolean;
  /**
   * The note editor is open on this record: the revision it was opened on, which a save names whatever a reload has shown since
   * (another tab's change is a conflict, not a silent overwrite), and which keeps the item in the list if the record is deleted.
   */
  editing: { revision: number } | null;
};

/**
 * The note on the last delete or Undo, as for a bookmark (bookmark-controller.ts): "Highlight deleted." with Undo, which makes a new
 * highlight on the same range with the same colour and note (never the deleted record again, I17); "Highlight saved to this PC."
 * once that is acknowledged; or what failed, with Retry, when it is not.
 */
export type AnnotationNotice =
  | { id: number; kind: 'deleted'; undo: { range: TextRange; color: AnnotationColor; note: string } }
  | { id: number; kind: 'restored' }
  | { id: number; kind: 'failed'; key: string };

/** How long a notice stays, by kind: Undo is offered for 8 seconds (DES-0003, Behaviour 2), as for a bookmark. */
export const ANNOTATION_NOTICE_MS: Record<AnnotationNotice['kind'], number> = { restored: 4000, deleted: 8000, failed: 8000 };

export type AnnotationsState = {
  phase: 'loading' | 'ready' | 'failed';
  failure: string | null;
  /** A reload failed while the list was already shown: the list may be out of date (the panel says so, with Retry). */
  refreshFailure: string | null;
  items: AnnotationItem[];
  notice: AnnotationNotice | null;
};

export type AnnotationControllerDeps = {
  bookId: string;
  tabId: string;
  api: AnnotationApi;
  storage: Storage | null;
  newOperationId: () => string;
  /** Tells the other tabs of the book that this tab's change was acknowledged (the `readnest-annotations` channel). */
  announce?: () => void;
};

export interface AnnotationController {
  getState(): AnnotationsState;
  subscribe(listener: () => void): () => void;
  /** Starts the controller: loads the list. Calling it again after `dispose` (a development double run of effects) restarts it. */
  start(): void;
  /** Loads the list; a later call reloads it, keeping every change that is still waiting. */
  load(): Promise<void>;
  /** Saves a highlight; the answer is the saved record, or null when it needs attention (it then waits in the list with Retry). */
  create(range: TextRange, color: AnnotationColor, note?: string, fromUndo?: boolean): Promise<Annotation | null>;
  setColor(key: string, color: AnnotationColor): void;
  setNote(key: string, note: string): void;
  /** The note editor opens on a record: a later save names the revision seen now, and the record stays listed while it is open. */
  beginEdit(key: string): void;
  /** The note editor closed without saving. */
  endEdit(key: string): void;
  remove(key: string): void;
  /** Makes the highlight the last delete removed, again: a new highlight on the same range with the same colour and note. */
  undo(noticeId: number): void;
  dismissNotice(noticeId: number): void;
  /** Sends a waiting change again with its own `operation_id`. */
  retry(key: string): void;
  /** Gives up a waiting change: a create vanishes, an update or delete leaves the record as the server has it. */
  discard(key: string): void;
  /** Conflict dialog: sends this tab's change again on the current revision, with a new `operation_id`. */
  keepMine(key: string): void;
  /** Conflict dialog: drops this tab's change and shows the other version. */
  keepTheirs(key: string): void;
  /** Conflict dialog, for a note: the other version stays and this tab's note is saved as a new highlight on the same passage. */
  keepBoth(key: string): void;
  /** Deleted dialog: this tab's note is saved as a new highlight on the same passage; the deleted one stays deleted. */
  saveAsNew(key: string): void;
  /** Deleted dialog: drops this tab's change; the highlight stays deleted. */
  dismiss(key: string): void;
  /** Closes the dialog of a conflict or deletion without choosing (Escape); the item keeps its unsaved change. */
  defer(key: string): void;
  /** Opens the dialog of a conflict or deletion again. */
  resolve(key: string): void;
  dispose(): void;
}

const MAX_STORED_OPS = 200;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const COLORS: readonly string[] = ['yellow', 'green', 'blue'];

export const annotationsPendingKey = (bookId: string): string => `readnest:annotations-pending:${bookId}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isOffset = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const readColor = (value: unknown): AnnotationColor | undefined => (typeof value === 'string' && COLORS.includes(value) ? (value as AnnotationColor) : undefined);

function readQuote(value: unknown): TextQuote | null {
  if (!isObject(value)) return null;
  const { exact, prefix, suffix } = value;
  if (typeof exact !== 'string' || exact.length === 0 || exact.length > ANNOTATION_RANGE_MAX) return null;
  if (typeof prefix !== 'string' || prefix.length > QUOTE_CONTEXT_MAX || typeof suffix !== 'string' || suffix.length > QUOTE_CONTEXT_MAX) return null;
  return { exact, prefix, suffix };
}

/** A stored range, rebuilt field by field so that nothing else a page left in storage travels on with it; null when it is not one. */
function readRange(value: unknown): TextRange | null {
  if (!isObject(value) || value.schema_version !== 1 || typeof value.content_version !== 'string' || value.content_version.length === 0 || value.content_version.length > 128) return null;
  if (!isObject(value.range)) return null;
  const { start, end } = value.range;
  const quote = readQuote(value.quote);
  if (!isOffset(start) || !isOffset(end) || end <= start || end - start > ANNOTATION_RANGE_MAX || quote === null) return null;
  const range = { start, end };
  if (value.format === 'txt') return { format: 'txt', schema_version: 1, content_version: value.content_version, range, quote };
  const { href, progression } = value;
  if (value.format !== 'epub' || typeof href !== 'string' || href.length === 0 || href.length > 1024) return null;
  if (typeof progression !== 'number' || !Number.isFinite(progression) || progression < 0 || progression > 1) return null;
  return { format: 'epub', schema_version: 1, content_version: value.content_version, href, progression, range, quote };
}

function readOrigin(value: unknown): AnnotationOrigin | undefined {
  if (!isObject(value)) return undefined;
  const range = readRange(value.range);
  const color = readColor(value.color);
  return range === null || color === undefined ? undefined : { range, color };
}

const isRecordId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128;
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** The changes a previous page of this tab left unacknowledged; anything that does not read strictly as one is dropped. */
export function readPendingAnnotationOps(storage: Storage | null, bookId: string): AnnotationOp[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(annotationsPendingKey(bookId));
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ops: AnnotationOp[] = [];
    for (const entry of parsed.slice(0, MAX_STORED_OPS)) {
      if (!isObject(entry) || typeof entry.operation_id !== 'string' || !OPERATION_ID.test(entry.operation_id)) continue;
      const color = readColor(entry.color);
      const note = typeof entry.note === 'string' && entry.note.length <= ANNOTATION_NOTE_MAX ? entry.note : undefined;
      // A colour or a note that is there but is not valid drops the entry; one that is not there is simply absent.
      if ((entry.color !== undefined && color === undefined) || (entry.note !== undefined && note === undefined)) continue;
      if (entry.type === 'create') {
        const range = readRange(entry.range);
        if (range !== null && color !== undefined) ops.push({ type: 'create', operation_id: entry.operation_id, range, color, note: note ?? '' });
      } else if (entry.type === 'update' && isRecordId(entry.id) && isRevision(entry.expected_revision) && (color !== undefined || note !== undefined)) {
        const origin = readOrigin(entry.origin);
        ops.push({ type: 'update', operation_id: entry.operation_id, id: entry.id, expected_revision: entry.expected_revision, ...(color === undefined ? {} : { color }), ...(note === undefined ? {} : { note }), ...(origin === undefined ? {} : { origin }) });
      } else if (entry.type === 'delete' && isRecordId(entry.id) && isRevision(entry.expected_revision)) {
        ops.push({ type: 'delete', operation_id: entry.operation_id, id: entry.id, expected_revision: entry.expected_revision });
      }
    }
    return ops;
  } catch {
    return [];
  }
}

/** What the item shows now: this tab's waiting change over the saved record. */
export const colorOf = (item: AnnotationItem): AnnotationColor =>
  item.op?.type === 'create' ? item.op.color : ((item.op?.type === 'update' ? item.op.color : undefined) ?? item.base?.color ?? 'yellow');
export const noteOf = (item: AnnotationItem): string => (item.op?.type === 'create' ? item.op.note : ((item.op?.type === 'update' ? item.op.note : undefined) ?? item.base?.note ?? ''));
export const rangeOf = (item: AnnotationItem): TextRange | null =>
  item.op?.type === 'create' ? item.op.range : (item.base?.range ?? (item.op?.type === 'update' ? item.op.origin?.range : undefined) ?? null);

/** The changes that did not save and wait for Retry or Discard, wherever the reader is (a conflict or a deletion has its own dialog). */
export const needsAttention = (state: Pick<AnnotationsState, 'items'>): AnnotationItem[] => state.items.filter((item) => item.status === 'attention');

/** The start of a quote, to name a highlight where its text is not shown: at most `max` characters (whole ones), with an ellipsis when it is cut. */
export const quoteStart = (exact: string, max: number): string => {
  const chars = Array.from(exact.trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('').trimEnd()}…`;
};

// C0 controls other than tab and line feed, which the server refuses in a note (records.ts, plainText).
const NOTE_CONTROLS = /[\u0000-\u0008\u000b-\u001f]/g;

/**
 * A note as the server takes it: line ends as line feeds, any other control a space, well formed (a lone surrogate becomes U+FFFD),
 * NFC, at most 10,000 UTF-16 units. A pair the limit would cut in half is dropped whole.
 */
export const cleanNote = (raw: string): string => {
  const clean = raw.replace(/\r\n?/g, '\n').replace(NOTE_CONTROLS, ' ').toWellFormed().normalize('NFC');
  if (clean.length <= ANNOTATION_NOTE_MAX) return clean;
  const last = clean.charCodeAt(ANNOTATION_NOTE_MAX - 1);
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff ? ANNOTATION_NOTE_MAX - 1 : ANNOTATION_NOTE_MAX);
};

const originOf = (record: Annotation): AnnotationOrigin => ({ range: record.range, color: record.color });

const LIMIT_MESSAGE = 'This book already has the most highlights Readnest keeps (5,000). Delete some to add more.';

function problemOf(error: unknown): string {
  if (isApiFailure(error)) {
    if (error.code === 'limit_reached') return LIMIT_MESSAGE;
    return failureMessage(error);
  }
  return 'This change was not saved.';
}

const item = (patch: Partial<AnnotationItem> & Pick<AnnotationItem, 'key'>): AnnotationItem => ({
  base: null,
  op: null,
  status: 'saved',
  problem: null,
  current: null,
  tombstone: null,
  fresh: false,
  deferred: false,
  editing: null,
  ...patch,
});

export function createAnnotationController(deps: AnnotationControllerDeps): AnnotationController {
  const { bookId, tabId, api, storage } = deps;
  let state: AnnotationsState = { phase: 'loading', failure: null, refreshFailure: null, items: [], notice: null };
  const listeners = new Set<() => void>();
  /** Changes a previous page left behind: they become items when the list loads (an update or delete needs its record). */
  let restored: AnnotationOp[] = readPendingAnnotationOps(storage, bookId);
  /** Who waits for a create's answer, by item key. */
  const waiting = new Map<string, (record: Annotation | null) => void>();
  let acknowledged = 0;
  let noticeCount = 0;
  let disposed = false;
  /** The creates an Undo made: their failure and their acknowledgement are told in the notice, wherever the reader is. */
  const undoKeys = new Set<string>();

  const set = (patch: Partial<AnnotationsState>): void => {
    state = { ...state, ...patch };
    // A failed notice lasts only while the change it names does: once that is saved or discarded (or gone), nothing says "needs
    // attention" for it. Saving, a conflict and a deletion keep it; its text says what is so.
    const notice = state.notice;
    if (notice?.kind === 'failed') {
      const named = state.items.find((entry) => entry.key === notice.key);
      if (named === undefined || named.status === 'saved') state = { ...state, notice: null };
    }
    for (const listener of listeners) listener();
  };

  const persist = (): void => {
    if (storage === null) return;
    const ops = [...state.items.flatMap((entry) => (entry.op === null ? [] : [entry.op])), ...restored];
    try {
      // Nothing is kept for a book the tab knows was deleted (DES-0004, Behaviour 8).
      if (ops.length === 0 || isBookGone(bookId)) storage.removeItem(annotationsPendingKey(bookId));
      else storage.setItem(annotationsPendingKey(bookId), JSON.stringify(ops));
    } catch {
      // sessionStorage may be full or refused; the change still goes to the server.
    }
  };

  const notify = (notice: DistributiveOmit<AnnotationNotice, 'id'>): void => {
    // A failure does not take the note on a delete, and its Undo, away: the bar lists every change that needs attention in any case.
    if (notice.kind === 'failed' && state.notice?.kind === 'deleted') return;
    noticeCount += 1;
    set({ notice: { ...notice, id: noticeCount } as AnnotationNotice });
  };

  const patchItem = (key: string, patch: Partial<AnnotationItem>): void => {
    set({ items: state.items.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)) });
  };

  const find = (key: string): AnnotationItem | undefined => state.items.find((entry) => entry.key === key);

  const settle = (key: string, record: Annotation | null): void => {
    const done = waiting.get(key);
    waiting.delete(key);
    done?.(record);
  };

  async function send(op: AnnotationOp): Promise<Annotation | RecordTombstone> {
    switch (op.type) {
      case 'create':
        return api.createAnnotation(bookId, { operation_id: op.operation_id, tab_id: tabId, range: op.range, color: op.color, note: op.note });
      case 'update':
        return api.updateAnnotation(op.id, {
          operation_id: op.operation_id,
          expected_revision: op.expected_revision,
          tab_id: tabId,
          ...(op.color === undefined ? {} : { color: op.color }),
          ...(op.note === undefined ? {} : { note: op.note }),
        });
      case 'delete':
        return api.deleteAnnotation(op.id, { operation_id: op.operation_id, expected_revision: op.expected_revision, tab_id: tabId });
    }
  }

  async function run(key: string): Promise<void> {
    const entry = find(key);
    const op = entry?.op ?? null;
    if (entry === undefined || op === null) return;
    patchItem(key, { status: 'saving', problem: null, current: null, tombstone: null, fresh: false, deferred: false });
    persist();
    let answer: Annotation | RecordTombstone;
    try {
      answer = await send(op);
    } catch (error) {
      if (disposed) return;
      if (isApiFailure(error) && error.kind === 'conflict' && error.current !== null && 'range' in error.current) {
        patchItem(key, { status: 'conflict', current: error.current, problem: 'This highlight was changed in another tab.' });
      } else if (isApiFailure(error) && error.kind === 'deleted') {
        patchItem(key, { status: 'deleted', tombstone: error.tombstone, problem: 'This was deleted in another tab.' });
      } else {
        patchItem(key, { status: 'attention', problem: problemOf(error) });
        // Wherever the reader is, as for a bookmark: the notice names the item; the app goes on saying so while it needs attention.
        notify({ kind: 'failed', key });
      }
      if (undoKeys.has(key) && find(key)?.status !== 'attention') notify({ kind: 'failed', key });
      settle(key, null);
      persist();
      return;
    }
    acknowledged += 1;
    if (op.type === 'delete') {
      const gone = find(key)?.base;
      set({ items: state.items.filter((other) => other.key !== key) });
      if (gone) notify({ kind: 'deleted', undo: { range: gone.range, color: gone.color, note: gone.note } });
    } else {
      const record = answer as Annotation;
      set({
        items: state.items
          .filter((other) => other.key === key || other.base?.id !== record.id)
          .map((other) => (other.key === key ? { ...other, key: record.id, base: record, op: null, status: 'saved' as const, problem: null, current: null, tombstone: null, fresh: true, deferred: false } : other)),
      });
      settle(key, record);
      if (key !== record.id) settle(record.id, record);
      if (undoKeys.delete(key)) notify({ kind: 'restored' });
    }
    persist();
    deps.announce?.();
    // A new highlight takes its place in reading order, which the server decides.
    if (op.type === 'create' && !disposed) void controller.load();
  }

  const queue = (entry: AnnotationItem): void => {
    set({ items: [...state.items, entry] });
    persist();
    void run(entry.key);
  };

  async function fetchAll(): Promise<Annotation[]> {
    const all: Annotation[] = [];
    let cursor: string | null = null;
    do {
      const page: { annotations: Annotation[]; nextCursor: string | null } = await api.listAnnotations(bookId, cursor);
      all.push(...page.annotations);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return all;
  }

  function merge(server: Annotation[]): void {
    const byId = new Map(server.map((record) => [record.id, record]));
    const next: AnnotationItem[] = [];
    for (const record of server) {
      const existing = state.items.find((other) => other.base?.id === record.id);
      if (existing !== undefined && existing.op !== null) {
        next.push(existing);
        continue;
      }
      next.push(item({ key: record.id, base: record, editing: existing?.editing ?? null, fresh: existing !== undefined && existing.fresh && existing.base?.revision === record.revision }));
    }
    // Changes of this tab that wait: a create has no record yet; an update or delete keeps its record while the server lists it.
    for (const other of state.items) {
      if (next.some((entry) => entry.key === other.key)) continue;
      // The note editor is open on a record the server no longer lists: it stays, and its save is told so (record_deleted).
      if (other.op === null && other.editing !== null) next.push(other);
      if (other.op === null) continue;
      if (other.base === null || byId.has(other.base.id) || other.status === 'deleted' || other.status === 'saving') {
        // A deleted dialog (or its Choose, after Escape) stays until the reader chooses, though the record is gone; so does a change
        // still in flight, whose answer says what became of it. (Only a waiting delete of a record that is gone needs nothing kept.)
        next.push(other);
      } else if (other.status === 'conflict' || other.op.type === 'update') {
        // The other tab has since deleted what this tab's change is about: the reader is told, and the note is not lost.
        next.push({ ...other, status: 'deleted', current: null, tombstone: { id: other.base.id, revision: other.base.revision + 1, deleted_at: new Date().toISOString() }, problem: 'This was deleted in another tab.', deferred: false });
      }
    }
    // Changes a previous page left: each one needs its record (update, delete) or none (create).
    const left = restored;
    restored = [];
    for (const op of left) {
      if (op.type === 'create') {
        if (next.some((other) => other.op?.operation_id === op.operation_id)) continue;
        next.push(item({ key: `new:${op.operation_id}`, op, status: 'attention', problem: 'This highlight was not saved yet.' }));
        continue;
      }
      const at = next.findIndex((other) => other.base?.id === op.id && other.op === null);
      if (at < 0) {
        // The record is no longer listed: an update (a note this tab has not saved) is asked about, as a 409 record_deleted would; a delete is done.
        if (op.type === 'update' && !next.some((other) => other.key === op.id || other.base?.id === op.id)) {
          next.push(item({ key: op.id, op, status: 'deleted', tombstone: { id: op.id, revision: op.expected_revision + 1, deleted_at: new Date().toISOString() }, problem: 'This was deleted in another tab.' }));
        }
        continue;
      }
      const record = next[at].base;
      // Another tab changed the record since this change was made: the conflict dialog, not a silent retry. A change this tab
      // itself acknowledged without hearing back is no conflict: a retry replays it.
      if (record !== null && record.revision !== op.expected_revision && record.updated_in !== tabId) {
        next[at] = { ...next[at], op, status: 'conflict', current: record, problem: 'This highlight was changed in another tab.' };
      } else {
        next[at] = { ...next[at], op, status: 'attention', problem: 'This change was not saved yet.' };
      }
    }
    set({ phase: 'ready', failure: null, refreshFailure: null, items: next });
    persist();
  }

  const controller: AnnotationController = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async load() {
      try {
        // A change acknowledged while the list was on its way may be missing from it: ask again (a few times at most).
        let list: Annotation[] = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const seen = acknowledged;
          list = await fetchAll();
          if (acknowledged === seen) break;
        }
        if (!disposed) merge(list);
      } catch (error) {
        if (disposed) return;
        // A list already shown stays, with a notice that it may be out of date; a first load that fails is the failed phase.
        if (state.phase === 'ready') set({ refreshFailure: problemOf(error) });
        else set({ phase: 'failed', failure: problemOf(error) });
      }
    },

    create(range, color, note = '', fromUndo = false) {
      const op: AnnotationOp = { type: 'create', operation_id: deps.newOperationId(), range, color, note };
      const key = `new:${op.operation_id}`;
      if (fromUndo) undoKeys.add(key);
      const answer = new Promise<Annotation | null>((resolve) => waiting.set(key, resolve));
      queue(item({ key, op, status: 'saving' }));
      return answer;
    },

    setColor(key, color) {
      const entry = find(key);
      if (entry === undefined || entry.base === null || entry.status === 'saving') return;
      if (entry.op === null && entry.base.color === color) return;
      const kept = entry.op?.type === 'update' && entry.op.note !== undefined ? { note: entry.op.note } : {};
      patchItem(key, { op: { type: 'update', operation_id: deps.newOperationId(), id: entry.base.id, expected_revision: entry.base.revision, color, origin: originOf(entry.base), ...kept } });
      void run(key);
    },

    setNote(key, note) {
      const entry = find(key);
      if (entry === undefined || entry.base === null || entry.status === 'saving') return;
      const clean = cleanNote(note);
      const seen = entry.editing?.revision ?? entry.base.revision;
      if (entry.op === null && entry.base.note === clean && seen === entry.base.revision) {
        patchItem(key, { editing: null });
        return;
      }
      const kept = entry.op?.type === 'update' && entry.op.color !== undefined ? { color: entry.op.color } : {};
      patchItem(key, { editing: null, op: { type: 'update', operation_id: deps.newOperationId(), id: entry.base.id, expected_revision: seen, note: clean, origin: originOf(entry.base), ...kept } });
      void run(key);
    },

    beginEdit(key) {
      const entry = find(key);
      if (entry === undefined || entry.base === null) return;
      patchItem(key, { editing: { revision: entry.base.revision } });
    },

    endEdit(key) {
      const entry = find(key);
      if (entry === undefined || entry.editing === null) return;
      patchItem(key, { editing: null });
    },

    remove(key) {
      const entry = find(key);
      if (entry === undefined || entry.status === 'saving') return;
      if (entry.base === null) {
        controller.discard(key);
        return;
      }
      patchItem(key, { op: { type: 'delete', operation_id: deps.newOperationId(), id: entry.base.id, expected_revision: entry.base.revision } });
      void run(key);
    },

    undo(noticeId) {
      const notice = state.notice;
      if (notice === null || notice.id !== noticeId || notice.kind !== 'deleted') return;
      set({ notice: null });
      void controller.create(notice.undo.range, notice.undo.color, notice.undo.note, true);
    },

    dismissNotice(noticeId) {
      if (state.notice?.id === noticeId) set({ notice: null });
    },

    retry(key) {
      const entry = find(key);
      if (entry === undefined || entry.op === null || entry.status === 'saving') return;
      void run(key);
    },

    discard(key) {
      const entry = find(key);
      if (entry === undefined || entry.status === 'saving') return;
      if (entry.base === null) {
        set({ items: state.items.filter((other) => other.key !== key) });
        settle(key, null);
      } else patchItem(key, { op: null, status: 'saved', problem: null, current: null, tombstone: null });
      persist();
      if (entry.base !== null) void controller.load();
    },

    keepMine(key) {
      const entry = find(key);
      if (entry === undefined || entry.status !== 'conflict' || entry.op === null || entry.op.type === 'create' || entry.current === null) return;
      const current = entry.current;
      patchItem(key, { base: current, op: { ...entry.op, operation_id: deps.newOperationId(), expected_revision: current.revision } });
      void run(key);
    },

    keepTheirs(key) {
      const entry = find(key);
      if (entry === undefined || entry.status !== 'conflict' || entry.current === null) return;
      patchItem(key, { base: entry.current, op: null, status: 'saved', problem: null, current: null, tombstone: null, fresh: false, deferred: false });
      persist();
    },

    keepBoth(key) {
      const entry = find(key);
      if (entry === undefined || entry.status !== 'conflict' || entry.op?.type !== 'update' || entry.current === null) return;
      const { op, current } = entry;
      patchItem(key, { base: current, op: null, status: 'saved', problem: null, current: null, tombstone: null, fresh: false, deferred: false });
      void controller.create(current.range, op.color ?? current.color, op.note ?? current.note);
    },

    saveAsNew(key) {
      const entry = find(key);
      const update = entry?.op?.type === 'update' ? entry.op : null;
      const base = entry?.base ?? null;
      const range = base?.range ?? update?.origin?.range;
      if (entry === undefined || entry.status !== 'deleted' || range === undefined) return;
      set({ items: state.items.filter((other) => other.key !== key) });
      persist();
      void controller.create(range, update?.color ?? base?.color ?? update?.origin?.color ?? 'yellow', update?.note ?? base?.note ?? '');
    },

    dismiss(key) {
      const entry = find(key);
      if (entry === undefined || entry.status !== 'deleted') return;
      set({ items: state.items.filter((other) => other.key !== key) });
      persist();
      void controller.load();
    },

    defer(key) {
      const entry = find(key);
      if (entry !== undefined && (entry.status === 'conflict' || entry.status === 'deleted')) patchItem(key, { deferred: true });
    },

    resolve(key) {
      const entry = find(key);
      if (entry !== undefined && (entry.status === 'conflict' || entry.status === 'deleted')) patchItem(key, { deferred: false });
    },

    start() {
      disposed = false;
      void controller.load();
    },

    dispose() {
      disposed = true;
    },
  };
  return controller;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

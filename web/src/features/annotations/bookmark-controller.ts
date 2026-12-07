// The client side of a book's bookmarks (DES-0003, Behaviour 1 and Failure): the list the panel shows, and every change with its own
// save state. A create, rename or delete that has not been acknowledged keeps its request, with its `operation_id`, in
// `sessionStorage` and in the panel as Needs attention with Retry; a retry sends the same request again and the server's operation
// record makes the replay safe (DES-0001). Nothing is Saved to this PC before the server's answer (LOC-07).
//
// A 409 `revision_conflict` or `record_deleted` is kept on the item as the state `conflict` or `deleted`, with the other version,
// for the dialogs of DES-0003 Behaviour 9 (keepMine, keepTheirs and dismiss are the reader's choices there; T-0018 reuses the
// dialogs for notes). A change this tab acknowledges is announced to the other tabs of the book (`announce`), and a reload of the
// list keeps what this tab is editing and every change waiting for an answer. No React imports: the hook (use-bookmarks.ts) wraps
// it and web/test/bookmark-controller.test.ts runs it with a fake server.
import type { Bookmark, CreateBookmarkRequest, DeleteRecordRequest, ReadingLocator, RecordTombstone, UpdateBookmarkRequest } from '../../lib/contracts.ts';
import { isApiFailure } from '../api/client.ts';
import { isBookGone } from '../api/gone-books.ts';
import { failureMessage } from '../api/messages.ts';
import { cleanLabel } from './bookmark-places.ts';

/** The bookmark routes the controller uses (the app's `api` client has them; tests give a fake). */
export interface BookmarkApi {
  listBookmarks(bookId: string, cursor: string | null): Promise<{ bookmarks: Bookmark[]; nextCursor: string | null }>;
  createBookmark(bookId: string, request: CreateBookmarkRequest): Promise<Bookmark>;
  updateBookmark(id: string, request: UpdateBookmarkRequest): Promise<Bookmark>;
  deleteBookmark(id: string, request: DeleteRecordRequest): Promise<RecordTombstone>;
}

/** A change not yet acknowledged: exactly the request that is sent, kept as it is for a retry. */
export type BookmarkOp =
  | { type: 'create'; operation_id: string; locator: ReadingLocator; label: string }
  | { type: 'rename'; operation_id: string; id: string; expected_revision: number; label: string }
  | { type: 'delete'; operation_id: string; id: string; expected_revision: number };

export type ItemStatus = 'saved' | 'saving' | 'attention' | 'conflict' | 'deleted';

export type BookmarkItem = {
  /** The record's ID once it has one, else `new:` and its create's `operation_id`: stable while the item is in the list. */
  key: string;
  /** The record as the server last gave it; null for a create that has not been acknowledged. */
  base: Bookmark | null;
  /** The change waiting for an answer or for Retry. */
  op: BookmarkOp | null;
  status: ItemStatus;
  /** Why the change needs attention, in a sentence. */
  problem: string | null;
  /** `conflict`: the version saved in another tab. */
  current: Bookmark | null;
  /** `deleted`: what is left of the record. */
  tombstone: RecordTombstone | null;
  /** True after this tab's own change was acknowledged: the panel says Saved to this PC beside it. */
  fresh: boolean;
  /** A rename in progress: the revision and label this tab saw when it began, kept while the list is reloaded under it. */
  editing: { revision: number; label: string } | null;
  /** The reader closed the dialog of a `conflict` or `deleted` without choosing: the panel offers Choose to open it again. */
  deferred: boolean;
};

export type BookmarkNotice =
  | { id: number; kind: 'added'; label: string }
  | { id: number; kind: 'deleted'; label: string; undo: { locator: ReadingLocator; label: string } }
  | { id: number; kind: 'failed'; key: string };

export type BookmarksState = {
  phase: 'loading' | 'ready' | 'failed';
  failure: string | null;
  /** A reload failed while the list was already shown: the list may be out of date (the panel says so, with Retry). */
  refreshFailure: string | null;
  items: BookmarkItem[];
  notice: BookmarkNotice | null;
};

export type BookmarkControllerDeps = {
  bookId: string;
  tabId: string;
  api: BookmarkApi;
  storage: Storage | null;
  newOperationId: () => string;
  /** Tells the other tabs of the book that this tab's change was acknowledged (the `readnest-annotations` channel). */
  announce?: () => void;
};

export interface BookmarkController {
  getState(): BookmarksState;
  subscribe(listener: () => void): () => void;
  /** Starts the controller: loads the list. Calling it again after `dispose` (a development double run of effects) restarts it. */
  start(): void;
  /** Loads the list; a later call reloads it, keeping every change that is still waiting. */
  load(): Promise<void>;
  add(locator: ReadingLocator, label: string): void;
  /** Begins a rename: the revision this tab sees now is the one the rename is sent on, however the list changes meanwhile. */
  startEdit(key: string): void;
  /** Ends a rename without a change. */
  cancelEdit(key: string): void;
  rename(key: string, label: string): void;
  remove(key: string): void;
  /** Sends a waiting change again with its own `operation_id`. */
  retry(key: string): void;
  /** Gives up a waiting change: a create vanishes, a rename or delete leaves the record as the server has it. */
  discard(key: string): void;
  /** Conflict dialog: sends this tab's change again on the current revision, with a new `operation_id`. */
  keepMine(key: string): void;
  /** Conflict dialog: drops this tab's change and shows the other version. */
  keepTheirs(key: string): void;
  /** Deleted dialog: drops this tab's change; the bookmark stays deleted. */
  dismiss(key: string): void;
  /** Closes the dialog of a conflict or deletion without choosing (Escape); the item keeps its unsaved change. */
  defer(key: string): void;
  /** Opens the dialog of a conflict or deletion again. */
  resolve(key: string): void;
  /** Makes the bookmark the last delete removed, again (a new bookmark with the same place and label). */
  undo(noticeId: number): void;
  dismissNotice(noticeId: number): void;
  dispose(): void;
}

const MAX_STORED_OPS = 200;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const pendingKey = (bookId: string): string => `readnest:bookmarks-pending:${bookId}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The changes a previous page of this tab left unacknowledged; anything that does not read as one is dropped. */
export function readPendingOps(storage: Storage | null, bookId: string): BookmarkOp[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(pendingKey(bookId));
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ops: BookmarkOp[] = [];
    for (const entry of parsed.slice(0, MAX_STORED_OPS)) {
      if (!isObject(entry) || typeof entry.operation_id !== 'string' || !OPERATION_ID.test(entry.operation_id)) continue;
      if (entry.type === 'create' && isObject(entry.locator) && typeof entry.label === 'string') {
        ops.push({ type: 'create', operation_id: entry.operation_id, locator: entry.locator as unknown as ReadingLocator, label: entry.label });
      } else if (entry.type === 'rename' && typeof entry.id === 'string' && Number.isInteger(entry.expected_revision) && typeof entry.label === 'string') {
        ops.push({ type: 'rename', operation_id: entry.operation_id, id: entry.id, expected_revision: entry.expected_revision as number, label: entry.label });
      } else if (entry.type === 'delete' && typeof entry.id === 'string' && Number.isInteger(entry.expected_revision)) {
        ops.push({ type: 'delete', operation_id: entry.operation_id, id: entry.id, expected_revision: entry.expected_revision as number });
      }
    }
    return ops;
  } catch {
    return [];
  }
}

export const labelOf = (item: BookmarkItem): string => (item.op?.type === 'create' || item.op?.type === 'rename' ? item.op.label : (item.base?.label ?? ''));
export const locatorOf = (item: BookmarkItem): ReadingLocator | null => (item.op?.type === 'create' ? item.op.locator : (item.base?.locator ?? null));

const LIMIT_MESSAGE = 'This book already has the most bookmarks Readnest keeps (5,000). Delete some to add more.';

function problemOf(error: unknown): string {
  if (isApiFailure(error)) {
    if (error.code === 'limit_reached') return LIMIT_MESSAGE;
    return failureMessage(error);
  }
  return 'This change was not saved.';
}

export function createBookmarkController(deps: BookmarkControllerDeps): BookmarkController {
  const { bookId, tabId, api, storage } = deps;
  let state: BookmarksState = { phase: 'loading', failure: null, refreshFailure: null, items: [], notice: null };
  const listeners = new Set<() => void>();
  /** Changes a previous page left behind: they become items when the list loads (a rename or delete needs its record). */
  let restored: BookmarkOp[] = readPendingOps(storage, bookId);
  let acknowledged = 0;
  let noticeCount = 0;
  let disposed = false;

  const set = (patch: Partial<BookmarksState>): void => {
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
    const ops = [...state.items.flatMap((item) => (item.op === null ? [] : [item.op])), ...restored];
    try {
      // Nothing is kept for a book the tab knows was deleted (DES-0004, Behaviour 8).
      if (ops.length === 0 || isBookGone(bookId)) storage.removeItem(pendingKey(bookId));
      else storage.setItem(pendingKey(bookId), JSON.stringify(ops));
    } catch {
      // sessionStorage may be full or refused; the change still goes to the server.
    }
  };

  const notify = (notice: DistributiveOmit<BookmarkNotice, 'id'>): void => {
    noticeCount += 1;
    set({ notice: { ...notice, id: noticeCount } as BookmarkNotice });
  };

  const patchItem = (key: string, patch: Partial<BookmarkItem>): void => {
    set({ items: state.items.map((item) => (item.key === key ? { ...item, ...patch } : item)) });
  };

  const find = (key: string): BookmarkItem | undefined => state.items.find((item) => item.key === key);

  async function send(op: BookmarkOp): Promise<Bookmark | RecordTombstone> {
    switch (op.type) {
      case 'create':
        return api.createBookmark(bookId, { operation_id: op.operation_id, tab_id: tabId, locator: op.locator, label: op.label });
      case 'rename':
        return api.updateBookmark(op.id, { operation_id: op.operation_id, expected_revision: op.expected_revision, tab_id: tabId, label: op.label });
      case 'delete':
        return api.deleteBookmark(op.id, { operation_id: op.operation_id, expected_revision: op.expected_revision, tab_id: tabId });
    }
  }

  async function run(key: string): Promise<void> {
    const item = find(key);
    const op = item?.op ?? null;
    if (item === undefined || op === null) return;
    patchItem(key, { status: 'saving', problem: null, current: null, tombstone: null, fresh: false, editing: null, deferred: false });
    persist();
    let answer: Bookmark | RecordTombstone;
    try {
      answer = await send(op);
    } catch (error) {
      if (disposed) return;
      if (isApiFailure(error) && error.kind === 'conflict' && error.current !== null && 'label' in error.current) {
        patchItem(key, { status: 'conflict', current: error.current, problem: 'This bookmark was changed in another tab.' });
      } else if (isApiFailure(error) && error.kind === 'deleted') {
        patchItem(key, { status: 'deleted', tombstone: error.tombstone, problem: 'This was deleted in another tab.' });
      } else {
        patchItem(key, { status: 'attention', problem: problemOf(error) });
      }
      notify({ kind: 'failed', key });
      persist();
      return;
    }
    acknowledged += 1;
    if (op.type === 'delete') {
      const gone = find(key);
      set({ items: state.items.filter((entry) => entry.key !== key) });
      if (gone?.base) notify({ kind: 'deleted', label: gone.base.label, undo: { locator: gone.base.locator, label: gone.base.label } });
    } else {
      const record = answer as Bookmark;
      set({
        items: state.items
          .filter((entry) => entry.key === key || entry.base?.id !== record.id)
          .map((entry) => (entry.key === key ? { ...entry, key: record.id, base: record, op: null, status: 'saved' as const, problem: null, current: null, tombstone: null, fresh: true, editing: null, deferred: false } : entry)),
      });
      if (op.type === 'create') notify({ kind: 'added', label: record.label });
    }
    persist();
    deps.announce?.();
    // A new bookmark takes its place in reading order, which the server decides.
    if (op.type === 'create' && !disposed) void controller.load();
  }

  const queue = (item: BookmarkItem): void => {
    set({ items: [...state.items, item] });
    persist();
    void run(item.key);
  };

  async function fetchAll(): Promise<Bookmark[]> {
    const all: Bookmark[] = [];
    let cursor: string | null = null;
    do {
      const page: { bookmarks: Bookmark[]; nextCursor: string | null } = await api.listBookmarks(bookId, cursor);
      all.push(...page.bookmarks);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return all;
  }

  function merge(server: Bookmark[]): void {
    const byId = new Map(server.map((record) => [record.id, record]));
    const next: BookmarkItem[] = [];
    for (const record of server) {
      const existing = state.items.find((item) => item.base?.id === record.id);
      if (existing !== undefined && existing.op !== null) {
        next.push(existing);
        continue;
      }
      next.push({
        key: record.id,
        base: record,
        op: null,
        status: 'saved',
        problem: null,
        current: null,
        tombstone: null,
        fresh: existing !== undefined && existing.fresh && existing.base?.revision === record.revision,
        editing: existing?.editing ?? null,
        deferred: false,
      });
    }
    // Changes of this tab that wait: a create has no record yet; a rename or delete keeps its record while the server lists it.
    // A rename being typed stays too, so that the text is not lost and saving it meets the deletion (the deleted dialog).
    for (const item of state.items) {
      if (next.some((entry) => entry.key === item.key)) continue;
      if (item.op === null) {
        if (item.editing !== null) next.push(item);
      } else if (item.base === null || byId.has(item.base.id) || item.status === 'deleted' || item.status === 'saving') {
        // A deleted dialog (or its Choose, after Escape) stays until the reader chooses, though the record is gone; so does a change
        // still in flight, whose answer says what became of it. (Only a waiting delete of a record that is gone needs nothing kept.)
        next.push(item);
      } else if (item.status === 'conflict' || item.op.type === 'rename') {
        // The other tab has since deleted what this tab's change is about: the reader is told, and the label is not lost.
        next.push({ ...item, status: 'deleted', current: null, tombstone: { id: item.base.id, revision: item.base.revision + 1, deleted_at: new Date().toISOString() }, problem: 'This was deleted in another tab.', deferred: false });
      }
    }
    // Changes a previous page left: each one needs its record (rename, delete) or none (create).
    const left = restored;
    restored = [];
    for (const op of left) {
      if (op.type === 'create') {
        if (next.some((item) => item.op?.operation_id === op.operation_id)) continue;
        next.push({ key: `new:${op.operation_id}`, base: null, op, status: 'attention', problem: 'This bookmark was not saved yet.', current: null, tombstone: null, fresh: false, editing: null, deferred: false });
        continue;
      }
      const at = next.findIndex((item) => item.base?.id === op.id && item.op === null);
      if (at < 0) continue;
      const record = next[at].base;
      // Another tab changed the record since this change was made: the conflict dialog, not a silent retry. A change this tab
      // itself acknowledged without hearing back is no conflict: a retry replays it.
      if (record !== null && record.revision !== op.expected_revision && record.updated_in !== tabId) {
        next[at] = { ...next[at], op, status: 'conflict', current: record, problem: 'This bookmark was changed in another tab.' };
      } else {
        next[at] = { ...next[at], op, status: 'attention', problem: 'This change was not saved yet.' };
      }
    }
    set({ phase: 'ready', failure: null, refreshFailure: null, items: next });
    persist();
  }

  const controller: BookmarkController = {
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
        let list: Bookmark[] = [];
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

    add(locator, label) {
      const op: BookmarkOp = { type: 'create', operation_id: deps.newOperationId(), locator, label: cleanLabel(label) };
      queue({ key: `new:${op.operation_id}`, base: null, op, status: 'saving', problem: null, current: null, tombstone: null, fresh: false, editing: null, deferred: false });
    },

    startEdit(key) {
      const item = find(key);
      if (item === undefined || item.base === null || item.op !== null || item.status !== 'saved') return;
      patchItem(key, { editing: { revision: item.base.revision, label: item.base.label } });
    },

    cancelEdit(key) {
      const item = find(key);
      if (item === undefined || item.editing === null) return;
      patchItem(key, { editing: null });
      // What the list held back while the field was open (a record deleted meanwhile) is let go.
      void controller.load();
    },

    rename(key, label) {
      const item = find(key);
      if (item === undefined || item.base === null || item.status === 'saving') return;
      const seen = item.editing ?? { revision: item.base.revision, label: item.base.label };
      const clean = cleanLabel(label, seen.label);
      if (clean === seen.label && item.op === null) {
        controller.cancelEdit(key);
        return;
      }
      patchItem(key, { editing: null, op: { type: 'rename', operation_id: deps.newOperationId(), id: item.base.id, expected_revision: seen.revision, label: clean } });
      void run(key);
    },

    remove(key) {
      const item = find(key);
      if (item === undefined || item.status === 'saving') return;
      if (item.base === null) {
        controller.discard(key);
        return;
      }
      patchItem(key, { op: { type: 'delete', operation_id: deps.newOperationId(), id: item.base.id, expected_revision: item.base.revision } });
      void run(key);
    },

    retry(key) {
      const item = find(key);
      if (item === undefined || item.op === null || item.status === 'saving') return;
      void run(key);
    },

    discard(key) {
      const item = find(key);
      if (item === undefined || item.status === 'saving') return;
      if (item.base === null) set({ items: state.items.filter((entry) => entry.key !== key) });
      else patchItem(key, { op: null, status: 'saved', problem: null, current: null, tombstone: null });
      persist();
      if (item.base !== null) void controller.load();
    },

    keepMine(key) {
      const item = find(key);
      if (item === undefined || item.status !== 'conflict' || item.op === null || item.op.type === 'create' || item.current === null) return;
      const current = item.current;
      patchItem(key, { base: current, op: { ...item.op, operation_id: deps.newOperationId(), expected_revision: current.revision } });
      void run(key);
    },

    keepTheirs(key) {
      const item = find(key);
      if (item === undefined || item.status !== 'conflict' || item.current === null) return;
      patchItem(key, { base: item.current, op: null, status: 'saved', problem: null, current: null, tombstone: null, fresh: false, editing: null, deferred: false });
      persist();
    },

    dismiss(key) {
      const item = find(key);
      if (item === undefined || item.status !== 'deleted') return;
      set({ items: state.items.filter((entry) => entry.key !== key) });
      persist();
      void controller.load();
    },

    defer(key) {
      const item = find(key);
      if (item !== undefined && (item.status === 'conflict' || item.status === 'deleted')) patchItem(key, { deferred: true });
    },

    resolve(key) {
      const item = find(key);
      if (item !== undefined && (item.status === 'conflict' || item.status === 'deleted')) patchItem(key, { deferred: false });
    },

    undo(noticeId) {
      const notice = state.notice;
      if (notice === null || notice.id !== noticeId || notice.kind !== 'deleted') return;
      set({ notice: null });
      controller.add(notice.undo.locator, notice.undo.label);
    },

    dismissNotice(noticeId) {
      if (state.notice?.id === noticeId) set({ notice: null });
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

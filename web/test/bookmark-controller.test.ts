// The client side of bookmarks (DES-0003, Behaviour 1 and Failure; T-0017): the list, each change with its own save state, the
// request kept with its operation_id until it is acknowledged, Retry that replays it, Undo, and the labels and places a bookmark
// is made from. A fake server stands in for the API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bookmark, CreateBookmarkRequest, DeleteRecordRequest, EpubLocatorV1, ReadingLocator, RecordTombstone, UpdateBookmarkRequest } from '../src/lib/contracts.ts';
import { ApiFailure } from '../src/features/api/client.ts';
import { cleanLabel, epubBookmark, pdfBookmark, txtLabel, txtLocator } from '../src/features/annotations/bookmark-places.ts';
import { createBookmarkController, labelOf, pendingKey, readPendingOps, type BookmarkApi } from '../src/features/annotations/bookmark-controller.ts';
import { tabId } from '../src/features/annotations/tab.ts';

const HASH = 'c'.repeat(64);
const txt = (offset: number): ReadingLocator => ({ format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: offset } });
const offsetOf = (record: Bookmark): number => (record.locator.format === 'txt' ? record.locator.position.text_offset : 0);

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

/** A server that keeps bookmarks in memory in position order; `fail` makes the next calls reject as given. */
function fakeServer() {
  const records: Bookmark[] = [];
  const seen: { op: string; operation_id: string }[] = [];
  const answers = new Map<string, Bookmark>();
  let failing: ApiFailure | null = null;
  const api: BookmarkApi = {
    async listBookmarks() {
      return { bookmarks: [...records].sort((a, b) => offsetOf(a) - offsetOf(b)).map((record) => ({ ...record })), nextCursor: null };
    },
    async createBookmark(_bookId: string, request: CreateBookmarkRequest) {
      seen.push({ op: 'create', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const earlier = answers.get(request.operation_id);
      if (earlier !== undefined) return earlier;
      const record: Bookmark = {
        id: `id-${request.operation_id}`,
        locator: request.locator,
        label: request.label,
        revision: 1,
        created_at: '2026-11-28T10:00:00.000Z',
        updated_at: '2026-11-28T10:00:00.000Z',
        updated_in: request.tab_id,
      };
      records.push(record);
      answers.set(request.operation_id, record);
      return record;
    },
    async updateBookmark(id: string, request: UpdateBookmarkRequest) {
      seen.push({ op: 'rename', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const record = records.find((entry) => entry.id === id);
      if (record === undefined) throw new ApiFailure('deleted', 409, 'record_deleted', null, { id, revision: 2, deleted_at: 't' });
      if (record.revision !== request.expected_revision) throw new ApiFailure('conflict', 409, 'revision_conflict', { ...record });
      record.label = request.label;
      record.revision += 1;
      record.updated_in = request.tab_id;
      return { ...record };
    },
    async deleteBookmark(id: string, request: DeleteRecordRequest): Promise<RecordTombstone> {
      seen.push({ op: 'delete', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const at = records.findIndex((entry) => entry.id === id);
      if (at < 0) throw new ApiFailure('deleted', 409, 'record_deleted', null, { id, revision: 2, deleted_at: 't' });
      const [gone] = records.splice(at, 1);
      return { id, revision: gone.revision + 1, deleted_at: '2026-11-28T10:05:00.000Z' };
    },
  };
  return { api, records, seen, fail: (error: ApiFailure | null) => (failing = error) };
}

let counter = 0;
const nextId = (): string => `op-${String(++counter).padStart(8, '0')}`;

function controllerFor(server: ReturnType<typeof fakeServer>, storage: Storage = new MemoryStorage(), tab = 'tab-aaaaaaaa') {
  const announced = { count: 0 };
  const controller = createBookmarkController({ bookId: 'book-1', tabId: tab, api: server.api, storage, newOperationId: nextId, announce: () => (announced.count += 1) });
  return { controller, storage, announced };
}

/** Waits for the microtasks a change needs to settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

test('a bookmark is added, listed in the server order, renamed, and deleted with an Undo that makes it again', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().items, [], 'an empty book lists nothing');

  controller.add(txt(900), 'Second place');
  assert.equal(controller.getState().items[0].status, 'saving', 'nothing is saved before the answer');
  await settle();
  controller.add(txt(100), 'First place');
  await settle();
  assert.deepEqual(
    controller.getState().items.map((item) => [labelOf(item), item.status]),
    [
      ['First place', 'saved'],
      ['Second place', 'saved'],
    ],
    'in reading order, as the server lists them',
  );
  assert.equal(controller.getState().notice?.kind, 'added');

  const [first] = controller.getState().items;
  controller.rename(first.key, '  My   place ');
  assert.equal(controller.getState().items[0].status, 'saving');
  await settle();
  assert.equal(labelOf(controller.getState().items[0]), 'My place', 'white space is folded');
  assert.equal(controller.getState().items[0].base?.revision, 2);
  assert.equal(controller.getState().items[0].fresh, true, 'Saved to this PC after the answer');

  controller.remove(controller.getState().items[0].key);
  await settle();
  assert.deepEqual(controller.getState().items.map(labelOf), ['Second place']);
  const notice = controller.getState().notice;
  assert.equal(notice?.kind, 'deleted');
  assert.equal(server.records.length, 1);

  controller.undo(notice!.id);
  await settle();
  assert.deepEqual(controller.getState().items.map(labelOf), ['My place', 'Second place'], 'Undo brings back the renamed label in its place');
  assert.equal(server.records.find((record) => record.label === 'My place')?.updated_in, 'tab-aaaaaaaa', 'the tab ID travels with the change');
});

test('a create that gets no answer stays as Needs attention with its request in sessionStorage, and Retry replays the same operation_id', async () => {
  const server = fakeServer();
  const { controller, storage } = controllerFor(server);
  await controller.load();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.add(txt(5), 'Lost');
  await settle();
  const [item] = controller.getState().items;
  assert.equal(item.status, 'attention');
  assert.match(item.problem ?? '', /isn't running/);
  assert.equal(controller.getState().notice?.kind, 'failed');
  const stored = readPendingOps(storage, 'book-1');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].operation_id, item.op?.operation_id);

  server.fail(null);
  controller.retry(item.key);
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.deepEqual(
    server.seen.map((call) => call.operation_id),
    [item.op!.operation_id, item.op!.operation_id],
    'the retry sends the same operation_id',
  );
  assert.equal(server.records.length, 1);
  assert.equal(storage.getItem(pendingKey('book-1')), null, 'the request is forgotten once it is acknowledged');
});

test('an unacknowledged change survives a reload of the tab: a create and a rename come back as Needs attention', async () => {
  const server = fakeServer();
  const first = controllerFor(server);
  await first.controller.load();
  first.controller.add(txt(10), 'Kept');
  await settle();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  first.controller.add(txt(20), 'Never sent');
  first.controller.rename(first.controller.getState().items[0].key, 'Renamed');
  await settle();
  assert.equal(readPendingOps(first.storage, 'book-1').length, 2);

  server.fail(null);
  const second = controllerFor(server, first.storage);
  await second.controller.load();
  assert.deepEqual(
    second.controller.getState().items.map((item) => [labelOf(item), item.status]),
    [
      ['Renamed', 'attention'],
      ['Never sent', 'attention'],
    ],
  );
  for (const item of second.controller.getState().items) second.controller.retry(item.key);
  await settle();
  assert.deepEqual(
    second.controller.getState().items.map((item) => [labelOf(item), item.status]),
    [
      ['Renamed', 'saved'],
      ['Never sent', 'saved'],
    ],
  );
  assert.equal(readPendingOps(first.storage, 'book-1').length, 0);
});

test('a failed delete leaves the bookmark listed as Needs attention; Discard drops the change', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Stay');
  await settle();
  server.fail(new ApiFailure('http', 500, null));
  controller.remove(controller.getState().items[0].key);
  await settle();
  assert.equal(controller.getState().items[0].status, 'attention');
  assert.equal(labelOf(controller.getState().items[0]), 'Stay');
  server.fail(null);
  controller.discard(controller.getState().items[0].key);
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.equal(controller.getState().items[0].op, null);
});

test('a stale rename is kept as a conflict with the other version, and a rename of a deleted bookmark as deleted; neither revives anything', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Mine');
  await settle();
  server.records[0].revision = 5;
  server.records[0].label = 'Theirs';
  controller.rename(controller.getState().items[0].key, 'Changed here');
  await settle();
  let item = controller.getState().items[0];
  assert.equal(item.status, 'conflict');
  assert.equal(item.current?.label, 'Theirs');
  assert.equal(labelOf(item), 'Changed here', 'this tab keeps its own version until the reader chooses');

  server.records.length = 0;
  controller.retry(item.key);
  await settle();
  item = controller.getState().items[0];
  assert.equal(item.status, 'deleted');
  assert.equal(server.records.length, 0, 'nothing is recreated');
});

test('a label is 1 to 200 characters of folded text; TXT takes the first words at the position, EPUB the chapter title, PDF the page', () => {
  assert.equal(cleanLabel('  a \n\t b\u0000 '), 'a b');
  assert.equal(cleanLabel('   '), 'Bookmark');
  assert.equal(cleanLabel('x'.repeat(500)).length, 200);
  const text = 'Passage 12. The lamps were lit along the harbour wall, one by one, until the whole water shone like a long street of gold.\n\nPassage 13. Next.';
  const label = txtLabel(text, 0);
  assert.ok(label.startsWith('Passage 12. The lamps were lit') && label.endsWith('…') && label.length <= 81, label);
  assert.equal(txtLabel(text, text.indexOf('Passage 13')), 'Passage 13. Next.');
  assert.equal(txtLabel('', 0), 'Bookmark');
  assert.deepEqual(txtLocator(HASH, text, 3), { format: 'txt', schema_version: 1, content_version: HASH, position: { text_offset: 3 }, quote: text.slice(3, 203) });

  const epub = epubBookmark(HASH, {
    href: 'OEBPS/chapter-2.xhtml',
    progression: 0.4,
    total_progression: 0.3,
    chapter_index: 1,
    chapter_count: 5,
    quote: 'q',
    chapter_title: 'Chapter 2. The lettered stones',
  });
  assert.equal(epub.label, 'Chapter 2. The lettered stones');
  assert.deepEqual(epub.locator, {
    format: 'epub',
    schema_version: 1,
    content_version: HASH,
    position: { href: 'OEBPS/chapter-2.xhtml', progression: 0.4 },
    total_progression: 0.3,
    quote: 'q',
  } satisfies EpubLocatorV1);
  assert.equal(epubBookmark(HASH, { href: 'a', progression: 0, total_progression: 0, chapter_index: 2, chapter_count: 5 }).label, 'Chapter 3', 'a chapter the contents do not name');
  assert.deepEqual(pdfBookmark(HASH, { page: 7, offset_y: 0.25 }), {
    locator: { format: 'pdf', schema_version: 1, content_version: HASH, position: { page: 7, offset_y: 0.25 } },
    label: 'Page 7',
  });
});

test('stored requests are read strictly: anything that is not a well-formed request is dropped', () => {
  const storage = new MemoryStorage();
  storage.setItem(
    pendingKey('b'),
    JSON.stringify([
      { type: 'create', operation_id: 'op-aaaaaaaa', locator: txt(1), label: 'ok' },
      { type: 'rename', operation_id: 'op-bbbbbbbb', id: 'x', expected_revision: 2, label: 'ok' },
      { type: 'delete', operation_id: 'op-cccccccc', id: 'x', expected_revision: 2 },
      { type: 'delete', operation_id: 'short', id: 'x', expected_revision: 2 },
      { type: 'rename', operation_id: 'op-dddddddd', id: 'x', expected_revision: 'two', label: 'bad' },
      'junk',
    ]),
  );
  assert.deepEqual(
    readPendingOps(storage, 'b').map((op) => op.type),
    ['create', 'rename', 'delete'],
  );
  storage.setItem(pendingKey('b'), '{not json');
  assert.deepEqual(readPendingOps(storage, 'b'), []);
  assert.deepEqual(readPendingOps(null, 'b'), []);
});

test('the tab ID is 8 to 64 characters of [A-Za-z0-9_-], made once and kept in sessionStorage', () => {
  const storage = new MemoryStorage();
  (globalThis as { window?: unknown }).window = { sessionStorage: storage };
  try {
    const id = tabId();
    assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(tabId(), id);
    assert.equal(storage.getItem('readnest:tab-id'), id);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test("Keep this tab's version sends the change again on the current revision with a new operation_id; Keep the other version drops it", async () => {
  const server = fakeServer();
  const { controller, announced } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'First');
  await settle();
  controller.add(txt(2), 'Second');
  await settle();
  assert.equal(announced.count, 2, 'each acknowledged change is announced to the other tabs');
  const [first, second] = controller.getState().items.map((item) => item.key);
  for (const record of server.records) {
    record.revision = 5;
    record.label = `Theirs ${record.label}`;
    record.updated_in = 'tab-bbbbbbbb';
  }
  controller.rename(first, 'Mine 1');
  controller.rename(second, 'Mine 2');
  await settle();
  assert.deepEqual(controller.getState().items.map((item) => item.status), ['conflict', 'conflict']);
  assert.equal(announced.count, 2, 'a conflict is not announced');
  const sentBefore = server.seen.length;

  controller.keepMine(first);
  await settle();
  assert.equal(server.records[0].label, 'Mine 1');
  assert.equal(server.records[0].revision, 6);
  assert.equal(server.seen.length, sentBefore + 1);
  const ids = new Set(server.seen.map((entry) => entry.operation_id));
  assert.equal(ids.size, server.seen.length, 'a new operation_id for the new request');
  assert.equal(controller.getState().items[0].status, 'saved');

  controller.keepTheirs(second);
  await settle();
  const other = controller.getState().items[1];
  assert.equal(other.status, 'saved');
  assert.equal(other.op, null);
  assert.equal(labelOf(other), 'Theirs Second');
  assert.equal(server.records[1].label, 'Theirs Second');
  assert.equal(announced.count, 3);
});

test('a rename is sent on the revision its tab saw when it began, though the list was reloaded under it; a record deleted meanwhile stays until the rename ends', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Shared');
  await settle();
  controller.add(txt(2), 'Doomed');
  await settle();
  const [shared, doomed] = controller.getState().items.map((item) => item.key);
  controller.startEdit(shared);
  controller.startEdit(doomed);

  // The other tab renames the first and deletes the second; this tab reloads its list.
  server.records[0].label = 'Other tab label';
  server.records[0].revision = 2;
  server.records.splice(1, 1);
  await controller.load();
  const items = controller.getState().items;
  assert.deepEqual(items.map((item) => item.key), [shared, doomed], 'both records are still listed while they are being renamed');
  assert.equal(items[0].base?.label, 'Other tab label');

  controller.rename(shared, 'This tab label');
  await settle();
  assert.equal(controller.getState().items[0].status, 'conflict', 'saved on the old revision: the other version is offered, not overwritten');
  assert.equal(controller.getState().items[0].current?.label, 'Other tab label');
  assert.equal(server.records[0].label, 'Other tab label');

  controller.rename(doomed, 'Revived?');
  await settle();
  assert.equal(controller.getState().items[1].status, 'deleted');
  assert.equal(server.records.length, 1, 'nothing is revived');
  controller.dismiss(doomed);
  await settle();
  assert.deepEqual(controller.getState().items.map((item) => item.key), [shared]);

  // A rename that is cancelled lets go of a record that is gone.
  const other = fakeServer();
  const second = controllerFor(other);
  await second.controller.load();
  second.controller.add(txt(1), 'Gone soon');
  await settle();
  const key = second.controller.getState().items[0].key;
  second.controller.startEdit(key);
  other.records.length = 0;
  await second.controller.load();
  assert.equal(second.controller.getState().items.length, 1);
  second.controller.cancelEdit(key);
  await settle();
  assert.equal(second.controller.getState().items.length, 0);
});

test('Escape defers a dialog and Choose opens it again; a reload of the tab shows the conflict again, and a replayed own change is no conflict', async () => {
  const server = fakeServer();
  const first = controllerFor(server);
  await first.controller.load();
  first.controller.add(txt(1), 'Mine');
  await settle();
  const key = first.controller.getState().items[0].key;
  server.records[0].revision = 4;
  server.records[0].label = 'Theirs';
  server.records[0].updated_in = 'tab-bbbbbbbb';
  first.controller.rename(key, 'Changed here');
  await settle();
  first.controller.defer(key);
  assert.equal(first.controller.getState().items[0].deferred, true);
  first.controller.resolve(key);
  assert.equal(first.controller.getState().items[0].deferred, false);

  const second = controllerFor(server, first.storage);
  await second.controller.load();
  const [item] = second.controller.getState().items;
  assert.equal(item.status, 'conflict');
  assert.equal(item.current?.label, 'Theirs');
  assert.equal(labelOf(item), 'Changed here', 'the unsaved label is kept across the reload');

  // The record was last changed by this very tab (an acknowledgement that did not arrive): Retry replays it.
  server.records[0].updated_in = 'tab-aaaaaaaa';
  const third = controllerFor(server, first.storage);
  await third.controller.load();
  assert.equal(third.controller.getState().items[0].status, 'attention');
});

test('a reload keeps a bookmark in the deleted state, with the reader\'s label, until the reader chooses (DES-0003, Behaviour 9)', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Mine');
  await settle();
  server.records.length = 0; // the other tab deleted it
  controller.rename(controller.getState().items[0].key, 'Typed here');
  await settle();
  assert.equal(controller.getState().items[0].status, 'deleted');

  await controller.load(); // the tab becomes visible again, or another tab announces a change
  const items = controller.getState().items;
  assert.equal(items.length, 1, 'the deleted dialog is not dropped by the reload');
  assert.equal(items[0].status, 'deleted');
  assert.equal(labelOf(items[0]), 'Typed here', 'the typed label is kept');
  assert.equal(server.records.length, 0, 'nothing is recreated');

  controller.dismiss(items[0].key);
  assert.equal(controller.getState().items.length, 0, 'the reader\'s choice ends it');
});

test('a reload that fails while the list is shown keeps the list, says it may be out of date, and a later reload clears that', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Mine');
  await settle();
  const list = server.api.listBookmarks;
  server.api.listBookmarks = async () => {
    throw new ApiFailure('runtime_stopped', 0, null);
  };
  await controller.load();
  let state = controller.getState();
  assert.equal(state.phase, 'ready', 'the shown list stays');
  assert.equal(state.items.length, 1);
  assert.equal(typeof state.refreshFailure, 'string', 'the failure is not silent');

  server.api.listBookmarks = list;
  await controller.load();
  state = controller.getState();
  assert.equal(state.refreshFailure, null, 'Retry that succeeds clears the notice');
  assert.equal(state.items.length, 1);
});

test('a rename that waits for Retry when a reload finds the bookmark deleted in another tab is asked about, not dropped, and keeps its text', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Old');
  await settle();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.rename(controller.getState().items[0].key, 'Typed here');
  await settle();
  server.fail(null);
  server.records.length = 0;
  await controller.load();
  const item = controller.getState().items[0];
  assert.equal(item?.status, 'deleted');
  assert.equal(labelOf(item), 'Typed here');
});

test('a rename in flight when a reload finds the bookmark deleted in another tab stays, and its answer says what became of it', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Old');
  await settle();
  const update = server.api.updateBookmark;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  server.api.updateBookmark = async (id, request) => {
    await held;
    return update(id, request);
  };
  controller.rename(controller.getState().items[0].key, 'Typed here');
  await settle();
  assert.equal(controller.getState().items[0].status, 'saving');
  server.records.length = 0;
  await controller.load();
  assert.equal(controller.getState().items.length, 1, 'the change in flight is not dropped by the reload');
  release();
  await settle();
  const item = controller.getState().items[0];
  assert.equal(item?.status, 'deleted');
  assert.equal(labelOf(item), 'Typed here');
});

test('T-0023 fix 2: a failed rename whose Retry succeeds, or that is discarded, leaves no failed notice; a conflict keeps it', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  controller.add(txt(1), 'Mine');
  await settle();
  const key = controller.getState().items[0].key;
  const failedKey = (): string | null => {
    const notice = controller.getState().notice;
    return notice?.kind === 'failed' ? notice.key : null;
  };
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.rename(key, 'Renamed');
  await settle();
  assert.equal(failedKey(), key);
  server.fail(null);
  controller.retry(key);
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.equal(controller.getState().notice, null, 'saved: nothing may say "needs attention" for it');

  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.rename(key, 'Again');
  await settle();
  assert.equal(failedKey(), key);
  controller.discard(key);
  assert.equal(controller.getState().notice, null, 'discarded: the notice goes with the change');

  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.rename(key, 'Third');
  await settle();
  server.fail(null);
  server.records[0].revision = 9;
  controller.retry(key);
  await settle();
  assert.equal(controller.getState().items[0].status, 'conflict');
  assert.equal(failedKey(), key, 'a waiting conflict keeps its notice, which says so');
});

// The client side of highlights and notes (DES-0003, Behaviour 2, 3 and 9, Failure; T-0018): the list, each change with its own save
// state, the request kept with its operation_id until it is acknowledged, Retry that replays it, and the conflict and deleted
// states with Keep this tab's version, Keep the other version, Keep both and Save as new. A fake server stands in for the API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Annotation, CreateAnnotationRequest, DeleteRecordRequest, RecordTombstone, TxtRangeV1, UpdateAnnotationRequest } from '../src/lib/contracts.ts';
import { ApiFailure } from '../src/features/api/client.ts';
import { ANNOTATION_NOTE_MAX } from '../src/lib/contracts.ts';
import { plainText } from '../src/lib/local/records.ts';
import { ANNOTATION_NOTICE_MS, annotationsPendingKey, cleanNote, colorOf, createAnnotationController, needsAttention, noteOf, quoteStart, readPendingAnnotationOps, type AnnotationApi } from '../src/features/annotations/annotation-controller.ts';

const HASH = 'd'.repeat(64);
const range = (start: number): TxtRangeV1 => ({ format: 'txt', schema_version: 1, content_version: HASH, range: { start, end: start + 5 }, quote: { exact: 'hello', prefix: '', suffix: '' } });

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

const startOf = (record: Annotation): number => (record.range.format === 'txt' ? record.range.range.start : 0);

function fakeServer() {
  const records: Annotation[] = [];
  const seen: { op: string; operation_id: string }[] = [];
  const answers = new Map<string, Annotation>();
  let failing: ApiFailure | null = null;
  const api: AnnotationApi = {
    async listAnnotations() {
      return { annotations: [...records].sort((a, b) => startOf(a) - startOf(b)).map((record) => ({ ...record })), nextCursor: null };
    },
    async createAnnotation(_bookId: string, request: CreateAnnotationRequest) {
      seen.push({ op: 'create', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const earlier = answers.get(request.operation_id);
      if (earlier !== undefined) return earlier;
      const record: Annotation = {
        id: `id-${request.operation_id}`,
        kind: 'highlight',
        range: request.range,
        color: request.color,
        note: request.note ?? '',
        revision: 1,
        created_at: '2026-11-30T10:00:00.000Z',
        updated_at: '2026-11-30T10:00:00.000Z',
        updated_in: request.tab_id,
      };
      records.push(record);
      answers.set(request.operation_id, record);
      return record;
    },
    async updateAnnotation(id: string, request: UpdateAnnotationRequest) {
      seen.push({ op: 'update', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const record = records.find((entry) => entry.id === id);
      if (record === undefined) throw new ApiFailure('deleted', 409, 'record_deleted', null, { id, revision: 3, deleted_at: 't' });
      if (record.revision !== request.expected_revision) throw new ApiFailure('conflict', 409, 'revision_conflict', { ...record });
      if (request.color !== undefined) record.color = request.color;
      if (request.note !== undefined) record.note = request.note;
      record.revision += 1;
      record.updated_in = request.tab_id;
      return { ...record };
    },
    async deleteAnnotation(id: string, request: DeleteRecordRequest): Promise<RecordTombstone> {
      seen.push({ op: 'delete', operation_id: request.operation_id });
      if (failing !== null) throw failing;
      const at = records.findIndex((entry) => entry.id === id);
      if (at < 0) throw new ApiFailure('deleted', 409, 'record_deleted', null, { id, revision: 3, deleted_at: 't' });
      const [gone] = records.splice(at, 1);
      return { id, revision: gone.revision + 1, deleted_at: '2026-11-30T10:05:00.000Z' };
    },
  };
  return { api, records, seen, fail: (error: ApiFailure | null) => (failing = error) };
}

let counter = 0;
const nextId = (): string => `op-${String(++counter).padStart(8, '0')}`;

function controllerFor(server: ReturnType<typeof fakeServer>, storage: Storage = new MemoryStorage(), tab = 'tab-aaaaaaaa') {
  const announced = { count: 0 };
  const controller = createAnnotationController({ bookId: 'book-1', tabId: tab, api: server.api, storage, newOperationId: nextId, announce: () => (announced.count += 1) });
  return { controller, storage, announced };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

test('a highlight is saved, listed in the server order, recoloured, given a note and deleted, each change acknowledged before it shows Saved', async () => {
  const server = fakeServer();
  const { controller, announced } = controllerFor(server);
  await controller.load();
  assert.deepEqual(controller.getState().items, []);

  const pending = controller.create(range(900), 'green');
  assert.equal(controller.getState().items[0].status, 'saving', 'nothing is saved before the answer');
  const saved = await pending;
  assert.equal(saved?.color, 'green');
  assert.equal(saved?.note, '', 'a colour alone saves no note');
  await controller.create(range(100), 'yellow');
  await settle();
  assert.deepEqual(
    controller.getState().items.map((item) => [startOf(item.base!), colorOf(item), item.status]),
    [
      [100, 'yellow', 'saved'],
      [900, 'green', 'saved'],
    ],
    'in reading order, as the server lists them',
  );
  assert.equal(announced.count, 2, 'each acknowledged change is announced to the other tabs');

  const first = controller.getState().items[0].key;
  controller.setNote(first, 'Zinnia: ask <b>why</b>');
  await settle();
  assert.equal(noteOf(controller.getState().items[0]), 'Zinnia: ask <b>why</b>', 'a note is kept as the plain text it was typed as');
  controller.setColor(first, 'blue');
  await settle();
  assert.equal(server.records.find((record) => startOf(record) === 100)?.color, 'blue');
  controller.remove(first);
  await settle();
  assert.deepEqual(controller.getState().items.map((item) => startOf(item.base!)), [900]);
});

test('a change that gets no answer keeps its request, with its operation_id, and Retry replays it; nothing shows Saved before the acknowledgement', async () => {
  const server = fakeServer();
  const { controller, storage } = controllerFor(server);
  await controller.load();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  const attempt = controller.create(range(10), 'yellow', 'a note');
  assert.equal(await attempt, null, 'the create needs attention');
  const [item] = controller.getState().items;
  assert.equal(item.status, 'attention');
  assert.equal(item.fresh, false);
  assert.ok(storage.getItem(annotationsPendingKey('book-1'))?.includes('a note'), 'the request, note included, waits in sessionStorage');
  server.fail(null);
  controller.retry(item.key);
  await settle();
  await settle();
  assert.deepEqual(server.seen.map((call) => call.operation_id), [item.op!.operation_id, item.op!.operation_id], 'the retry has the same operation_id');
  assert.equal(server.records.length, 1, 'the replay made no second highlight');
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.equal(storage.getItem(annotationsPendingKey('book-1')), null, 'the stored request is cleared once acknowledged');
});

test('a page of this tab that left a change unacknowledged finds it again, and a note typed in another tab is a conflict, not a silent overwrite', async () => {
  const server = fakeServer();
  const storage = new MemoryStorage();
  const first = controllerFor(server, storage);
  await first.controller.load();
  await first.controller.create(range(10), 'yellow');
  const id = first.controller.getState().items[0].key;
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  first.controller.setNote(id, 'my note');
  await settle();
  first.controller.dispose();
  server.fail(null);
  // Another tab changed it meanwhile.
  const record = server.records[0];
  record.note = 'their note';
  record.revision += 1;
  record.updated_in = 'tab-bbbbbbbb';

  const second = controllerFor(server, storage);
  await second.controller.load();
  const [item] = second.controller.getState().items;
  assert.equal(item.status, 'conflict');
  assert.equal(item.current?.note, 'their note');
  assert.equal(noteOf(item), 'my note', 'this tab keeps its unsaved text');
  assert.equal(readPendingAnnotationOps(storage, 'book-1').length, 1);
});

test('conflict: Keep this tab’s version sends the note again on the current revision with a new operation_id', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(10), 'yellow');
  await settle();
  const key = controller.getState().items[0].key;
  const stale = server.records[0].revision;
  server.records[0].note = 'their note';
  server.records[0].revision += 1;
  server.records[0].updated_in = 'tab-bbbbbbbb';
  controller.setNote(key, 'my note');
  await settle();
  const conflicted = controller.getState().items[0];
  assert.equal(conflicted.status, 'conflict');
  assert.equal(conflicted.op?.type === 'update' ? conflicted.op.expected_revision : null, stale);
  const before = conflicted.op!.operation_id;
  controller.keepMine(key);
  await settle();
  assert.equal(server.records[0].note, 'my note');
  assert.notEqual(server.seen.at(-1)?.operation_id, before);
  assert.equal(controller.getState().items[0].status, 'saved');
});

test('conflict: Keep the other version drops this tab’s change; Keep both saves this tab’s note as a new highlight on the same passage', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(10), 'yellow');
  await settle();
  const key = controller.getState().items[0].key;
  const theirs = (): void => {
    server.records[0].note = 'their note';
    server.records[0].revision += 1;
    server.records[0].updated_in = 'tab-bbbbbbbb';
  };
  theirs();
  controller.setNote(key, 'mine one');
  await settle();
  controller.keepTheirs(key);
  assert.equal(noteOf(controller.getState().items[0]), 'their note');
  assert.equal(controller.getState().items[0].status, 'saved');

  controller.setNote(key, 'mine two');
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved', 'on the current revision it is not a conflict');
  server.records[0].note = 'their second note';
  server.records[0].revision += 1;
  server.records[0].updated_in = 'tab-bbbbbbbb';
  controller.setNote(key, 'mine three');
  await settle();
  assert.equal(controller.getState().items[0].status, 'conflict');
  controller.keepBoth(key);
  await settle();
  await settle();
  assert.deepEqual(
    server.records.map((record) => [record.note, startOf(record)]),
    [
      ['their second note', 10],
      ['mine three', 10],
    ],
    'both notes are kept, on the same passage',
  );
});

test('deleted in another tab: the change is never saved to it; Save as new keeps the note as a new highlight, Dismiss drops it', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(10), 'blue');
  await settle();
  const key = controller.getState().items[0].key;
  server.records.length = 0; // the other tab deleted it
  controller.setNote(key, 'kept text');
  await settle();
  assert.equal(controller.getState().items[0].status, 'deleted');
  assert.equal(server.records.length, 0, 'an edit never revives a deleted highlight');
  controller.saveAsNew(key);
  await settle();
  await settle();
  assert.deepEqual(server.records.map((record) => [record.note, record.color, startOf(record)]), [['kept text', 'blue', 10]]);
  assert.equal(controller.getState().items.length, 1);

  const next = controller.getState().items[0].key;
  server.records.length = 0;
  controller.setColor(next, 'green');
  await settle();
  controller.dismiss(next);
  await settle();
  assert.equal(server.records.length, 0);
  assert.deepEqual(controller.getState().items, []);
});

test('another tab’s change reaches this one on reload, and a change waiting here survives it', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  server.records.push({ id: 'other-1', kind: 'highlight', range: range(50), color: 'green', note: '', revision: 1, created_at: 't', updated_at: 't', updated_in: 'tab-bbbbbbbb' });
  await controller.load();
  assert.deepEqual(controller.getState().items.map((item) => item.key), ['other-1']);
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  assert.equal(await controller.create(range(70), 'yellow'), null);
  server.fail(null);
  await controller.load();
  assert.equal(controller.getState().items.length, 2, 'the unsaved create is kept beside the listed highlight');
});

test('an open note editor saves on the revision it was opened on, so another tab’s change in between is a conflict, not an overwrite', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(10), 'yellow');
  await settle();
  const key = controller.getState().items[0].key;
  controller.beginEdit(key);
  const record = server.records[0];
  record.note = 'the other tab’s note'; // another tab saved a change while the editor was open
  record.revision += 1;
  record.updated_in = 'tab-bbbbbbbb';
  await controller.load();
  assert.equal(controller.getState().items[0].base?.revision, record.revision, 'the reload shows the other tab’s record');
  controller.setNote(key, 'my note');
  await settle();
  const item = controller.getState().items[0];
  assert.equal(item.status, 'conflict', 'the save named the revision the editor was opened on');
  assert.equal(item.current?.note, 'the other tab’s note');
  assert.equal(server.records[0].note, 'the other tab’s note', 'nothing was overwritten');
});

test('an open note editor keeps its record listed when another tab deletes it, and its save is told so; Cancel closes it', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(10), 'yellow');
  await settle();
  const key = controller.getState().items[0].key;
  controller.beginEdit(key);
  server.records.length = 0; // the other tab deleted it
  await controller.load();
  assert.deepEqual(controller.getState().items.map((item) => item.key), [key], 'the editor’s record stays while the editor is open');
  controller.setNote(key, 'kept text');
  await settle();
  assert.equal(controller.getState().items[0].status, 'deleted');
  assert.equal(server.records.length, 0);

  controller.dismiss(key);
  await controller.create(range(30), 'green');
  await settle();
  const other = controller.getState().items[0].key;
  controller.beginEdit(other);
  controller.endEdit(other);
  server.records.length = 0;
  await controller.load();
  assert.deepEqual(controller.getState().items, [], 'a closed editor no longer holds a deleted record');
});

test('Delete acts at once and offers Undo for 8 seconds, which saves a new highlight with the same range, colour and note, never the deleted record (I17, LOC-07)', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  const original = await controller.create(range(40), 'blue', 'A note to keep');
  assert.ok(original);
  const key = controller.getState().items[0].key;
  controller.remove(key);
  await settle();
  assert.equal(server.records.length, 0, 'the delete is not held back for a confirmation');
  assert.deepEqual(controller.getState().items, []);
  const notice = controller.getState().notice;
  assert.equal(notice?.kind, 'deleted', 'the note on the delete offers Undo');
  assert.equal(ANNOTATION_NOTICE_MS.deleted, 8000, 'for 8 seconds, as for a bookmark');

  controller.undo(notice!.id);
  assert.equal(controller.getState().notice, null);
  assert.equal(controller.getState().items[0].status, 'saving', 'nothing is saved before the answer');
  assert.equal(controller.getState().items[0].fresh, false);
  await settle();
  const made = server.records;
  assert.equal(made.length, 1);
  assert.notEqual(made[0].id, original.id, 'a new record, not the deleted one revived');
  assert.deepEqual([made[0].range, made[0].color, made[0].note], [original.range, 'blue', 'A note to keep']);
  const ops = server.seen.map((call) => call.operation_id);
  assert.equal(new Set(ops).size, 3, 'create, delete and Undo each have their own operation_id');
  assert.equal(server.seen.at(-1)?.op, 'create');
  const item = controller.getState().items[0];
  assert.equal(item.status, 'saved');
  assert.equal(item.fresh, true, 'Saved to this PC after the answer');
  assert.equal(controller.getState().notice?.kind, 'restored');
  controller.undo(notice!.id);
  await settle();
  assert.equal(server.records.length, 1, 'an Undo already used does nothing');
});

test('an Undo that fails is Needs attention with Retry, as any create is, and the notice says so wherever the reader is', async () => {
  const server = fakeServer();
  const { controller, storage } = controllerFor(server);
  await controller.load();
  await controller.create(range(70), 'green', 'kept');
  controller.remove(controller.getState().items[0].key);
  await settle();
  const notice = controller.getState().notice!;
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.undo(notice.id);
  await settle();
  const [item] = controller.getState().items;
  assert.equal(item.status, 'attention');
  const failed = controller.getState().notice;
  assert.deepEqual(failed && failed.kind === 'failed' ? failed.key : null, item.key, 'the notice names the item that needs attention');
  assert.ok(storage.getItem(annotationsPendingKey('book-1'))?.includes('kept'), 'the request waits in sessionStorage');
  server.fail(null);
  controller.retry(item.key);
  await settle();
  await settle();
  assert.equal(server.records.length, 1);
  assert.equal(server.records[0].note, 'kept');
  const operations = server.seen.filter((call) => call.op === 'create').map((call) => call.operation_id);
  assert.equal(operations.at(-1), operations.at(-2), 'the retry has the same operation_id');
  assert.equal(controller.getState().notice?.kind, 'restored');
});

test('a create that is acknowledged raises no notice; one that fails raises the failed notice, as a bookmark does (R-0009/F1)', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  await controller.create(range(5), 'yellow');
  assert.equal(controller.getState().notice, null);
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  await controller.create(range(9), 'yellow');
  const failed = controller.getState().notice;
  const waiting = controller.getState().items.find((item) => item.status === 'attention');
  assert.equal(failed?.kind, 'failed', 'before T-0023 this was null: a highlight that did not save said nothing unless Notes was open');
  assert.equal(failed && failed.kind === 'failed' ? failed.key : null, waiting?.key);
});

// ---- A note waiting to be saved survives a deletion in another tab (DES-0003 Behaviour 9, Failure, I16, I17; T-0018 fix round 2) ----

const SEEDED: Annotation = { id: 'seed-1', kind: 'highlight', range: range(10), color: 'blue', note: 'old note', revision: 1, created_at: 't', updated_at: 't', updated_in: 'tab-bbbbbbbb' };

/** A server that lists one highlight (the controller gets copies, so another tab's change never touches what it holds). */
async function withSeeded() {
  const server = fakeServer();
  server.records.push({ ...SEEDED });
  const made = controllerFor(server);
  await made.controller.load();
  return { server, ...made };
}

test('R-0009/F1: a note whose save fails raises the failed notice, and the unsaved text stays in the item until it is saved or discarded', async () => {
  const { server, controller } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'a long note');
  await settle();
  const notice = controller.getState().notice;
  assert.equal(notice?.kind, 'failed');
  assert.equal(controller.getState().items[0].status, 'attention');
  assert.equal(noteOf(controller.getState().items[0]), 'a long note');
  assert.deepEqual(needsAttention(controller.getState()).map((item) => item.key), [SEEDED.id]);
  // The notice times out; the item still needs attention, so the app goes on saying so.
  if (notice) controller.dismissNotice(notice.id);
  assert.equal(controller.getState().notice, null);
  assert.deepEqual(needsAttention(controller.getState()).map((item) => item.key), [SEEDED.id]);
  server.fail(null);
  controller.retry(SEEDED.id);
  await settle();
  assert.deepEqual(needsAttention(controller.getState()), []);
  assert.equal(server.records[0].note, 'a long note');
});

test('R-0009/F1: a failed change is no longer listed as needing attention once it is discarded; a conflict has its own dialog and is not listed', async () => {
  const { server, controller } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setColor(SEEDED.id, 'green');
  await settle();
  assert.equal(needsAttention(controller.getState()).length, 1);
  controller.discard(SEEDED.id);
  assert.deepEqual(needsAttention(controller.getState()), []);
  server.fail(null);
  server.records[0].revision = 5; // another tab changed it
  controller.setColor(SEEDED.id, 'yellow');
  await settle();
  assert.equal(controller.getState().items[0].status, 'conflict');
  assert.deepEqual(needsAttention(controller.getState()), []);
});

test('R-0009/F3: a note is cleaned of the control characters the server refuses before it is sent, and keeps tabs and line breaks', async () => {
  const { server, controller } = await withSeeded();
  controller.setNote(SEEDED.id, 'one\u000btwo\u000cend\u001b[0m\tTab\r\nLine\rCR\u0000');
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved', 'the note is saved, not refused');
  assert.doesNotMatch(server.records[0].note, /[\u0000-\u0008\u000b-\u001f]/);
  assert.equal(server.records[0].note, 'one two end [0m\tTab\nLine\nCR ');
});

/** The same book opened again in a new page of this tab: a new controller on the same storage. */
async function reloaded(server: ReturnType<typeof fakeServer>, storage: Storage) {
  const made = controllerFor(server, storage);
  await made.controller.load();
  return made.controller;
}

function assertKeptAndAsked(controller: ReturnType<typeof createAnnotationController>, storage: Storage, text = 'my unsaved note'): void {
  const [only, ...rest] = controller.getState().items;
  assert.equal(rest.length, 0);
  assert.equal(only?.status, 'deleted', 'the reader is told it was deleted in another tab');
  assert.equal(only?.problem, 'This was deleted in another tab.');
  assert.equal(only?.deferred, false, 'the dialog is open');
  assert.equal(noteOf(only), text, 'the unsaved text is still there');
  assert.equal(only?.fresh, false, 'nothing shows Saved to this PC');
  assert.ok(storage.getItem(annotationsPendingKey('book-1'))?.includes(text), 'and still waits in sessionStorage');
}

test('fix 2, case 1: a note save with no answer, another tab deletes the highlight, this page is reloaded: the note is kept and the deleted dialog opens', async () => {
  const { server, controller, storage } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  assert.equal(controller.getState().items[0].status, 'attention');
  controller.dispose();
  server.fail(null);
  server.records.length = 0; // another tab deleted it
  const second = await reloaded(server, storage);
  assertKeptAndAsked(second, storage);
  assert.equal(server.records.length, 0, 'the deleted highlight is not revived (I17)');
});

test('fix 2, case 2: the same without a page reload, the same controller only loads the list again (another tab announcement)', async () => {
  const { server, controller, storage } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  server.fail(null);
  server.records.length = 0;
  await controller.load();
  assertKeptAndAsked(controller, storage);
});

test('fix 2, case 3: a note save gets 409 record_deleted, its dialog waits, and the page is reloaded: the dialog is shown again with the note', async () => {
  const { server, controller, storage } = await withSeeded();
  server.records.length = 0;
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  assert.equal(controller.getState().items[0].status, 'deleted');
  controller.dispose();
  const second = await reloaded(server, storage);
  assertKeptAndAsked(second, storage);
});

test('fix 2, case 4: a note save gets revision_conflict, the dialog waits, another tab then deletes the highlight, and the page is reloaded', async () => {
  const { server, controller, storage } = await withSeeded();
  server.records[0].note = 'their note'; // another tab saved first
  server.records[0].revision += 1;
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  assert.equal(controller.getState().items[0].status, 'conflict');
  server.records.length = 0; // and then deleted it
  controller.dispose();
  const second = await reloaded(server, storage);
  assertKeptAndAsked(second, storage);
});

test('fix 2, case 5: a note update still in flight when a load no longer lists the highlight, and then fails with no answer, is kept', async () => {
  const server = fakeServer();
  server.records.push({ ...SEEDED });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const api: AnnotationApi = {
    ...server.api,
    async updateAnnotation() {
      await gate;
      throw new ApiFailure('runtime_stopped', 0, null);
    },
  };
  const storage = new MemoryStorage();
  const controller = createAnnotationController({ bookId: 'book-1', tabId: 'tab-aaaaaaaa', api, storage, newOperationId: nextId });
  await controller.load();
  controller.setNote(SEEDED.id, 'my unsaved note');
  assert.equal(controller.getState().items[0].status, 'saving');
  server.records.length = 0;
  await controller.load();
  assert.equal(controller.getState().items.length, 1, 'the change in flight is not dropped by the reload');
  release();
  await settle();
  assert.ok(storage.getItem(annotationsPendingKey('book-1'))?.includes('my unsaved note'), 'it waits in sessionStorage after the failure');
  await controller.load();
  assertKeptAndAsked(controller, storage);
});

test('fix 2: after a reload, Save as new makes a new highlight with the same range, colour and the note, under a new operation_id, and nothing stays stored', async () => {
  const { server, controller, storage } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  const earlier = controller.getState().items[0].op!.operation_id;
  controller.dispose();
  server.fail(null);
  server.records.length = 0;
  const second = await reloaded(server, storage);
  second.saveAsNew(SEEDED.id);
  assert.equal(second.getState().items[0].status, 'saving', 'nothing is saved before the answer');
  assert.equal(second.getState().items[0].fresh, false);
  await settle();
  await settle();
  assert.equal(server.records.length, 1);
  assert.deepEqual([server.records[0].note, server.records[0].color, server.records[0].range], ['my unsaved note', 'blue', SEEDED.range]);
  assert.notEqual(server.records[0].id, SEEDED.id, 'a new record, never the deleted one');
  assert.notEqual(server.seen.at(-1)?.operation_id, earlier);
  assert.equal(server.seen.at(-1)?.op, 'create');
  assert.equal(second.getState().items.length, 1);
  assert.equal(second.getState().items[0].status, 'saved');
  assert.equal(storage.getItem(annotationsPendingKey('book-1')), null, 'nothing stays stored');
  const third = await reloaded(server, storage);
  assert.equal(third.getState().items.length, 1, 'a later reload shows the new highlight alone');
});

test('fix 2: after a reload, Dismiss drops the text and nothing stays stored; it sends nothing', async () => {
  const { server, controller, storage } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'my unsaved note');
  await settle();
  controller.dispose();
  server.fail(null);
  server.records.length = 0;
  const calls = server.seen.length;
  const second = await reloaded(server, storage);
  second.dismiss(SEEDED.id);
  await settle();
  assert.deepEqual(second.getState().items, []);
  assert.equal(storage.getItem(annotationsPendingKey('book-1')), null);
  assert.equal(server.seen.length, calls, 'no request was made');
  assert.equal(server.records.length, 0);
  assert.deepEqual((await reloaded(server, storage)).getState().items, [], 'a later reload finds nothing');
});

test('fix 2: a waiting delete of a highlight that is already gone needs no text kept and leaves nothing stored', async () => {
  const { server, controller, storage } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.remove(SEEDED.id);
  await settle();
  controller.dispose();
  server.fail(null);
  server.records.length = 0;
  const second = await reloaded(server, storage);
  assert.deepEqual(second.getState().items, []);
  assert.equal(storage.getItem(annotationsPendingKey('book-1')), null);
});

test('fix 2: what is read back from sessionStorage is checked strictly; a change written by the earlier version (no range kept with it) is kept, with Dismiss only', async () => {
  const good = range(10);
  const key = annotationsPendingKey('book-1');
  const update = { type: 'update', operation_id: 'op-aaaaaaaa', id: 'seed-1', expected_revision: 1, note: 'kept', origin: { range: good, color: 'blue' } };
  const write = (entries: unknown[]): MemoryStorage => {
    const storage = new MemoryStorage();
    storage.setItem(key, JSON.stringify(entries));
    return storage;
  };
  const read = (entries: unknown[]) => readPendingAnnotationOps(write(entries), 'book-1') as unknown as Record<string, unknown>[];

  const [ok] = read([{ ...update, origin: { range: { ...good, html: '<b>x</b>' }, color: 'blue', extra: 1 } }]);
  assert.deepEqual(ok?.origin, { range: good, color: 'blue' }, 'only the known fields are read back');
  const bad = [
    { ...update, origin: { range: { ...good, range: { start: 4, end: 4 } }, color: 'blue' } },
    { ...update, origin: { range: { ...good, quote: { exact: '', prefix: '', suffix: '' } }, color: 'blue' } },
    { ...update, origin: { range: { ...good, format: 'pdf' }, color: 'blue' } },
    { ...update, origin: { range: good, color: 'red' } },
    { ...update, origin: 'x' },
  ];
  for (const entry of bad) {
    const [read1] = read([entry]);
    assert.equal(read1?.note, 'kept', 'a malformed range kept with a change does not cost the note');
    assert.equal(read1?.origin, undefined, 'and is not trusted');
  }
  assert.equal(read([{ ...update, note: 5 }]).length, 0, 'a note that is not text drops the entry');
  assert.equal(read([{ ...update, color: 'red' }]).length, 0, 'a colour that is not one drops the entry');
  assert.equal(read([{ ...update, expected_revision: 1.5 }]).length, 0);
  assert.equal(read([{ type: 'create', operation_id: 'op-bbbbbbbb', range: { format: 'txt' }, color: 'blue', note: '' }]).length, 0, 'a create with a malformed range is dropped');
  assert.equal(read([{ type: 'create', operation_id: 'op-bbbbbbbb', range: good, color: 'blue', note: 'n' }]).length, 1);

  // The earlier version stored an update without the range. If its record is still listed it behaves as before.
  const server = fakeServer();
  const legacy = { ...update, origin: undefined };
  server.records.push({ ...SEEDED });
  const still = await reloaded(server, write([legacy]));
  assert.equal(still.getState().items[0].status, 'attention');
  assert.equal(noteOf(still.getState().items[0]), 'kept');
  // If the record is gone, the text is not lost and nothing crashes: the deleted dialog shows it, without Save as new.
  server.records.length = 0;
  const storage = write([legacy]);
  const gone = await reloaded(server, storage);
  const [item] = gone.getState().items;
  assert.equal(item?.status, 'deleted');
  assert.equal(noteOf(item), 'kept');
  gone.saveAsNew('seed-1');
  await settle();
  assert.equal(server.seen.length, 0, 'there is no range to save it on: nothing is sent');
  assert.equal(gone.getState().items.length, 1);
  assert.ok(storage.getItem(key)?.includes('kept'));
  gone.dismiss('seed-1');
  assert.equal(storage.getItem(key), null);
});

// ---- T-0023 fix round 1: a failed notice ends when the change it names is saved or discarded ----

const failedKey = (controller: ReturnType<typeof controllerFor>['controller']): string | null => {
  const notice = controller.getState().notice;
  return notice?.kind === 'failed' ? notice.key : null;
};

test('T-0023 fix 1: a failed update whose Retry succeeds leaves no failed notice (a note, then a colour)', async () => {
  const { server, controller } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'a long note');
  await settle();
  assert.equal(failedKey(controller), SEEDED.id);
  server.fail(null);
  controller.retry(SEEDED.id);
  await settle();
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.equal(controller.getState().notice, null, 'the item is saved: nothing may say "needs attention" for it');

  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setColor(SEEDED.id, 'green');
  await settle();
  assert.equal(failedKey(controller), SEEDED.id);
  server.fail(null);
  controller.retry(SEEDED.id);
  await settle();
  assert.equal(controller.getState().notice, null);
});

test('T-0023 fix 1: a failed update that is discarded leaves no failed notice, and one that becomes a conflict or a deletion keeps it, with its own text', async () => {
  const { server, controller } = await withSeeded();
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setColor(SEEDED.id, 'green');
  await settle();
  assert.equal(failedKey(controller), SEEDED.id);
  controller.discard(SEEDED.id);
  assert.equal(controller.getState().items[0].status, 'saved');
  assert.equal(controller.getState().notice, null, 'discarded: the update is gone, its key stays, the notice must not');

  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'mine');
  await settle();
  server.fail(null);
  server.records[0].revision = 5; // another tab changed it
  controller.retry(SEEDED.id);
  await settle();
  const [conflict] = controller.getState().items;
  assert.equal(conflict.status, 'conflict');
  assert.equal(failedKey(controller), SEEDED.id, 'the waiting conflict keeps its notice; the text then says what is so (the item problem)');
  assert.equal(conflict.problem, 'This highlight was changed in another tab.');
  controller.keepTheirs(SEEDED.id);
  assert.equal(controller.getState().notice, null, 'the other version kept: the change is gone');

  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setNote(SEEDED.id, 'again');
  await settle();
  server.fail(null);
  server.records.length = 0;
  controller.retry(SEEDED.id);
  await settle();
  assert.equal(controller.getState().items[0].status, 'deleted');
  assert.equal(failedKey(controller), SEEDED.id);
  controller.dismiss(SEEDED.id);
  assert.equal(controller.getState().notice, null, 'dismissed: no item, no notice');
});

test('T-0023 fix 3: a cleaned note is always well formed, NFC and at most 10,000 UTF-16 units; whole pairs are kept or dropped, a lone surrogate is U+FFFD', () => {
  const pair = '\u{1F600}';
  const inputs = [
    'a'.repeat(ANNOTATION_NOTE_MAX - 1) + pair, // the cut falls inside the pair
    'a'.repeat(ANNOTATION_NOTE_MAX - 2) + pair, // the pair ends exactly at the limit
    pair.repeat(6000),
    'x\ud83dy', // a lone high surrogate
    'x\ude00y', // a lone low surrogate
    'abc\ud83d',
    'e\u0301' + 'a'.repeat(ANNOTATION_NOTE_MAX + 5), // composes
    'a'.repeat(ANNOTATION_NOTE_MAX + 50) + '\ud83d',
    '',
  ];
  for (const raw of inputs) {
    const clean = cleanNote(raw);
    assert.ok(clean.isWellFormed(), `well formed: ${JSON.stringify(raw.slice(0, 12))}`);
    assert.ok(clean.length <= ANNOTATION_NOTE_MAX);
    assert.equal(clean, clean.normalize('NFC'));
    assert.equal(plainText(clean, ANNOTATION_NOTE_MAX), clean, 'the server takes it as it is');
  }
  assert.equal(cleanNote('a'.repeat(ANNOTATION_NOTE_MAX - 1) + pair), 'a'.repeat(ANNOTATION_NOTE_MAX - 1), 'a pair cut in half is dropped whole');
  assert.equal(cleanNote('a'.repeat(ANNOTATION_NOTE_MAX - 2) + pair), 'a'.repeat(ANNOTATION_NOTE_MAX - 2) + pair, 'a pair that fits is kept');
  assert.equal(cleanNote('x\ud83dy'), 'x\ufffdy');
  assert.equal(cleanNote('x\ude00y'), 'x\ufffdy');
});

// ---- R-0010/4 and /3: a failure leaves the note on a delete alone; the bar names the highlight by the start of its quote ----

test('R-0010/4: a change that fails within 8 seconds of a delete does not take the notice and its Undo away', async () => {
  const server = fakeServer();
  const { controller } = controllerFor(server);
  await controller.load();
  const first = await controller.create(range(5), 'yellow');
  const second = await controller.create(range(9), 'yellow');
  assert.ok(first !== null && second !== null);
  controller.remove(first.id);
  await settle();
  const deleted = controller.getState().notice;
  assert.equal(deleted?.kind, 'deleted');
  server.fail(new ApiFailure('runtime_stopped', 0, null));
  controller.setColor(second.id, 'green');
  await settle();
  assert.equal(controller.getState().notice?.id, deleted?.id, 'the delete notice (with Undo) is still the notice');
  assert.equal(controller.getState().items.find((item) => item.key === second.id)?.status, 'attention', 'and the failure is still told, by the bar that lists every change that needs attention');
  controller.undo(deleted!.id);
  await settle();
});

test('R-0010/3: the start of a quote, cut at a whole character, with an ellipsis when it is cut', () => {
  assert.equal(quoteStart('short', 10), 'short');
  assert.equal(quoteStart('a long sentence of the book', 10), 'a long sen…');
  assert.equal(quoteStart('😀😀😀😀', 2), '😀😀…', 'a surrogate pair is never cut in half');
  assert.equal(quoteStart('  a b  ', 10), 'a b', 'white space at the ends is not shown');
});

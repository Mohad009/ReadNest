// Collections and their members (DES-0004: Behaviour 5; Data ownership; invariants I21 to I23; Interfaces, the collection and
// membership routes). The service decides; the routes only parse and answer.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, BookDetail, BookProgress, Collection, CollectionDeleted, CollectionMembership, RevisionConflict } from '../src/lib/contracts.ts';
import { createCollectionService, nameKeyOf } from '../src/lib/local/collections.ts';
import { createLibrary } from '../src/lib/local/library.ts';
import { openDatabase, type DatabaseSync } from '../src/lib/local/database.ts';
import * as collectionsRoute from '../app/api/collections/route.ts';
import * as collectionRoute from '../app/api/collections/[id]/route.ts';
import * as membershipRoute from '../app/api/collections/[id]/books/[book_id]/route.ts';
import { bookRow, count, importBytes, fixture, makeHarness, PROFILE, type Harness } from './helpers/library.ts';
import { idParams, json, ORIGIN } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-collections-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let sequence = 0;
const harness = (): Harness => makeHarness(scratch, `c${(sequence += 1)}`, { install: true });

async function readyBook(h: Harness, filename = 'the-quiet-tide.txt'): Promise<string> {
  const accepted = await importBytes(h, filename, fixture(filename));
  await h.runner.idle();
  assert.equal(bookRow(h.db, accepted.book_id)?.state, 'ready');
  return accepted.book_id;
}

let operations = 0;
const op = (): string => `col-op-${String((operations += 1)).padStart(6, '0')}`;
const create = (name: unknown, operationId = op()) => ({ operation_id: operationId, name });
const rename = (expectedRevision: number, name: unknown, operationId = op()) => ({ operation_id: operationId, expected_revision: expectedRevision, name });
const remove = (expectedRevision: number, operationId = op()) => ({ operation_id: operationId, expected_revision: expectedRevision });
const member = (operationId = op()) => ({ operation_id: operationId });

const refused = (status: number, code: string) => ({ kind: 'refused', status, code });

/** A collection as the service answers a create that must be saved. */
function made(h: Harness, name: string): Collection {
  const outcome = h.collections.create(create(name));
  assert.equal(outcome.kind, 'saved', JSON.stringify(outcome));
  return (outcome as { data: Collection }).data;
}

const detail = (h: Harness, book: string): BookDetail<BookProgress> => {
  const found = h.library.getBook(book);
  assert.ok(found);
  return found;
};

const AT = '2026-01-01T00:00:00.000Z';
/** A ready book that is only a row: enough for a collection to hold, with no file behind it. */
function insertBook(db: DatabaseSync, id: string, state = 'ready'): string {
  db.prepare(
    "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, text_length, added_at) VALUES (?, ?, 'txt', ?, 3, 'a.txt', ?, ?, 3, ?)",
  ).run(id, PROFILE, id.replace(/-/g, '').padEnd(64, '0'), `Book ${id.slice(0, 8)}`, state, AT);
  return id;
}
const bookId = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;

// ---------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------

test('collections: a name is trimmed, in NFC, 1 to 100 characters and plain text; its key ignores case', async () => {
  const h = harness();
  assert.equal(made(h, '  Padded name  ').name, 'Padded name');
  assert.equal(made(h, 'Café').name, 'Café', 'stored in NFC');
  assert.equal(made(h, 'N'.repeat(100)).name, 'N'.repeat(100));
  const emoji = '\u{1F4D6}';
  assert.equal(made(h, emoji.repeat(100)).name, emoji.repeat(100), '100 characters are characters, not UTF-16 units');
  assert.equal(made(h, '<i>Not markup</i>').name, '<i>Not markup</i>');
  assert.equal(made(h, 'كتب الأطفال').name, 'كتب الأطفال');

  for (const [what, name] of [
    ['an empty name', ''],
    ['a name of spaces', '   '],
    ['a name of 101 characters', 'N'.repeat(101)],
    ['101 emoji', emoji.repeat(101)],
    ['a line feed', 'Two\nlines'],
    ['a trailing line feed that trimming would remove', 'Name\n'],
    ['a carriage return', 'Two\rlines'],
    ['a tab', 'Tab\tbed'],
    ['a NUL', 'Nul\u0000name'],
    ['a C1 control', 'Next\u0085line'],
    ['a line separator', 'Line separator'],
    ['a lone surrogate', 'Half\ud800pair'],
    ['a number', 5],
    ['null', null],
    ['a list', ['a']],
  ] as const) {
    assert.deepEqual(h.collections.create(create(name)), refused(422, 'invalid_text'), what);
  }
  assert.equal(h.collections.list().length, 6, 'a refusal made no collection');
  assert.equal(count(h.db, 'operations'), 6, 'and remembered nothing');
  await h.close();
});

test('collections: names that differ only in case, in NFC form or in the sharp s are the same name (409 name_taken)', async () => {
  const h = harness();
  made(h, 'Holiday reads');
  for (const name of ['HOLIDAY READS', 'holiday reads', ' Holiday Reads ']) {
    assert.deepEqual(h.collections.create(create(name)), refused(409, 'name_taken'), name);
  }
  made(h, 'Café');
  assert.deepEqual(h.collections.create(create('CAFÉ')), refused(409, 'name_taken'), 'a decomposed spelling of the same name');
  made(h, 'Straße');
  assert.deepEqual(h.collections.create(create('STRASSE')), refused(409, 'name_taken'), 'ß and SS');
  assert.equal(nameKeyOf('Straße'), nameKeyOf('STRASSE'));
  assert.notEqual(nameKeyOf('Holiday'), nameKeyOf('Holidays'));
  assert.equal(h.collections.list().length, 3);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Create, list, rename, delete
// ---------------------------------------------------------------------------------------------------------------

test('collections: a new collection is empty at revision 1; the list is by name and counts only ready books', async () => {
  const h = harness();
  assert.deepEqual(h.collections.list(), []);
  const zebra = made(h, 'Zebra');
  const apple = made(h, 'apple');
  const mango = made(h, 'Mango');
  assert.equal(zebra.revision, 1);
  assert.equal(zebra.book_count, 0);
  assert.notEqual(zebra.id, apple.id);
  assert.deepEqual(h.collections.list().map((c) => c.name), ['apple', 'Mango', 'Zebra'], 'by name, ignoring case');

  const ready = insertBook(h.db, bookId(1));
  const busy = insertBook(h.db, bookId(2), 'processing');
  const going = insertBook(h.db, bookId(3));
  for (const book of [ready, going]) assert.equal(h.collections.setMember(apple.id, book, true, member()).kind, 'saved');
  // A book that is not ready cannot be added; a ready book that is then being deleted stops counting (I22), though its row stays.
  assert.deepEqual(h.collections.setMember(apple.id, busy, true, member()), refused(404, 'not_found'));
  assert.equal(h.collections.list().find((c) => c.id === apple.id)?.book_count, 2);
  h.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(going);
  assert.equal(h.collections.list().find((c) => c.id === apple.id)?.book_count, 1, 'a book being deleted is in no count');
  assert.equal(count(h.db, 'collection_books', `collection_id = '${apple.id}'`), 2, 'its membership waits for the cleanup that removes its row');
  assert.equal(h.collections.list().find((c) => c.id === mango.id)?.book_count, 0);
  await h.close();
});

test('collections: a rename takes the revision it names and gives the next; the same name again changes nothing; the case may change', async () => {
  const h = harness();
  const made1 = made(h, 'Original name');
  made(h, 'Other');
  const renamed = h.collections.rename(made1.id, rename(1, 'Second name'));
  assert.deepEqual(renamed, { kind: 'saved', data: { id: made1.id, name: 'Second name', revision: 2, book_count: 0 } });
  assert.deepEqual(h.collections.list().map((c) => c.name), ['Other', 'Second name']);

  // The old name is free again; the new one is taken.
  assert.equal(h.collections.create(create('Original name')).kind, 'saved');
  assert.deepEqual(h.collections.create(create('second NAME')), refused(409, 'name_taken'));

  const same = h.collections.rename(made1.id, rename(2, 'Second name'));
  assert.deepEqual(same, { kind: 'saved', data: { id: made1.id, name: 'Second name', revision: 2, book_count: 0 } }, 'the same name leaves the revision alone');
  const recased = h.collections.rename(made1.id, rename(2, 'SECOND NAME'));
  assert.deepEqual(recased, { kind: 'saved', data: { id: made1.id, name: 'SECOND NAME', revision: 3, book_count: 0 } }, 'only the capitals changed: still its own name');

  assert.deepEqual(h.collections.rename(made1.id, rename(3, 'OTHER')), refused(409, 'name_taken'), 'another collection\'s name, ignoring case');
  assert.deepEqual(h.collections.rename(made1.id, rename(3, '')), refused(422, 'invalid_text'));
  assert.deepEqual(h.collections.rename(made1.id, rename(3, 'Two\nlines')), refused(422, 'invalid_text'));
  assert.equal(h.collections.list().find((c) => c.id === made1.id)?.revision, 3, 'a refusal changed nothing');
  await h.close();
});

test('collections: a stale revision on a rename or a delete is a conflict carrying the current collection, and writes nothing', async () => {
  const h = harness();
  const first = made(h, 'Original name');
  const saved = h.collections.rename(first.id, rename(1, 'Second name'));
  assert.equal(saved.kind, 'saved');
  const current = { id: first.id, name: 'Second name', revision: 2, book_count: 0 };
  assert.deepEqual(h.collections.rename(first.id, rename(1, 'Third name')), { kind: 'conflict', current });
  assert.deepEqual(h.collections.remove(first.id, remove(1)), { kind: 'conflict', current });
  assert.deepEqual(h.collections.rename(first.id, rename(3, 'Ahead')), { kind: 'conflict', current }, 'a revision from the future is no better');
  assert.deepEqual(h.collections.list(), [current]);
  assert.equal(count(h.db, 'operations'), 2, 'a conflict is not remembered: the create and the first rename only');

  // Having read the current one, the tab's own retry goes through.
  assert.equal(h.collections.rename(first.id, rename(2, 'Third name')).kind, 'saved');
  await h.close();
});

test('collections: a delete removes the collection and its memberships and touches no book', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const other = await readyBook(h, 'the-long-walk.txt');
  const keep = made(h, 'Keep');
  const doomed = made(h, 'Doomed');
  for (const [collection, book] of [[doomed, txt], [doomed, other], [keep, txt]] as const) {
    assert.equal(h.collections.setMember(collection.id, book, true, member()).kind, 'saved');
  }
  const finished = h.bookEdits.update(txt, { operation_id: op(), expected_revision: 0, reading_status: 'finished', favorite: true });
  assert.equal(finished.kind, 'saved');
  const before = { txt: detail(h, txt), other: detail(h, other) };
  assert.deepEqual(before.txt.collection_ids.slice().sort(), [doomed.id, keep.id].sort());
  assert.deepEqual(before.other.collection_ids, [doomed.id]);

  assert.deepEqual(h.collections.remove(doomed.id, remove(doomed.revision)), { kind: 'saved', data: { id: doomed.id } });
  assert.deepEqual(h.collections.list().map((c) => [c.id, c.book_count]), [[keep.id, 1]]);
  assert.equal(count(h.db, 'collection_books'), 1, 'only the kept membership is left');
  assert.deepEqual(detail(h, txt), { ...before.txt, collection_ids: [keep.id] }, 'status, favourite, title and revision are as they were');
  assert.deepEqual(detail(h, other), { ...before.other, collection_ids: [] });
  assert.equal(count(h.db, 'books'), 2);
  assert.deepEqual(h.collections.remove(doomed.id, remove(doomed.revision)), refused(404, 'not_found'), 'a second delete, as a new request, finds nothing');
  assert.deepEqual(h.collections.rename(doomed.id, rename(1, 'Back')), refused(404, 'not_found'));
  await h.close();
});

test('collections: at most 200 per profile; the 201st is 422 limit_reached, a taken name is still name_taken, and a delete makes room', async () => {
  const h = harness();
  for (let n = 1; n <= 200; n += 1) made(h, `Shelf ${String(n).padStart(3, '0')}`);
  assert.deepEqual(h.collections.create(create('One too many')), refused(422, 'limit_reached'));
  assert.deepEqual(h.collections.create(create('SHELF 001')), refused(409, 'name_taken'));
  assert.equal(h.collections.list().length, 200);
  // A rename is not a new collection.
  const first = h.collections.list()[0] as Collection;
  assert.equal(h.collections.rename(first.id, rename(first.revision, 'Renamed at the limit')).kind, 'saved');
  assert.equal(h.collections.remove(first.id, remove(2)).kind, 'saved');
  assert.equal(h.collections.create(create('One too many')).kind, 'saved', 'a place is free again');
  assert.equal(h.collections.list().length, 200);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------------------------------------------

test('collections: a book is in several collections; adding a member again and removing a non-member succeed and change nothing', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const epub = await readyBook(h, 'the-long-walk.txt');
  const reread = made(h, 'To reread');
  const gifts = made(h, 'Gift ideas');
  const answer = (collection: Collection, book: string, isMember: boolean, operationId = op()) => h.collections.setMember(collection.id, book, isMember, member(operationId));
  const ok = (collection: Collection, book: string, isMember: boolean) => ({ kind: 'saved', data: { collection_id: collection.id, book_id: book, member: isMember } });

  assert.deepEqual(answer(reread, txt, true), ok(reread, txt, true));
  assert.deepEqual(answer(gifts, txt, true), ok(gifts, txt, true));
  assert.deepEqual(answer(reread, epub, true), ok(reread, epub, true));
  assert.deepEqual(detail(h, txt).collection_ids.slice().sort(), [reread.id, gifts.id].sort());
  assert.deepEqual(h.collections.list().map((c) => [c.name, c.book_count]), [['Gift ideas', 1], ['To reread', 2]]);

  const revisions = h.collections.list().map((c) => c.revision);
  assert.deepEqual(answer(reread, txt, true), ok(reread, txt, true), 'add again');
  assert.deepEqual(answer(gifts, epub, false), ok(gifts, epub, false), 'remove a non-member');
  assert.deepEqual(h.collections.list().map((c) => [c.name, c.book_count]), [['Gift ideas', 1], ['To reread', 2]]);
  assert.equal(count(h.db, 'collection_books'), 3);

  assert.deepEqual(answer(reread, txt, false), ok(reread, txt, false));
  assert.deepEqual(answer(reread, txt, false), ok(reread, txt, false), 'remove it again');
  assert.deepEqual(detail(h, txt).collection_ids, [gifts.id], 'still in the other');
  assert.deepEqual(h.collections.list().map((c) => c.revision), revisions, 'a membership change leaves a collection\'s revision alone');
  assert.equal(detail(h, txt).revision, 0, 'and a book\'s: the user-owned fields did not change');
  assert.equal(detail(h, epub).revision, 0);
  await h.close();
});

test('collections: GET /api/books and the book detail list the collections of each book, in a fixed order', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const plain = await readyBook(h, 'the-long-walk.txt');
  const collections = ['Beta', 'Alpha', 'Gamma'].map((name) => made(h, name));
  for (const collection of collections) assert.equal(h.collections.setMember(collection.id, txt, true, member()).kind, 'saved');
  const expected = collections.map((c) => c.id).sort();
  assert.deepEqual(detail(h, txt).collection_ids, expected);
  assert.deepEqual(detail(h, plain).collection_ids, []);
  const listed = h.library.listReady(30).books;
  assert.deepEqual(listed.find((book) => book.id === txt)?.collection_ids, expected);
  assert.deepEqual(listed.find((book) => book.id === plain)?.collection_ids, []);
  await h.close();
});

test('collections: a membership change needs a collection that is there and a ready book (404 otherwise)', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const shelf = made(h, 'Shelf');
  const missing = '00000000-0000-4000-8000-000000000000';
  assert.deepEqual(h.collections.setMember(missing, txt, true, member()), refused(404, 'not_found'), 'no such collection');
  assert.deepEqual(h.collections.setMember(shelf.id, missing, true, member()), refused(404, 'not_found'), 'no such book');
  for (const state of ['processing', 'failed', 'canceled', 'deleting']) {
    h.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, txt);
    assert.deepEqual(h.collections.setMember(shelf.id, txt, true, member()), refused(404, 'not_found'), state);
    assert.deepEqual(h.collections.setMember(shelf.id, txt, false, member()), refused(404, 'not_found'), `${state}, removing`);
  }
  assert.equal(count(h.db, 'collection_books'), 0);
  // A collection of another profile is no collection here, whoever the book is.
  h.db.prepare("UPDATE books SET state = 'ready' WHERE id = ?").run(txt);
  h.db.prepare("INSERT INTO profiles (id, created_at) VALUES ('22222222-2222-4222-8222-222222222222', ?)").run(AT);
  const stranger = createCollectionService({ db: h.db, profileId: '22222222-2222-4222-8222-222222222222' });
  assert.deepEqual(stranger.setMember(shelf.id, txt, true, member()), refused(404, 'not_found'));
  assert.deepEqual(stranger.rename(shelf.id, rename(1, 'Mine now')), refused(404, 'not_found'));
  assert.deepEqual(stranger.remove(shelf.id, remove(1)), refused(404, 'not_found'));
  assert.deepEqual(stranger.list(), []);
  assert.equal(count(h.db, 'collection_books'), 0);
  await h.close();
});

test('collections: a book that is deleted for good takes its memberships with it; the collection stays', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const shelf = made(h, 'Shelf');
  assert.equal(h.collections.setMember(shelf.id, txt, true, member()).kind, 'saved');
  h.db.prepare('DELETE FROM books WHERE id = ?').run(txt);
  assert.equal(count(h.db, 'collection_books'), 0);
  assert.deepEqual(h.collections.list(), [{ ...shelf, book_count: 0 }]);
  await h.close();
});

// ---------------------------------------------------------------------------------------------------------------
// Replay (operation_id)
// ---------------------------------------------------------------------------------------------------------------

test('collections: a create replayed gets its original collection, whatever has happened to it since; another request under the ID is operation_id_reused', async () => {
  const h = harness();
  const request = create('Replayed', 'col-replay-0001');
  const first = h.collections.create(request);
  assert.equal(first.kind, 'saved');
  if (first.kind !== 'saved') return;
  assert.deepEqual(h.collections.rename(first.data.id, rename(1, 'Renamed since')).kind, 'saved');
  assert.deepEqual(h.collections.create(request), { kind: 'replayed', data: first.data }, 'the answer of the time, applied once');
  assert.deepEqual(h.collections.create(create(' Replayed ', 'col-replay-0001')), { kind: 'replayed', data: first.data }, 'the same request written another way');
  assert.deepEqual(h.collections.create(create('Another', 'col-replay-0001')), refused(409, 'operation_id_reused'));
  assert.deepEqual(h.collections.rename(first.data.id, rename(2, 'x', 'col-replay-0001')), refused(409, 'operation_id_reused'), 'the ID of a create is not a rename\'s');
  assert.equal(h.collections.list().length, 1);
  assert.equal(h.collections.list()[0]?.name, 'Renamed since');

  // Deleted since: still replayed, and the name is free for a new request.
  assert.equal(h.collections.remove(first.data.id, remove(2)).kind, 'saved');
  assert.deepEqual(h.collections.create(request), { kind: 'replayed', data: first.data });
  assert.deepEqual(h.collections.list(), [], 'a replay made nothing');
  await h.close();
});

test('collections: a rename and a delete replayed get the original answer, even after the collection has moved on or is gone', async () => {
  const h = harness();
  const shelf = made(h, 'Shelf');
  const renameRequest = rename(1, 'Renamed', 'col-replay-rename');
  const renamed = h.collections.rename(shelf.id, renameRequest);
  assert.equal(renamed.kind, 'saved');
  if (renamed.kind !== 'saved') return;
  assert.equal(h.collections.rename(shelf.id, rename(2, 'Renamed again')).kind, 'saved');
  assert.deepEqual(h.collections.rename(shelf.id, renameRequest), { kind: 'replayed', data: renamed.data }, 'the revision is stale by now; the answer stands');
  assert.deepEqual(h.collections.rename(shelf.id, rename(1, 'Different', 'col-replay-rename')), refused(409, 'operation_id_reused'));
  assert.deepEqual(h.collections.remove(shelf.id, remove(1, 'col-replay-rename')), refused(409, 'operation_id_reused'), 'a delete under a rename\'s ID');

  const deleteRequest = remove(3, 'col-replay-delete');
  assert.deepEqual(h.collections.remove(shelf.id, deleteRequest), { kind: 'saved', data: { id: shelf.id } });
  assert.deepEqual(h.collections.remove(shelf.id, deleteRequest), { kind: 'replayed', data: { id: shelf.id } }, 'the collection is gone; the delete is still answered');
  assert.deepEqual(h.collections.remove(shelf.id, remove(3, 'col-replay-other')), refused(404, 'not_found'), 'a new delete finds nothing');
  await h.close();
});

test('collections: a membership change replayed gets its original answer and writes nothing; the same ID for another change is operation_id_reused', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const shelf = made(h, 'Shelf');
  const other = made(h, 'Other');
  const added = h.collections.setMember(shelf.id, txt, true, member('mem-replay-0001'));
  assert.deepEqual(added, { kind: 'saved', data: { collection_id: shelf.id, book_id: txt, member: true } });
  // Removed in between by another request: the replay does not put it back.
  assert.equal(h.collections.setMember(shelf.id, txt, false, member()).kind, 'saved');
  assert.deepEqual(h.collections.setMember(shelf.id, txt, true, member('mem-replay-0001')), { kind: 'replayed', data: { collection_id: shelf.id, book_id: txt, member: true } });
  assert.equal(count(h.db, 'collection_books'), 0, 'the replay changed nothing');
  assert.deepEqual(h.collections.setMember(shelf.id, txt, false, member('mem-replay-0001')), refused(409, 'operation_id_reused'), 'the same ID to remove');
  assert.deepEqual(h.collections.setMember(other.id, txt, true, member('mem-replay-0001')), refused(409, 'operation_id_reused'), 'the same ID for another collection');
  assert.deepEqual(h.collections.rename(shelf.id, rename(1, 'x', 'mem-replay-0001')), refused(409, 'operation_id_reused'));
  await h.close();
});

test('collections: every change is one BEGIN IMMEDIATE transaction, committed before the answer', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const statements: string[] = [];
  const traced = new Proxy(h.db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === 'exec') {
        return (sql: string) => {
          statements.push(sql);
          return target.exec(sql);
        };
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const service = createCollectionService({ db: traced, profileId: PROFILE });
  const created = service.create(create('Traced'));
  assert.equal(created.kind, 'saved');
  if (created.kind !== 'saved') return;
  const id = created.data.id;
  const saves: Array<() => unknown> = [
    () => service.rename(id, rename(1, 'Traced again')),
    () => service.setMember(id, txt, true, member()),
    () => service.setMember(id, txt, false, member()),
  ];
  const refusals: Array<() => unknown> = [
    () => service.create(create('TRACED AGAIN')),
    () => service.create(create('')),
    () => service.setMember(id, '00000000-0000-4000-8000-000000000000', true, member()),
  ];
  const conflicts: Array<() => unknown> = [() => service.rename(id, rename(1, 'x')), () => service.remove(id, remove(1))];
  const traceOf = (step: () => unknown): { kind: string } => {
    statements.length = 0;
    return step() as { kind: string };
  };
  for (const step of saves) {
    assert.equal(traceOf(step).kind, 'saved');
    assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT']);
  }
  for (const step of conflicts) {
    assert.equal(traceOf(step).kind, 'conflict');
    assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT'], 'a conflict wrote nothing, and the transaction that found it is over');
  }
  for (const step of refusals) {
    assert.equal(traceOf(step).kind, 'refused');
    assert.ok(statements.length === 0 || (statements[0] === 'BEGIN IMMEDIATE' && statements.at(-1) === 'COMMIT'), `a refusal is never left open: ${statements.join(', ')}`);
  }
  assert.equal(traceOf(() => service.remove(id, remove(2))).kind, 'saved');
  assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT']);
  assert.equal(h.db.isTransaction, false);
  await h.close();
});

test('collections: a malformed request is 400 invalid_request and writes nothing', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const shelf = made(h, 'Shelf');
  const before = count(h.db, 'operations');
  const bad = (call: () => unknown, what: string): void => assert.deepEqual(call(), refused(400, 'invalid_request'), what);
  for (const body of ['name', null, [], 5]) {
    bad(() => h.collections.create(body), `create with ${JSON.stringify(body)}`);
    bad(() => h.collections.rename(shelf.id, body), `rename with ${JSON.stringify(body)}`);
    bad(() => h.collections.remove(shelf.id, body), `remove with ${JSON.stringify(body)}`);
    bad(() => h.collections.setMember(shelf.id, txt, true, body), `add with ${JSON.stringify(body)}`);
  }
  bad(() => h.collections.create({ name: 'No operation' }), 'create with no operation_id');
  bad(() => h.collections.create({ operation_id: 'short', name: 'x' }), 'create with a short operation_id');
  bad(() => h.collections.create({ operation_id: op() }), 'create with no name');
  bad(() => h.collections.create({ operation_id: op(), name: 'x', revision: 1 }), 'create with another field');
  bad(() => h.collections.rename(shelf.id, { operation_id: op(), name: 'x' }), 'rename with no expected_revision');
  bad(() => h.collections.rename(shelf.id, { operation_id: op(), expected_revision: -1, name: 'x' }), 'rename with a negative revision');
  bad(() => h.collections.rename(shelf.id, { operation_id: op(), expected_revision: 1.5, name: 'x' }), 'rename with a fractional revision');
  bad(() => h.collections.rename(shelf.id, { operation_id: op(), expected_revision: 1 }), 'rename with no name');
  bad(() => h.collections.rename(shelf.id, { operation_id: op(), expected_revision: 1, name: 'x', extra: true }), 'rename with another field');
  bad(() => h.collections.remove(shelf.id, { operation_id: op() }), 'delete with no expected_revision');
  bad(() => h.collections.remove(shelf.id, { operation_id: op(), expected_revision: 1, name: 'x' }), 'delete with another field');
  bad(() => h.collections.setMember(shelf.id, txt, true, {}), 'add with no operation_id');
  bad(() => h.collections.setMember(shelf.id, txt, true, { operation_id: op(), expected_revision: 1 }), 'add naming a revision');
  assert.deepEqual(h.collections.list(), [shelf]);
  assert.equal(count(h.db, 'operations'), before);
  assert.equal(count(h.db, 'collection_books'), 0);
  await h.close();
});

test('collections: what was acknowledged is what a restart reads, and a replay after it is still answered', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const reread = made(h, 'To reread');
  const gifts = made(h, 'Gift ideas');
  assert.equal(h.collections.setMember(reread.id, txt, true, member()).kind, 'saved');
  const request = rename(1, 'Presents', 'col-restart-0001');
  const renamed = h.collections.rename(gifts.id, request);
  assert.equal(renamed.kind, 'saved');
  if (renamed.kind !== 'saved') return;
  const before = { list: h.collections.list(), book: detail(h, txt) };
  await h.close();

  const reopened = openDatabase(path.join(h.root, 'library.sqlite'));
  try {
    const service = createCollectionService({ db: reopened, profileId: PROFILE });
    const library = createLibrary(reopened, PROFILE, h.prepared);
    assert.deepEqual(service.list(), before.list);
    assert.deepEqual(library.getBook(txt), before.book);
    assert.deepEqual(service.rename(gifts.id, request), { kind: 'replayed', data: renamed.data });
    assert.equal(service.rename(gifts.id, rename(1, 'Stale after the restart')).kind, 'conflict');
    assert.equal(service.rename(gifts.id, rename(2, 'Next')).kind, 'saved');
  } finally {
    reopened.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------------------------------------------

const send = (body: unknown, contentType: string | null = 'application/json'): Promise<Response> =>
  collectionsRoute.POST(new Request(`${ORIGIN}/api/collections`, { method: 'POST', headers: contentType ? { 'Content-Type': contentType } : {}, body: typeof body === 'string' ? body : JSON.stringify(body) }));
const patch = (id: string, body: unknown): Promise<Response> =>
  collectionRoute.PATCH(new Request(`${ORIGIN}/api/collections/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), idParams(id));
const del = (id: string, body: unknown): Promise<Response> =>
  collectionRoute.DELETE(new Request(`${ORIGIN}/api/collections/${id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), idParams(id));
const membership = (method: 'PUT' | 'DELETE', id: string, book: string, body: unknown): Promise<Response> =>
  membershipRoute[method](
    new Request(`${ORIGIN}/api/collections/${id}/books/${book}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id, book_id: book }) },
  );

test('/api/collections: 201 with the collection, 200 for a list, a rename and a delete, 409 with the current one, 422, 404 and 400 in the JSON envelope', async () => {
  const h = harness();
  const txt = await readyBook(h);

  assert.deepEqual((await json<ApiSuccess<Collection[]>>(await collectionsRoute.GET())).data, []);
  const createdResponse = await send(create('Through the route', 'col-route-0001'));
  assert.equal(createdResponse.status, 201);
  const shelf = (await json<ApiSuccess<Collection>>(createdResponse)).data;
  assert.deepEqual(shelf, { id: shelf.id, name: 'Through the route', revision: 1, book_count: 0 });
  const replayed = await send(create('Through the route', 'col-route-0001'));
  assert.equal(replayed.status, 201, 'a replay is answered as the create was');
  assert.deepEqual((await json<ApiSuccess<Collection>>(replayed)).data, shelf);
  assert.equal(h.collections.list().length, 1);

  const clash = await send(create('THROUGH THE ROUTE'));
  assert.equal(clash.status, 409);
  assert.equal((await json<ApiError>(clash)).error.code, 'name_taken');
  const text = await send(create('Two\nlines'));
  assert.equal(text.status, 422);
  assert.equal((await json<ApiError>(text)).error.code, 'invalid_text');
  assert.equal((await send({ operation_id: op() })).status, 400);
  assert.equal((await send('{not json')).status, 400);
  assert.equal((await send(create('x'), 'text/plain')).status, 400);
  assert.equal((await send(create('x'.repeat(20_000)))).status, 413);

  const put = await membership('PUT', shelf.id, txt, member());
  assert.equal(put.status, 200);
  assert.deepEqual((await json<ApiSuccess<CollectionMembership>>(put)).data, { collection_id: shelf.id, book_id: txt, member: true });
  assert.deepEqual((await json<ApiSuccess<Collection[]>>(await collectionsRoute.GET())).data, [{ ...shelf, book_count: 1 }]);

  const renamedResponse = await patch(shelf.id, rename(1, 'Renamed through the route'));
  assert.equal(renamedResponse.status, 200);
  const renamed = (await json<ApiSuccess<Collection>>(renamedResponse)).data;
  assert.deepEqual(renamed, { id: shelf.id, name: 'Renamed through the route', revision: 2, book_count: 1 });

  const stale = await patch(shelf.id, rename(1, 'Stale'));
  assert.equal(stale.status, 409);
  const conflict = await json<RevisionConflict<Collection>>(stale);
  assert.equal(conflict.error.code, 'revision_conflict');
  assert.deepEqual(conflict.data.current, renamed);
  const staleDelete = await del(shelf.id, remove(1));
  assert.equal(staleDelete.status, 409);
  assert.deepEqual((await json<RevisionConflict<Collection>>(staleDelete)).data.current, renamed);

  assert.equal((await patch(shelf.id, rename(2, ''))).status, 422);
  assert.equal((await patch(shelf.id, { operation_id: op(), name: 'x' })).status, 400);
  assert.equal((await patch('not-a-uuid', rename(2, 'x'))).status, 400);
  assert.equal((await patch('00000000-0000-4000-8000-000000000000', rename(1, 'x'))).status, 404);

  const gone = await del(shelf.id, remove(2, 'col-route-delete'));
  assert.equal(gone.status, 200);
  assert.deepEqual((await json<ApiSuccess<CollectionDeleted>>(gone)).data, { id: shelf.id });
  assert.equal((await del(shelf.id, remove(2, 'col-route-delete'))).status, 200, 'a replay of the delete is answered the same');
  assert.equal((await del(shelf.id, remove(2))).status, 404, 'a new delete finds nothing');
  assert.deepEqual((await json<ApiSuccess<Collection[]>>(await collectionsRoute.GET())).data, []);
  assert.equal(detail(h, txt).id, txt, 'the book is still in the library');
  await h.close();
});

test('/api/collections/:id/books/:book_id: PUT and DELETE answer 200 with the membership, 404 for what is not there, 400 for a bad ID or body', async () => {
  const h = harness();
  const txt = await readyBook(h);
  const shelf = made(h, 'Shelf');
  const answer = async (response: Response): Promise<CollectionMembership> => (await json<ApiSuccess<CollectionMembership>>(response)).data;

  assert.deepEqual(await answer(await membership('PUT', shelf.id, txt, member('mem-route-0001'))), { collection_id: shelf.id, book_id: txt, member: true });
  assert.deepEqual(await answer(await membership('PUT', shelf.id, txt, member('mem-route-0001'))), { collection_id: shelf.id, book_id: txt, member: true }, 'a replay');
  assert.deepEqual(await answer(await membership('PUT', shelf.id, txt, member())), { collection_id: shelf.id, book_id: txt, member: true }, 'adding again');
  assert.deepEqual(detail(h, txt).collection_ids, [shelf.id]);
  assert.deepEqual(await answer(await membership('DELETE', shelf.id, txt, member())), { collection_id: shelf.id, book_id: txt, member: false });
  assert.deepEqual(await answer(await membership('DELETE', shelf.id, txt, member())), { collection_id: shelf.id, book_id: txt, member: false }, 'removing a non-member');
  assert.deepEqual(detail(h, txt).collection_ids, []);

  const missing = '00000000-0000-4000-8000-000000000000';
  const notFound = await membership('PUT', missing, txt, member());
  assert.equal(notFound.status, 404);
  assert.equal((await json<ApiError>(notFound)).error.code, 'not_found');
  assert.equal((await membership('PUT', shelf.id, missing, member())).status, 404);
  assert.equal((await membership('PUT', 'not-a-uuid', txt, member())).status, 400);
  assert.equal((await membership('PUT', shelf.id, 'not-a-uuid', member())).status, 400);
  assert.equal((await membership('PUT', shelf.id, txt, {})).status, 400);
  assert.equal((await membership('PUT', shelf.id, txt, { operation_id: op(), expected_revision: 1 })).status, 400);
  const reused = await membership('DELETE', shelf.id, txt, member('mem-route-0001'));
  assert.equal(reused.status, 409);
  assert.equal((await json<ApiError>(reused)).error.code, 'operation_id_reused');
  assert.equal(count(h.db, 'collection_books'), 0);
  await h.close();
});

test('/api/collections: the other methods are 405 in the JSON envelope with an Allow header', async () => {
  for (const [name, call, allow] of [
    ['PUT /api/collections', () => collectionsRoute.PUT(), 'GET, POST'],
    ['PATCH /api/collections', () => collectionsRoute.PATCH(), 'GET, POST'],
    ['DELETE /api/collections', () => collectionsRoute.DELETE(), 'GET, POST'],
    ['GET /api/collections/:id', () => collectionRoute.GET(), 'PATCH, DELETE'],
    ['POST /api/collections/:id', () => collectionRoute.POST(), 'PATCH, DELETE'],
    ['PUT /api/collections/:id', () => collectionRoute.PUT(), 'PATCH, DELETE'],
    ['GET membership', () => membershipRoute.GET(), 'PUT, DELETE'],
    ['POST membership', () => membershipRoute.POST(), 'PUT, DELETE'],
    ['PATCH membership', () => membershipRoute.PATCH(), 'PUT, DELETE'],
  ] as const) {
    const response = call();
    assert.equal(response.status, 405, name);
    assert.equal(response.headers.get('Allow'), allow, name);
    assert.equal((await json<ApiError>(response)).error.code, 'invalid_request', name);
  }
});

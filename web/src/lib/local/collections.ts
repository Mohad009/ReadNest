// Collections and their members (DES-0004: Behaviour 5; Data ownership `collections` and `collection_books`; invariants I22 and I23;
// Interfaces, the collection and membership routes). A collection is a name, unique ignoring case, with a revision of its own; a book
// can be in several. Deleting a collection removes its memberships (a cascade) and nothing else: no book, status or favourite changes.
//
// Every request is one BEGIN IMMEDIATE transaction that
//   1. finds an earlier answer under the `operation_id`: the same request gets it again whatever has happened since (a replay of a
//      create, a rename or a delete is answered even when the collection has been renamed or deleted in between), another request
//      under the same ID is `operation_id_reused`;
//   2. finds what the request names (404 `not_found` for a collection that is not there, or a book that is not ready), matches
//      `expected_revision` against the collection's revision (I23: a stale one is a 409 `revision_conflict` carrying the current
//      collection) and writes, together with the answer stored under the `operation_id`.
// The answer goes out only after COMMIT, with synchronous=FULL. A refusal writes nothing and is not remembered. IDs arrive already
// parsed. A membership change leaves the collection's revision alone: it is idempotent and a stale tab loses nothing by it.
import { COLLECTION_NAME_MAX, COLLECTIONS_MAX, type Collection, type CollectionDeleted, type CollectionMembership } from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { newId } from './ids.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf, operationIdOf } from './operations.ts';
import { plainLine, type Refused } from './records.ts';

/** The answer of a request that names no revision (a create, a membership change): it is saved, replayed or refused. */
export type CollectionAnswer<Data> = { kind: 'saved'; data: Data } | { kind: 'replayed'; data: Data } | Refused;

/** The answer of a request on a revision (a rename, a delete): a stale one is a conflict that carries the current collection. */
export type CollectionOutcome<Data> = CollectionAnswer<Data> | { kind: 'conflict'; current: Collection };

export type CollectionService = {
  /** The profile's collections by name, with the number of ready books in each. */
  list(): Collection[];
  /** Makes a collection of `body` (the parsed JSON of the request, untrusted): `{operation_id, name}`. */
  create(body: unknown): CollectionAnswer<Collection>;
  /** Renames the collection `collectionId` (a UUID already parsed): `{operation_id, expected_revision, name}`. */
  rename(collectionId: string, body: unknown): CollectionOutcome<Collection>;
  /** Deletes the collection `collectionId` and its memberships: `{operation_id, expected_revision}`. */
  remove(collectionId: string, body: unknown): CollectionOutcome<CollectionDeleted>;
  /** Puts a ready book in the collection, or takes it out: `{operation_id}`. Adding a member again and removing a non-member succeed and change nothing. */
  setMember(collectionId: string, bookId: string, member: boolean, body: unknown): CollectionAnswer<CollectionMembership>;
};

/**
 * What makes two names the same (DES-0004, Data ownership: the name case-folded, in NFC). Folding goes through upper case so that
 * `ß` and `SS`, or a final sigma and a medial one, are the same name; no locale is consulted.
 */
export const nameKeyOf = (name: string): string => name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

const refuse = (status: Refused['status'], code: Refused['code']): Refused => ({ kind: 'refused', status, code });

export function createCollectionService({ db, profileId, now = Date.now }: { db: DatabaseSync; profileId: string; now?: () => number }): CollectionService {
  // Only ready books count (I22): a book being deleted is in no count, though its memberships stay until its rows go.
  const SELECT_COLLECTION = `SELECT c.id, c.name, c.revision,
      (SELECT count(*) FROM collection_books cb JOIN books b ON b.id = cb.book_id WHERE cb.collection_id = c.id AND b.state = 'ready') AS book_count
    FROM collections c WHERE c.profile_id = ?`;
  const all = db.prepare(`${SELECT_COLLECTION} ORDER BY c.name_key, c.id`);
  const one = db.prepare(`${SELECT_COLLECTION} AND c.id = ?`);
  const keyOwner = db.prepare('SELECT id FROM collections WHERE profile_id = ? AND name_key = ?');
  const total = db.prepare('SELECT count(*) AS n FROM collections WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO collections (id, profile_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
  const rename = db.prepare(
    'UPDATE collections SET name = ?, name_key = ?, revision = revision + 1, updated_at = ? WHERE profile_id = ? AND id = ? AND revision = ?',
  );
  const drop = db.prepare('DELETE FROM collections WHERE profile_id = ? AND id = ? AND revision = ?');
  const readyBook = db.prepare("SELECT 1 AS found FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const addMember = db.prepare('INSERT OR IGNORE INTO collection_books (collection_id, book_id, added_at) VALUES (?, ?, ?)');
  const removeMember = db.prepare('DELETE FROM collection_books WHERE collection_id = ? AND book_id = ?');
  const operations = createOperations(db);

  type CollectionRow = { id: string; name: string; revision: number; book_count: number };
  // Rows come out of SQLite as objects without a prototype; the answer is a plain object, like the library's.
  const recordFrom = (row: CollectionRow): Collection => ({ id: row.id, name: row.name, revision: row.revision, book_count: row.book_count });
  const recordOf = (collectionId: string): Collection | undefined => {
    const row = one.get(profileId, collectionId) as CollectionRow | undefined;
    return row && recordFrom(row);
  };
  /** The record of a collection this transaction has just written or found. */
  const currentRecord = (collectionId: string): Collection => {
    const record = recordOf(collectionId);
    if (!record) throw new Error('a collection vanished during its own transaction');
    return record;
  };
  // Unreachable inside BEGIN IMMEDIATE, but a write that matched nothing must never be acknowledged.
  const wrote = (changes: number | bigint): void => {
    if (Number(changes) !== 1) throw new Error('a collection changed during its own transaction');
  };
  /** The stored answer of an earlier request under `operationId` when it was this very request, else the refusal. */
  const replayOf = <Data>(operationId: string, scope: string, hash: string): CollectionAnswer<Data> | null => {
    const earlier = operations.find(operationId);
    if (!earlier) return null;
    return earlier.scope === scope && earlier.request_hash === hash
      ? { kind: 'replayed', data: JSON.parse(earlier.response) as Data }
      : refuse(409, 'operation_id_reused');
  };
  const at = (): string => new Date(now()).toISOString();

  return {
    list() {
      return (all.all(profileId) as CollectionRow[]).map(recordFrom);
    },

    create(body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'name']) || !('name' in body)) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const name = plainLine(body.name, 1, COLLECTION_NAME_MAX);
      if (name === null) return refuse(422, 'invalid_text');
      const scope = 'collections';
      // The request as it was understood, with the name as it is stored, so the same request written another way replays.
      const hash = hashOf({ op: 'create', name });

      return inTransaction<CollectionAnswer<Collection>>(db, () => {
        const replay = replayOf<Collection>(operationId, scope, hash);
        if (replay) return replay;
        if (keyOwner.get(profileId, nameKeyOf(name)) !== undefined) return refuse(409, 'name_taken');
        if (Number((total.get(profileId) as { n: number | bigint }).n) >= COLLECTIONS_MAX) return refuse(422, 'limit_reached');
        const id = newId();
        const when = at();
        wrote(insert.run(id, profileId, name, nameKeyOf(name), when, when).changes);
        const data = currentRecord(id);
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
    },

    rename(collectionId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision', 'name']) || !('name' in body)) return refuse(400, 'invalid_request');
      const mutation = mutationOf(body);
      if (mutation === null) return refuse(400, 'invalid_request');
      const name = plainLine(body.name, 1, COLLECTION_NAME_MAX);
      if (name === null) return refuse(422, 'invalid_text');
      const { operationId, expectedRevision } = mutation;
      const scope = `collection:${collectionId}`;
      const hash = hashOf({ op: 'rename', expected_revision: expectedRevision, name });

      return inTransaction<CollectionOutcome<Collection>>(db, () => {
        const replay = replayOf<Collection>(operationId, scope, hash);
        if (replay) return replay;
        const row = recordOf(collectionId);
        if (!row) return refuse(404, 'not_found');
        if (row.revision !== expectedRevision) return { kind: 'conflict', current: row };
        const when = at();
        // The same name again changes nothing, the revision included.
        if (row.name !== name) {
          const owner = keyOwner.get(profileId, nameKeyOf(name)) as { id: string } | undefined;
          if (owner !== undefined && owner.id !== collectionId) return refuse(409, 'name_taken');
          wrote(rename.run(name, nameKeyOf(name), when, profileId, collectionId, expectedRevision).changes);
        }
        const data = currentRecord(collectionId);
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
    },

    remove(collectionId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision'])) return refuse(400, 'invalid_request');
      const mutation = mutationOf(body);
      if (mutation === null) return refuse(400, 'invalid_request');
      const { operationId, expectedRevision } = mutation;
      const scope = `collection:${collectionId}`;
      const hash = hashOf({ op: 'delete', expected_revision: expectedRevision });

      return inTransaction<CollectionOutcome<CollectionDeleted>>(db, () => {
        const replay = replayOf<CollectionDeleted>(operationId, scope, hash);
        if (replay) return replay;
        const row = recordOf(collectionId);
        if (!row) return refuse(404, 'not_found');
        if (row.revision !== expectedRevision) return { kind: 'conflict', current: row };
        // The memberships go with it (ON DELETE CASCADE); no book is touched.
        wrote(drop.run(profileId, collectionId, expectedRevision).changes);
        const data: CollectionDeleted = { id: collectionId };
        operations.record(operationId, scope, hash, data, at());
        return { kind: 'saved', data };
      });
    },

    setMember(collectionId, bookId, member, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `collection:${collectionId}:book:${bookId}`;
      const hash = hashOf({ op: member ? 'add' : 'remove' });

      return inTransaction<CollectionAnswer<CollectionMembership>>(db, () => {
        // A book that is not ready is no book to organise, and a collection that is gone has no members (I21).
        if (recordOf(collectionId) === undefined || readyBook.get(profileId, bookId) === undefined) return refuse(404, 'not_found');
        const replay = replayOf<CollectionMembership>(operationId, scope, hash);
        if (replay) return replay;
        const when = at();
        if (member) addMember.run(collectionId, bookId, when);
        else removeMember.run(collectionId, bookId);
        const data: CollectionMembership = { collection_id: collectionId, book_id: bookId, member };
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
    },
  };
}

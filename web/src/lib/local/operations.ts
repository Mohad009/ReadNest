// Retry safety for state-changing requests (DES-0001, Data ownership `operations`; DES-0002, Interfaces). Every progress,
// preferences and direction save carries an `operation_id`; its answer is stored under that ID in the same transaction as the
// change, so a retry of a request the client never heard back on gets the stored answer and changes nothing. The latest
// 10,000 answers are kept.
import { createHash } from 'node:crypto';
import { OPERATION_ID_PATTERN } from '../contracts.ts';
import type { DatabaseSync } from './database.ts';

/** `operations` keeps the latest 10,000 answers (DES-0001). */
export const OPERATIONS_RETAINED = 10_000;

export type OperationRow = { scope: string; request_hash: string; response: string };

export type Operations = {
  /** The earlier answer stored under `operationId`, if any. */
  find(operationId: string): OperationRow | undefined;
  /** Stores an answer. Called inside the transaction of the change it answers. */
  record(operationId: string, scope: string, requestHash: string, response: unknown, at: string): void;
};

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const hasOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

/**
 * The identity of a request for replay: what it asks for, not how the JSON was written. `operation_id` is the key, not part of
 * the hash.
 */
export const hashOf = (request: unknown): string => createHash('sha256').update(JSON.stringify(request)).digest('hex');

/** The `operation_id` of a request body, or null when it is missing or malformed. */
export const operationIdOf = (body: Record<string, unknown>): string | null =>
  typeof body.operation_id === 'string' && OPERATION_ID_PATTERN.test(body.operation_id) ? body.operation_id : null;

/** The `operation_id` and `expected_revision` of a mutation body, or null when either is missing or malformed. */
export function mutationOf(body: Record<string, unknown>): { operationId: string; expectedRevision: number } | null {
  const operationId = operationIdOf(body);
  const { expected_revision: expectedRevision } = body;
  if (operationId === null) return null;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return null;
  return { operationId, expectedRevision };
}

export function createOperations(db: DatabaseSync): Operations {
  const operationOf = db.prepare('SELECT scope, request_hash, response FROM operations WHERE operation_id = ?');
  const insertOperation = db.prepare('INSERT INTO operations (operation_id, scope, request_hash, response, created_at) VALUES (?, ?, ?, ?, ?)');
  // The table is a rowid table and the rowid of a new row is above every earlier one, so rowid order is insertion order.
  const trimOperations = db.prepare('DELETE FROM operations WHERE rowid <= (SELECT rowid FROM operations ORDER BY rowid DESC LIMIT 1 OFFSET ?)');
  return {
    find(operationId) {
      return operationOf.get(operationId) as OperationRow | undefined;
    },
    record(operationId, scope, requestHash, response, at) {
      insertOperation.run(operationId, scope, requestHash, JSON.stringify(response), at);
      trimOperations.run(OPERATIONS_RETAINED);
    },
  };
}

// What bookmarks and highlights share (DES-0003, Data ownership; DATABASE.md, Concurrency and deletion): plain-text fields,
// record IDs derived from operation IDs, the page cursor of a list in reading order, and the clean-up of old tombstones.
import { createHash } from 'node:crypto';
import { TAB_ID_PATTERN, type ErrorCode } from '../contracts.ts';
import type { DatabaseSync } from './database.ts';
import { parseId } from './ids.ts';

/** A request the service refused before writing anything: the HTTP status and the error code of the answer. */
export type Refused = { kind: 'refused'; status: 400 | 404 | 409 | 422; code: ErrorCode };

/** A tombstone older than this is removed at start-up (DES-0003, Data ownership). */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** `value` as the server stores a text field: a string in Unicode NFC of at most `max` characters, with no NUL or other C0 control except tab and line feed. Null when it is anything else. */
export function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || !value.isWellFormed()) return null;
  const text = value.normalize('NFC');
  // Tab (U+0009) and line feed (U+000A) are the only C0 controls a text field may carry.
  if (text.length > max || /[\u0000-\u0008\u000b-\u001f]/.test(text)) return null;
  return text;
}

/**
 * `value` as the server stores a title, an author or a name (DES-0004: plain text on one line): a well-formed string in Unicode NFC,
 * trimmed, of `min` to `max` characters (code points). Any control character, a line break included, refuses it, whatever the
 * trimming would have removed. Null when it is anything else.
 */
export function plainLine(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}\u2028\u2029]/u.test(value)) return null;
  const text = value.normalize('NFC').trim();
  const length = Array.from(text).length;
  return length >= min && length <= max ? text : null;
}

/** `value` when it is a tab ID (8 to 64 characters of [A-Za-z0-9_-]), else null. */
export const tabIdOf = (value: unknown): string | null => (typeof value === 'string' && TAB_ID_PATTERN.test(value) ? value : null);

/**
 * The ID of the record a create makes, derived from its `operation_id` (DES-0003: so a replay finds the same record). It is a UUID
 * in canonical form, as every other ID is, so the routes parse it the same way. `kind` keeps a bookmark's and a highlight's IDs apart.
 */
export function recordIdFor(kind: 'bookmark' | 'annotation', operationId: string): string {
  const hex = createHash('sha256').update(`readnest:${kind}:${operationId}`).digest('hex');
  // Version 4 and variant bits, as a random UUID has them.
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Where a page of a list in reading order ends: the last record's sort key, creation time and ID. */
export type PositionCursor = { sortKey: number; createdAt: string; id: string };

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function encodePositionCursor(cursor: PositionCursor): string {
  return Buffer.from(`${cursor.sortKey}|${cursor.createdAt}|${cursor.id}`, 'utf8').toString('base64url');
}

/** The cursor a client sent back, or null when it is not one this library handed out. */
export function decodePositionCursor(text: string): PositionCursor | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(text)) return null;
  const [sortKey, createdAt, id, ...rest] = Buffer.from(text, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || sortKey === undefined || createdAt === undefined || id === undefined) return null;
  if (!/^\d{1,16}$/.test(sortKey) || !ISO_TIME.test(createdAt) || parseId(id) !== id) return null;
  return { sortKey: Number(sortKey), createdAt, id };
}

/**
 * Removes the bookmarks and highlights deleted more than 30 days before `nowMs` (DES-0003: at start-up). Returns how many went.
 * A live record is never touched: only a row with a `deleted_at` is a tombstone.
 */
export function purgeTombstones(db: DatabaseSync, nowMs: number): number {
  const cutoff = new Date(nowMs - TOMBSTONE_RETENTION_MS).toISOString();
  let removed = 0;
  for (const table of ['bookmarks', 'annotations'] as const) {
    removed += Number(db.prepare(`DELETE FROM ${table} WHERE deleted_at IS NOT NULL AND deleted_at < ?`).run(cutoff).changes);
  }
  return removed;
}

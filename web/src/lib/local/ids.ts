// Internal IDs (DES-0001, "Data folder"; D-025): books, jobs and imports are named by UUIDs, and every storage path is built
// from one. A client-supplied ID is parsed here before it reaches a query or a path.
import { randomUUID } from 'node:crypto';

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An ID the client supplied in its canonical (lower-case) form, or null when it is anything but a UUID. */
export function parseId(value: string): string | null {
  return ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

export function newId(): string {
  return randomUUID();
}

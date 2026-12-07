// runtime.json (DES-0001, Gate rule 5): `{pid, port, control_secret}` in the data folder, written at each start and
// removed on a clean shutdown. `npm run open` reads it to find the running app and prove it may ask for a link.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RUNTIME_FILE = 'runtime.json';

export type RuntimeInfo = { pid: number; port: number; control_secret: string };

/** A validated RuntimeInfo, or null when the value is not one. */
export function parseRuntimeInfo(value: unknown): RuntimeInfo | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, port, control_secret: secret } = value as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  return { pid, port, control_secret: secret };
}

export function writeRuntimeFile(root: string, info: RuntimeInfo): void {
  const target = path.join(root, RUNTIME_FILE);
  const temporary = path.join(root, `${RUNTIME_FILE}.tmp`);
  writeFileSync(temporary, JSON.stringify(info), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, target);
}

/** The runtime's file in this data folder, or null when it is missing or not valid. */
export function readRuntimeFile(root: string): RuntimeInfo | null {
  try {
    return parseRuntimeInfo(JSON.parse(readFileSync(path.join(root, RUNTIME_FILE), 'utf8')));
  } catch {
    return null;
  }
}

export function removeRuntimeFile(root: string): void {
  try {
    unlinkSync(path.join(root, RUNTIME_FILE));
  } catch {
    // Already gone.
  }
}

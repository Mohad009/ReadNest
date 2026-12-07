// The exclusive owner lock (DES-0001, "Data folder"): `owner.lock`, created with `wx` and holding the PID, refuses a
// second runtime on the same data folder. A lock whose PID is not running is stale and is replaced. So is one whose
// PID runs but whose runtime does not answer (a stop that never finished, the PID since given to another program): see
// clearStaleOwnerLock.
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CONTROL_LAUNCH_LINK_PATH } from './gate.ts';
import { readRuntimeFile } from './runtime-file.ts';

export const OWNER_LOCK_FILE = 'owner.lock';

/** How long a runtime may take to answer the probe before it is taken to be busy rather than gone. */
const PROBE_TIMEOUT_MS = 3_000;

/** The owner locks this process holds, so that a lock naming this process's own PID can tell a held lock from a left-over one. */
const heldHere = new Set<string>();

const lockKey = (file: string): string => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

/** A lock file that cannot be read yet may be a runtime in the middle of taking it; this long it is left alone. */
const UNREADABLE_GRACE_MS = 5_000;

export class OwnerLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnerLockError';
  }
}

export type OwnerLock = { release(): void };

/** True when a process with this PID exists (including one this account may not signal). */
export function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHolder(file: string): number | null {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return /^\d{1,10}$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

function ageMs(file: string): number {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return Infinity;
  }
}

/** Why a start is refused: names the file, and when deleting it by hand is safe. One line. */
function heldMessage(file: string, holder: number | null): string {
  return (
    `Another Readnest runtime${holder === null ? '' : ` (process ${holder})`} is already using this data folder. ` +
    'Run npm run open in the web folder to open it, or stop it first. ' +
    `If no Readnest is running (for example the console window was closed, or Windows shut down, while it ran), the lock file ${file} was left behind: ` +
    'it is safe to delete it then, and Readnest can be started again.'
  );
}

export function acquireOwnerLock(root: string, running: (pid: number) => boolean = isProcessRunning): OwnerLock {
  const file = path.join(root, OWNER_LOCK_FILE);
  const key = lockKey(file);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = openSync(file, 'wx');
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      heldHere.add(key);
      return {
        release() {
          heldHere.delete(key);
          if (readHolder(file) === process.pid) {
            try {
              unlinkSync(file);
            } catch (error) {
              // Already gone is fine; anything else leaves the lock behind, and the next start must say why it is there.
              const code = (error as NodeJS.ErrnoException).code;
              if (code !== 'ENOENT') console.error(`Readnest could not remove ${file} (${code ?? String(error)}).`);
            }
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const holder = readHolder(file);
    // A lock naming this very process that this process did not take was left by an earlier run with the same PID.
    const held = holder === null ? ageMs(file) < UNREADABLE_GRACE_MS : holder === process.pid ? heldHere.has(key) : running(holder);
    if (held) throw new OwnerLockError(heldMessage(file, holder));
    // Stale: replace it, unless another starter replaced it first.
    if (readHolder(file) === holder) {
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  throw new OwnerLockError('The data folder lock keeps changing; another Readnest runtime is probably starting. Try again in a moment.');
}

type Probe = 'answers' | 'nothing' | 'unknown';

/**
 * GET on the control route of the runtime a runtime.json names. A live Readnest answers 405 with `Allow: POST` (the route
 * takes POST only), and a GET changes nothing, needs no secret and issues no link. 'nothing': the connection failed, or
 * another program answered. 'unknown': it did not answer in time, which a busy runtime may also do.
 */
function probeControlRoute(port: number, timeoutMs: number): Promise<Probe> {
  return new Promise((resolve) => {
    const request = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: CONTROL_LAUNCH_LINK_PATH, headers: { Host: `127.0.0.1:${port}` }, agent: false, timeout: timeoutMs },
      (response) => {
        response.resume();
        const allow = response.headers.allow;
        resolve(response.statusCode === 405 && typeof allow === 'string' && /\bPOST\b/.test(allow) ? 'answers' : 'nothing');
      },
    );
    request.on('timeout', () => {
      resolve('unknown');
      request.destroy();
    });
    request.on('error', () => resolve('nothing'));
    request.end();
  });
}

export type StaleLockOptions = {
  /** Whether a process with this PID exists. */
  running?: (pid: number) => boolean;
  /** How long to wait for the runtime to answer. */
  timeoutMs?: number;
};

/**
 * Removes an owner.lock whose PID is running but whose runtime is not there: `runtime.json` names that same PID and a
 * port where nothing answers on the control route, so the PID now belongs to another program. Returns whether it removed
 * the lock. It leaves alone, for acquireOwnerLock to judge, a lock that is missing, whose holder is not running, or whose
 * holder is this process; and it leaves in place any lock it has no proof about (no runtime.json for that PID, as while
 * a runtime is still starting; or a runtime that did not answer in time).
 */
export async function clearStaleOwnerLock(root: string, options: StaleLockOptions = {}): Promise<boolean> {
  const running = options.running ?? isProcessRunning;
  const file = path.join(root, OWNER_LOCK_FILE);
  const holder = readHolder(file);
  if (holder === null || holder === process.pid || !running(holder)) return false;
  const info = readRuntimeFile(root);
  if (info === null || info.pid !== holder) return false;
  if ((await probeControlRoute(info.port, options.timeoutMs ?? PROBE_TIMEOUT_MS)) !== 'nothing') return false;
  // Unless another starter replaced the lock while the probe ran.
  if (readHolder(file) !== holder) return false;
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return true;
}

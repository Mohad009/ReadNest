// Starting the permission-restricted worker (DES-0001, "Worker"; D-026, D-031; SECURITY.md, "Content isolation"). One process
// per job, with only what it needs:
//   node --permission --allow-fs-read=<web/worker/> --allow-fs-read=<web/node_modules/@xmldom/xmldom> --allow-fs-read=<web/node_modules/pdfjs-dist>
//        --allow-fs-read=<staged original> --allow-fs-write=<work dir> --max-old-space-size=512 <web/worker/prepare.ts> <format> <staged original> <work dir>
// Node 24's permission model denies, by default, child processes, worker threads, addons and every file outside the allowed
// folders, which is what keeps the worker from reading the database or writing outside its folder. It cannot deny the network
// (accepted exception D-026/D-031). The environment is `SystemRoot`, `PATH` and `NODE_OPTIONS=""` only, the wall clock is
// 60 s, and the captured output is capped at 10 MB.
import { spawn } from 'node:child_process';
import path from 'node:path';

export const WORKER_TIMEOUT_MS = 60_000;
export const WORKER_OUTPUT_CAP_BYTES = 10 * 1024 * 1024;
export const WORKER_HEAP_MB = 512;
/** The worker's exit code for a rejected file; it has then written `error.json`. */
export const WORKER_EXIT_REJECTED = 3;

/** web/worker/prepare.ts, from this module's place in web/src/lib/local/. */
export const WORKER_SCRIPT = path.resolve(import.meta.dirname, '..', '..', '..', 'worker', 'prepare.ts');

export type WorkerCommand = { command: string; args: string[]; env: Record<string, string> };

/** The parser packages the worker may read (D-025, D-026; DES-0002, Worker), as folders under web/node_modules/. */
export const WORKER_PACKAGES = ['@xmldom/xmldom', 'pdfjs-dist'] as const;

/** web/node_modules/<name>, next to the worker's folder. */
export const workerPackageDir = (name: string): string => path.join(path.dirname(path.dirname(WORKER_SCRIPT)), 'node_modules', ...name.split('/'));

export type WorkerCommandInput = {
  /** The Node binary. Defaults to the one running Readnest. */
  nodePath?: string;
  script?: string;
  format: 'txt' | 'epub' | 'pdf';
  original: string;
  workDir: string;
};

/**
 * The command line and environment of a worker. Each allowed path is its own flag, since a path may hold a comma. The script's
 * folder and the two parser packages are the only places the worker may read code from (D-026). The package folders are built
 * from WORKER_SCRIPT's own path, so their spelling (a drive letter's case, on Windows) is the one Node resolves the worker's imports
 * with: the permission model compares the two as written.
 */
export function workerCommand({ nodePath = process.execPath, script = WORKER_SCRIPT, format, original, workDir }: WorkerCommandInput): WorkerCommand {
  const env: Record<string, string> = { NODE_OPTIONS: '' };
  for (const name of ['SystemRoot', 'PATH']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    command: nodePath,
    args: [
      '--permission',
      `--allow-fs-read=${path.dirname(script)}`,
      ...WORKER_PACKAGES.map((name) => `--allow-fs-read=${workerPackageDir(name)}`),
      `--allow-fs-read=${original}`,
      `--allow-fs-write=${workDir}`,
      `--max-old-space-size=${WORKER_HEAP_MB}`,
      script,
      format,
      original,
      workDir,
    ],
    env,
  };
}

/** How a worker process ended. `exited` carries the exit code (null when a signal ended it). */
export type WorkerOutcome =
  | { kind: 'exited'; code: number | null }
  | { kind: 'timeout' }
  | { kind: 'output_cap' }
  | { kind: 'aborted' }
  | { kind: 'spawn_failed' };

export type RunWorkerOptions = {
  command: WorkerCommand;
  timeoutMs?: number;
  outputCapBytes?: number;
  /** Aborting kills the worker; the outcome is `aborted`. */
  signal?: AbortSignal;
};

const start = (command: WorkerCommand) =>
  spawn(command.command, command.args, { env: command.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });

/** Runs the worker to the end. Never rejects: every way a process can end is an outcome. Its output is counted, never kept. */
export function runWorker({ command, timeoutMs = WORKER_TIMEOUT_MS, outputCapBytes = WORKER_OUTPUT_CAP_BYTES, signal }: RunWorkerOptions): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ kind: 'aborted' });
      return;
    }
    let child: ReturnType<typeof start>;
    try {
      child = start(command);
    } catch {
      resolve({ kind: 'spawn_failed' });
      return;
    }
    let verdict: WorkerOutcome | null = null;
    const stop = (outcome: WorkerOutcome): void => {
      verdict ??= outcome;
      child.kill();
    };
    const timer = setTimeout(() => stop({ kind: 'timeout' }), timeoutMs);
    const onAbort = (): void => stop({ kind: 'aborted' });
    signal?.addEventListener('abort', onAbort, { once: true });

    let seen = 0;
    const count = (chunk: Buffer): void => {
      seen += chunk.length;
      if (seen > outputCapBytes) stop({ kind: 'output_cap' });
    };
    child.stdout.on('data', count);
    child.stderr.on('data', count);

    let settled = false;
    const finish = (outcome: WorkerOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(verdict ?? outcome);
    };
    child.once('error', () => finish({ kind: 'spawn_failed' }));
    child.once('close', (code) => finish({ kind: 'exited', code }));
  });
}

// Failure injection for the job runner, shared by the tests that break the worker or the publish step on purpose.
import { rename } from 'node:fs/promises';
import path from 'node:path';
import type { RunnerOptions } from '../../src/lib/local/jobs.ts';
import { runWorker, type WorkerCommand } from '../../src/lib/local/worker-process.ts';

const FAKE_WORKER = path.join(import.meta.dirname, 'fake-worker.ts');

/** A worker command that runs fake-worker.ts in `mode` without the permission flags. */
export const fakeWorker =
  (mode: string): RunnerOptions['workerCommand'] =>
  ({ original, workDir: work }): WorkerCommand => ({
    command: process.execPath,
    args: [FAKE_WORKER, mode, original, work],
    env: { ...(process.env as Record<string, string>), NODE_OPTIONS: '' },
  });

/** The real worker with a shorter wall clock. */
export const quickTimeout =
  (timeoutMs: number): RunnerOptions['runWorker'] =>
  (input) =>
    runWorker({ ...input, timeoutMs });

/** Fails the n-th move (1 = the original, 2 = text.txt, 3 = manifest.json) with `code`. */
export const failingMove = (n: number, code = 'EIO'): RunnerOptions['rename'] => {
  let calls = 0;
  return async (from, to) => {
    calls += 1;
    if (calls === n) throw Object.assign(new Error('injected move failure'), { code });
    await rename(from, to);
  };
};

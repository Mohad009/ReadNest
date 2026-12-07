// Graceful stop drains requests and the job runner before the database closes (carried in from T-0002's review,
// T-0003 task record: "shutdown does not drain connections, which matters now that jobs write"). DES-0001, "Failure,
// retry, conflict, concurrency and recovery": stop accepting requests, let the running job finish or kill it (it
// requeues at the next start), close the database, then remove runtime.json and owner.lock.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { onStopSignal, startRuntime, type App, type Runtime } from '../src/lib/local/runtime.ts';
import { send } from './helpers/http.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-shutdown-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const dataDir = () => mkdtempSync(path.join(scratch, 'data-'));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A runtime whose app is `handle`. The app can reach the runtime through the returned holder once it has started. */
async function startWith(handle: (holder: { runtime: Runtime | null }) => App['handle'], extra: { drainMs?: number } = {}) {
  const holder: { runtime: Runtime | null } = { runtime: null };
  const runtime = await startRuntime({
    env: { READNEST_PORT: '0', READNEST_DATA_DIR: dataDir() },
    createApp: async () => ({ handle: handle(holder) }),
    ...extra,
  });
  holder.runtime = runtime;
  return runtime;
}

async function cookieFor(runtime: Runtime): Promise<string> {
  const exchange = await send({ port: runtime.port, path: runtime.launchLink.slice(runtime.origin.length) });
  return String(exchange.headers['set-cookie']).split(';')[0]!;
}

test('stop: a request already being served is answered, not reset', async () => {
  const runtime = await startWith(() => (_req, res) => {
    setTimeout(() => res.end('finished'), 300);
  });
  const cookie = await cookieFor(runtime);
  const inFlight = send({ port: runtime.port, path: '/slow', cookie });
  await sleep(100);
  const stopped = runtime.stop();
  const reply = await inFlight;
  assert.equal(reply.status, 200);
  assert.equal(reply.text, 'finished');
  await stopped;
});

test('stop: the database stays open until the request being served has finished with it', async () => {
  const failures: unknown[] = [];
  const runtime = await startWith((holder) => (_req, res) => {
    setTimeout(() => {
      try {
        holder.runtime!.db.exec('CREATE TABLE IF NOT EXISTS late (x INTEGER); INSERT INTO late VALUES (1)');
        res.end('wrote');
      } catch (error) {
        failures.push(error);
        res.statusCode = 500;
        res.end('failed');
      }
    }, 250);
  });
  const cookie = await cookieFor(runtime);
  const inFlight = send({ port: runtime.port, path: '/write', cookie });
  await sleep(100);
  await runtime.stop();
  assert.deepEqual(failures, [], 'the handler wrote before the database was closed');
  assert.equal((await inFlight).text, 'wrote');
});

test('stop: new connections are refused while it drains', async () => {
  const runtime = await startWith(() => (_req, res) => {
    setTimeout(() => res.end('finished'), 400);
  });
  const cookie = await cookieFor(runtime);
  const inFlight = send({ port: runtime.port, path: '/slow', cookie });
  await sleep(100);
  const stopped = runtime.stop();
  await sleep(50);
  await assert.rejects(send({ port: runtime.port, path: '/second', cookie }), 'nothing new is accepted');
  assert.equal((await inFlight).status, 200);
  await stopped;
});

test('stop: a request that never ends is cut off after the drain period, and the stop still completes', async () => {
  const runtime = await startWith(() => () => undefined, { drainMs: 200 });
  const cookie = await cookieFor(runtime);
  const stuck = send({ port: runtime.port, path: '/never', cookie }).then(
    () => 'answered',
    () => 'reset',
  );
  await sleep(100);
  const started = Date.now();
  await runtime.stop();
  assert.ok(Date.now() - started < 5000, 'the stop did not wait for the stuck request');
  assert.equal(await stuck, 'reset');
});

test('stop: idle keep-alive connections do not hold the stop up', async () => {
  const runtime = await startWith(() => (_req, res) => {
    res.end('ok');
  });
  const cookie = await cookieFor(runtime);
  assert.equal((await send({ port: runtime.port, path: '/', cookie, headers: { Connection: 'keep-alive' } })).status, 200);
  const started = Date.now();
  await runtime.stop();
  assert.ok(Date.now() - started < 3000);
});

test('stop signals: Ctrl+C, a terminate request, Ctrl+Break and a closed console window all stop it', () => {
  const fake = new EventEmitter();
  let stops = 0;
  onStopSignal(() => void (stops += 1), fake as unknown as NodeJS.Process);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    const before = stops;
    fake.emit(signal);
    assert.equal(stops, before + 1, `${signal} stops it`);
  }
});

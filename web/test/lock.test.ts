import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { OWNER_LOCK_FILE, OwnerLockError, acquireOwnerLock, clearStaleOwnerLock, isProcessRunning } from '../src/lib/local/lock.ts';
import { RUNTIME_FILE, parseRuntimeInfo, readRuntimeFile, removeRuntimeFile, writeRuntimeFile } from '../src/lib/local/runtime-file.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-lock-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const freshRoot = () => mkdtempSync(path.join(scratch, 'root-'));

const SECRET = 'S'.repeat(43);

test('owner lock: created exclusively with the PID, refused for a second runtime, removed on release', () => {
  const root = freshRoot();
  const lock = acquireOwnerLock(root);
  const file = path.join(root, OWNER_LOCK_FILE);
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));

  assert.throws(
    () => acquireOwnerLock(root),
    (error: unknown) => error instanceof OwnerLockError && error.message.includes(`process ${process.pid}`) && /npm run open/.test(error.message),
  );
  assert.equal(readFileSync(file, 'utf8'), String(process.pid), 'the refused start left the lock alone');

  lock.release();
  assert.equal(existsSync(file), false);
  lock.release();
  const again = acquireOwnerLock(root);
  again.release();
});

test('owner lock: a lock whose PID is not running is stale and is replaced', () => {
  const root = freshRoot();
  const file = path.join(root, OWNER_LOCK_FILE);
  writeFileSync(file, '999999');
  const lock = acquireOwnerLock(root, (pid) => pid !== 999999);
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
});

test('owner lock: a running holder keeps the lock', () => {
  const root = freshRoot();
  const file = path.join(root, OWNER_LOCK_FILE);
  writeFileSync(file, '4242');
  assert.throws(() => acquireOwnerLock(root, (pid) => pid === 4242), OwnerLockError);
  assert.equal(readFileSync(file, 'utf8'), '4242');
});

test('owner lock: an unreadable lock is left alone while it is fresh and replaced once it is old', () => {
  const root = freshRoot();
  const file = path.join(root, OWNER_LOCK_FILE);
  writeFileSync(file, 'not a pid');
  assert.throws(() => acquireOwnerLock(root, () => false), OwnerLockError, 'fresh: another runtime may be writing it');
  const longAgo = new Date(Date.now() - 60_000);
  utimesSync(file, longAgo, longAgo);
  const lock = acquireOwnerLock(root, () => false);
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));
  lock.release();
});

test('owner lock: release never removes a lock that another runtime took', () => {
  const root = freshRoot();
  const lock = acquireOwnerLock(root);
  const file = path.join(root, OWNER_LOCK_FILE);
  writeFileSync(file, '4242');
  lock.release();
  assert.equal(readFileSync(file, 'utf8'), '4242');
});

test('isProcessRunning: this process runs; invalid and unused PIDs do not', () => {
  assert.equal(isProcessRunning(process.pid), true);
  for (const pid of [0, -1, 1.5, Number.NaN, 2 ** 31]) assert.equal(isProcessRunning(pid), false, String(pid));
});

test('runtime.json: written whole, read back, and removed', () => {
  const root = freshRoot();
  assert.equal(readRuntimeFile(root), null, 'missing');
  writeRuntimeFile(root, { pid: process.pid, port: 47110, control_secret: SECRET });
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, RUNTIME_FILE), 'utf8')), { pid: process.pid, port: 47110, control_secret: SECRET });
  assert.deepEqual(readRuntimeFile(root), { pid: process.pid, port: 47110, control_secret: SECRET });
  assert.equal(existsSync(path.join(root, `${RUNTIME_FILE}.tmp`)), false, 'no temporary file is left');
  writeRuntimeFile(root, { pid: 1, port: 1, control_secret: 'T'.repeat(43) });
  assert.equal(readRuntimeFile(root)?.control_secret, 'T'.repeat(43), 'rewritten at each start');
  removeRuntimeFile(root);
  assert.equal(readRuntimeFile(root), null);
  removeRuntimeFile(root);
});

test('runtime.json: anything that is not a valid record is ignored', () => {
  const good = { pid: 10, port: 5000, control_secret: SECRET };
  assert.deepEqual(parseRuntimeInfo(good), good);
  for (const bad of [null, 'x', [], {}, { ...good, pid: 0 }, { ...good, pid: 1.5 }, { ...good, pid: '10' }, { ...good, port: 0 }, { ...good, port: 70000 }, { ...good, control_secret: 'short' }, { ...good, control_secret: 5 }]) {
    assert.equal(parseRuntimeInfo(bad), null, JSON.stringify(bad));
  }
  const root = freshRoot();
  writeFileSync(path.join(root, RUNTIME_FILE), '{not json');
  assert.equal(readRuntimeFile(root), null);
});

// R-0001/F2: a stop that skips the graceful path (console closed, Windows shut down) leaves owner.lock and runtime.json,
// and the PID in them may since have been given to an unrelated process.

const lockFileOf = (root: string) => path.join(root, OWNER_LOCK_FILE);

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

type Listener = { port: number; close(): Promise<void> };

/** A server on a free loopback port; `connection` (raw sockets) or `request` (HTTP) decides what it does. */
async function listener(options: { request?: http.RequestListener; connection?: (socket: net.Socket) => void }): Promise<Listener> {
  const sockets = new Set<net.Socket>();
  const server = options.request ? http.createServer(options.request) : net.createServer(options.connection);
  server.on('connection', (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** What a live Readnest answers to a GET on its control route (the route is POST only). */
const controlRoute: http.RequestListener = (req, res) => {
  const known = req.url === '/__control/launch-link';
  res.writeHead(known ? 405 : 404, known ? { Allow: 'POST', 'Content-Type': 'application/json' } : {});
  res.end(known ? '{"error":{"code":"invalid_request"}}' : 'not found');
};

/** A data folder whose owner.lock holds `holder` and whose runtime.json names `runtime` (a process and a port). */
function leftBehind(holder: number, runtime?: { pid: number; port: number }): string {
  const root = freshRoot();
  writeFileSync(lockFileOf(root), String(holder));
  if (runtime) writeRuntimeFile(root, { ...runtime, control_secret: SECRET });
  return root;
}

const alive = (pid: number) => (candidate: number) => candidate === pid;

test('owner lock: a lock naming this very process, which did not take it, is stale', () => {
  const root = leftBehind(process.pid);
  const lock = acquireOwnerLock(root);
  assert.equal(readFileSync(lockFileOf(root), 'utf8'), String(process.pid));
  assert.throws(() => acquireOwnerLock(root), OwnerLockError, 'but once this process has taken it, a second start is still refused');
  lock.release();
  assert.equal(existsSync(lockFileOf(root)), false);
});

test('owner lock: the refusal names owner.lock and says when it is safe to delete', () => {
  const root = leftBehind(4242);
  assert.throws(
    () => acquireOwnerLock(root, alive(4242)),
    (error: unknown) =>
      error instanceof OwnerLockError &&
      error.message.includes(lockFileOf(root)) &&
      /safe to delete/.test(error.message) &&
      /npm run open/.test(error.message) &&
      /process 4242/.test(error.message) &&
      !/[\r\n]/.test(error.message),
  );
  assert.equal(readFileSync(lockFileOf(root), 'utf8'), '4242', 'the refused start left the lock alone');
});

test('stale lock: a running PID whose runtime.json port answers nothing is a reused PID, and the lock goes', async () => {
  const root = leftBehind(4242, { pid: 4242, port: await closedPort() });
  assert.equal(await clearStaleOwnerLock(root, { running: alive(4242) }), true);
  assert.equal(existsSync(lockFileOf(root)), false);
  acquireOwnerLock(root).release();
});

test('stale lock: a port that answers on the control route is a live runtime, and the lock stays', async () => {
  const server = await listener({ request: controlRoute });
  try {
    const root = leftBehind(4242, { pid: 4242, port: server.port });
    assert.equal(await clearStaleOwnerLock(root, { running: alive(4242) }), false);
    assert.equal(readFileSync(lockFileOf(root), 'utf8'), '4242');
    assert.throws(() => acquireOwnerLock(root, alive(4242)), OwnerLockError);
  } finally {
    await server.close();
  }
});

test('stale lock: another program on that port, which does not answer the control route, does not hold the lock', async () => {
  const server = await listener({ request: (_req, res) => void res.end('<h1>some other program</h1>') });
  try {
    const root = leftBehind(4242, { pid: 4242, port: server.port });
    assert.equal(await clearStaleOwnerLock(root, { running: alive(4242) }), true);
    assert.equal(existsSync(lockFileOf(root)), false);
  } finally {
    await server.close();
  }
});

test('stale lock: a port that accepts and never answers is not proof, and the lock stays', async () => {
  const server = await listener({ connection: () => undefined });
  try {
    const root = leftBehind(4242, { pid: 4242, port: server.port });
    assert.equal(await clearStaleOwnerLock(root, { running: alive(4242), timeoutMs: 200 }), false);
    assert.equal(readFileSync(lockFileOf(root), 'utf8'), '4242');
  } finally {
    await server.close();
  }
});

test('stale lock: without a runtime.json for that PID there is no proof, and the lock stays', async () => {
  const port = await closedPort();
  const starting = leftBehind(4242);
  assert.equal(await clearStaleOwnerLock(starting, { running: alive(4242) }), false, 'a runtime still starting has no runtime.json yet');
  const elsewhere = leftBehind(4242, { pid: 4343, port });
  assert.equal(await clearStaleOwnerLock(elsewhere, { running: alive(4242) }), false, 'a runtime.json of an older run says nothing about this holder');
  const unreadable = leftBehind(4242);
  writeFileSync(path.join(unreadable, RUNTIME_FILE), '{not json');
  assert.equal(await clearStaleOwnerLock(unreadable, { running: alive(4242) }), false);
  for (const root of [starting, elsewhere, unreadable]) assert.equal(readFileSync(lockFileOf(root), 'utf8'), '4242');
});

test('stale lock: no lock, a dead holder or this process are left to acquireOwnerLock', async () => {
  const port = await closedPort();
  assert.equal(await clearStaleOwnerLock(freshRoot()), false, 'no lock');
  const dead = leftBehind(4242, { pid: 4242, port });
  assert.equal(await clearStaleOwnerLock(dead, { running: () => false }), false);
  assert.equal(readFileSync(lockFileOf(dead), 'utf8'), '4242');
  const own = leftBehind(process.pid, { pid: process.pid, port });
  assert.equal(await clearStaleOwnerLock(own), false);
  assert.equal(readFileSync(lockFileOf(own), 'utf8'), String(process.pid));
});

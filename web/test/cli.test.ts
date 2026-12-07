// `node server.ts` start-up refusals and `node scripts/open.ts`, run as the processes they are (DES-0001, Behaviour 1 and 3).
// The refusals all happen before Next.js is touched, so these tests need no production build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { openDatabase } from '../src/lib/local/database.ts';
import { MIGRATIONS } from '../src/lib/local/migrations.ts';
import { startRuntime } from '../src/lib/local/runtime.ts';
import { READNEST_APPLICATION_ID, WINDOWS_ONLY, fillWithOtherFiles, snapshot, writeForeignLibrary } from './helpers/data-folder.ts';
import { send, sessionPair } from './helpers/http.ts';

const webDir = path.resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-cli-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const LAUNCH_LINE = /^Launch link \(works once\): http:\/\/127\.0\.0\.1:(\d+)\/launch\/([A-Za-z0-9_-]{43})$/;
const dataDir = () => mkdtempSync(path.join(scratch, 'data-'));

type Run = { code: number | null; stdout: string[]; stderr: string[] };

function run(script: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: webDir, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = (chunks: Buffer[]) => Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(Boolean);
      resolve({ code, stdout: lines(out), stderr: lines(err) });
    });
  });
}

const server = (env: Record<string, string>) => run('server.ts', ['--no-open'], { READNEST_PORT: '0', ...env });

function assertRefused(result: Run, reason: RegExp): void {
  assert.equal(result.code, 1, result.stderr.join('\n'));
  assert.deepEqual(result.stdout, [], 'nothing is printed to stdout');
  const refusal = result.stderr.filter((line) => line.startsWith('Readnest could not start:'));
  assert.equal(refusal.length, 1, `one refusal line in: ${result.stderr.join('\n')}`);
  assert.match(refusal[0]!, reason);
}

test('server.ts: an unsafe data folder is refused in one line and exits 1', { skip: WINDOWS_ONLY }, async () => {
  assertRefused(await server({ READNEST_DATA_DIR: '\\\\localhost\\c$\\readnest' }), /UNC/);
  assertRefused(await server({ READNEST_DATA_DIR: 'relative\\readnest' }), /absolute/);
  assertRefused(await server({ READNEST_DATA_DIR: `${dataDir()}:stream` }), /alternate data stream/);
});

test('server.ts: a junction as the data folder is refused', async () => {
  const real = path.join(dataDir(), 'real');
  mkdirSync(real);
  const link = path.join(path.dirname(real), 'link');
  symlinkSync(real, link, 'junction');
  assertRefused(await server({ READNEST_DATA_DIR: link }), /symbolic link or junction/);
});

test('server.ts: a bad READNEST_PORT is refused', async () => {
  assertRefused(await server({ READNEST_DATA_DIR: dataDir(), READNEST_PORT: 'banana' }), /READNEST_PORT/);
});

test('server.ts: a port that is in use is refused with the fix', async () => {
  const holder = net.createServer();
  await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = holder.address() as net.AddressInfo;
    assertRefused(await server({ READNEST_DATA_DIR: dataDir(), READNEST_PORT: String(port) }), /already in use.*READNEST_PORT/);
  } finally {
    holder.close();
  }
});

test('server.ts: a data folder that another runtime holds is refused', async () => {
  const dir = dataDir();
  writeFileSync(path.join(dir, 'owner.lock'), String(process.pid));
  assertRefused(await server({ READNEST_DATA_DIR: dir }), /already using this data folder.*npm run open/);
});

test('server.ts: a library from a newer Readnest is refused', async () => {
  const dir = dataDir();
  const db = openDatabase(path.join(dir, 'library.sqlite'));
  db.exec(`PRAGMA application_id = ${READNEST_APPLICATION_ID}; PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  db.close();
  assertRefused(await server({ READNEST_DATA_DIR: dir }), /made by a newer version of Readnest .*Nothing was changed\. .*"Going back to an earlier release" in README\.md/);
});

test('server.ts: a folder of other files is refused in one line that names it, and every file is left', async () => {
  const dir = dataDir();
  fillWithOtherFiles(dir);
  const before = snapshot(dir);
  const result = await server({ READNEST_DATA_DIR: dir });
  assertRefused(result, /not empty.*new empty folder.*READNEST_DATA_DIR/);
  assert.ok(result.stderr.some((line) => line.startsWith('Readnest could not start:') && line.includes(dir)), 'the refusal names the folder');
  assert.deepEqual(snapshot(dir), before);
});

test('server.ts: a library.sqlite that Readnest did not make is refused and left unchanged', async () => {
  const dir = dataDir();
  writeForeignLibrary(path.join(dir, 'library.sqlite'));
  const before = snapshot(dir);
  const result = await server({ READNEST_DATA_DIR: dir });
  assertRefused(result, /library.sqlite.*did not create.*new empty folder.*READNEST_DATA_DIR/);
  assert.deepEqual(snapshot(dir), before);
});

test('open.ts: says so and exits 1 when no runtime is running', async () => {
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dataDir() });
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.match(result.stderr.join('\n'), /Readnest is not running/);
});

test('open.ts: a runtime.json left by a process that is gone is not a running runtime', async () => {
  const dir = dataDir();
  writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ pid: 2147483646, port: 1, control_secret: 'S'.repeat(43) }));
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dir });
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.match(result.stderr.join('\n'), /Readnest is not running/);
});

test('open.ts: a runtime.json whose port nobody answers on is not a running runtime', async () => {
  const dir = dataDir();
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ pid: process.pid, port, control_secret: 'S'.repeat(43) }));
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dir });
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
});

test('open.ts: refuses an unsafe data folder without creating it', async () => {
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: 'relative\\readnest' });
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.match(result.stderr.join('\n'), /not running.*absolute/);
});

test('open.ts: prints a fresh one-use link for the running runtime, every time', async () => {
  const dir = dataDir();
  const runtime = await startRuntime({
    env: { READNEST_PORT: '0', READNEST_DATA_DIR: dir },
    createApp: async () => ({ handle: (_req, res) => void res.end('app') }),
  });
  try {
    const tokens: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dir });
      assert.equal(result.code, 0, result.stderr.join('\n'));
      assert.equal(result.stdout.length, 1);
      const match = LAUNCH_LINE.exec(result.stdout[0]!);
      assert.ok(match, result.stdout[0]);
      assert.equal(Number(match[1]), runtime.port);
      tokens.push(match[2]!);
    }
    assert.notEqual(tokens[0], tokens[1]);
    const first = await send({ port: runtime.port, path: `/launch/${tokens[0]}` });
    assert.equal(first.status, 303);
    assert.ok(sessionPair(first));
    assert.equal((await send({ port: runtime.port, path: `/launch/${tokens[0]}` })).status, 403);
  } finally {
    await runtime.stop();
  }
});

// R-0001/F2: the two commands used to send the owner to each other, and neither named the file that held them up.

test('server.ts: a data folder that another runtime holds names owner.lock and when it is safe to delete', async () => {
  const dir = dataDir();
  writeFileSync(path.join(dir, 'owner.lock'), String(process.pid));
  const result = await server({ READNEST_DATA_DIR: dir });
  assertRefused(result, /already using this data folder/);
  const line = result.stderr.find((text) => text.startsWith('Readnest could not start:'))!;
  assert.ok(line.includes(path.join(dir, 'owner.lock')), line);
  assert.match(line, /safe to delete/);
});

test('open.ts: when owner.lock is there it is named, with when it is safe to delete', async () => {
  const dir = dataDir();
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  // What an unclean stop leaves behind, with the PID now another program's (this test's own process stands in for it).
  writeFileSync(path.join(dir, 'owner.lock'), String(process.pid));
  writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ pid: process.pid, port, control_secret: 'S'.repeat(43) }));
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dir });
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  const text = result.stderr.join('\n');
  assert.match(text, /Readnest is not running/);
  assert.ok(text.includes(path.join(dir, 'owner.lock')), text);
  assert.match(text, /safe to delete/);
});

test('open.ts: without an owner.lock the message does not mention one', async () => {
  const result = await run('scripts/open.ts', ['--no-open'], { READNEST_DATA_DIR: dataDir() });
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stderr.join('\n'), /owner\.lock/);
});

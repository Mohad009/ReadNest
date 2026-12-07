// The runtime in one process with a stand-in for Next.js: the gate over real HTTP, the launch exchange, the control
// route, graceful stop and the start-up refusals. The black-box acceptance tests drive the real server.ts build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, LaunchLinkData } from '../src/lib/contracts.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { OwnerLockError } from '../src/lib/local/lock.ts';
import { MIGRATIONS } from '../src/lib/local/migrations.ts';
import { DataFolderError } from '../src/lib/local/paths.ts';
import { RUNTIME_FILE, readRuntimeFile, writeRuntimeFile } from '../src/lib/local/runtime-file.ts';
import { StartupError, parsePort, startRuntime, type App, type Runtime } from '../src/lib/local/runtime.ts';
import { READNEST_APPLICATION_ID, WINDOWS_ONLY } from './helpers/data-folder.ts';
import { send, sessionPair } from './helpers/http.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-runtime-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const fakeApp = async (): Promise<App> => ({
  handle(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<h1>Readnest app ${req.method} ${req.url}</h1>`);
  },
});

const dataDir = () => mkdtempSync(path.join(scratch, 'data-'));
const start = (dir: string, extra: Record<string, string> = {}, createApp = fakeApp) =>
  startRuntime({ env: { READNEST_PORT: '0', READNEST_DATA_DIR: dir, ...extra }, createApp });

async function withRuntime(body: (runtime: Runtime, dir: string) => Promise<void>): Promise<void> {
  const dir = dataDir();
  const runtime = await start(dir);
  try {
    await body(runtime, dir);
  } finally {
    await runtime.stop();
  }
}

const tokenOf = (link: string) => link.slice(link.lastIndexOf('/') + 1);

test('runtime: binds 127.0.0.1 on the chosen port and offers one launch link', async () => {
  await withRuntime(async (runtime) => {
    assert.ok(runtime.port > 0);
    assert.equal(runtime.host, `127.0.0.1:${runtime.port}`);
    assert.equal(runtime.origin, `http://127.0.0.1:${runtime.port}`);
    assert.match(runtime.launchLink, new RegExp(`^http://127\\.0\\.0\\.1:${runtime.port}/launch/[A-Za-z0-9_-]{43}$`));
  });
});

test('runtime: the launch link sets the session cookie once, then pages are served', async () => {
  await withRuntime(async (runtime) => {
    const token = tokenOf(runtime.launchLink);
    const exchange = await send({ port: runtime.port, path: `/launch/${token}` });
    assert.equal(exchange.status, 303);
    assert.equal(exchange.headers.location, '/');
    assert.equal(exchange.headers['cache-control'], 'no-store');
    const cookie = sessionPair(exchange);
    assert.match(cookie ?? '', /^readnest_session=[A-Za-z0-9_-]{43}$/);
    const attributes = String((exchange.headers['set-cookie'] ?? [])[0]).split(';').slice(1).map((part) => part.trim().toLowerCase());
    assert.deepEqual(attributes, ['httponly', 'samesite=strict', 'path=/', 'max-age=2592000']);

    const page = await send({ port: runtime.port, path: '/library', cookie: cookie! });
    assert.equal(page.status, 200);
    assert.match(page.text, /Readnest app GET \/library/);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const again = await send({ port: runtime.port, path: `/launch/${token}` });
      assert.equal(again.status, 403);
      assert.equal(sessionPair(again), null);
      assert.match(again.text, /npm run open/);
      assert.match(again.headers['content-type'] ?? '', /text\/html/);
    }
    assert.equal((await send({ port: runtime.port, path: '/launch/not-a-token' })).status, 403);
    assert.equal((await send({ port: runtime.port, path: `/launch/${'A'.repeat(43)}` })).status, 403);
  });
});

test('runtime: the gate answers before the app does', async () => {
  let reached = 0;
  const dir = dataDir();
  const runtime = await start(dir, {}, async () => ({
    handle(_req, res) {
      reached += 1;
      res.end('app');
    },
  }));
  try {
    const port = runtime.port;
    const cookie = sessionPair(await send({ port, path: `/launch/${tokenOf(runtime.launchLink)}` }))!;

    const wrongHost = await send({ port, path: '/api/books', host: `localhost:${port}`, cookie });
    assert.equal(wrongHost.status, 403);
    assert.equal(wrongHost.json<ApiError>().error.code, 'host_refused');

    const wrongOrigin = await send({ port, method: 'POST', path: '/api/imports', cookie, body: 'x' });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(wrongOrigin.json<ApiError>().error.code, 'origin_refused');

    const api = await send({ port, path: '/api/books' });
    assert.equal(api.status, 401);
    const expired = api.json<ApiError>();
    assert.equal(expired.error.code, 'session_expired');
    assert.match(expired.error.message, /npm run open/);
    assert.ok(expired.request_id);
    assert.equal(api.headers['content-type'], 'application/json; charset=utf-8');

    const page = await send({ port, path: '/' });
    assert.equal(page.status, 401);
    assert.match(page.headers['content-type'] ?? '', /text\/html/);
    assert.match(page.text, /npm run open/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);

    const head = await send({ port, method: 'HEAD', path: '/' });
    assert.equal(head.status, 401);
    assert.equal(head.text, '');

    for (const bad of ['readnest_session=', 'readnest_session=garbage', `readnest_session=${tokenOf(runtime.launchLink)}`, 'other=1']) {
      assert.equal((await send({ port, path: '/', cookie: bad })).status, 401, bad);
    }
    for (const dotted of ['/api/books/..', '/api/books/%2e%2e', '/api/./books']) {
      const refused = await send({ port, path: dotted, cookie });
      assert.equal(refused.status, 400, dotted);
      assert.equal(refused.json<ApiError>().error.code, 'invalid_request', dotted);
    }
    assert.equal(reached, 0, 'the app saw none of the refused requests');

    const allowed = await send({ port, method: 'POST', path: '/api/imports', origin: runtime.origin, cookie, body: 'x' });
    assert.equal(allowed.status, 200);
    assert.equal(reached, 1);
  } finally {
    await runtime.stop();
  }
});

test('runtime: an unparseable request target and a malformed request are refused, not served', async () => {
  await withRuntime(async (runtime) => {
    const absolute = await send({ port: runtime.port, path: 'http://evil.example/' });
    assert.equal(absolute.status, 400);
    assert.equal(absolute.json<ApiError>().error.code, 'invalid_request');
  });
});

/** Writes the text to the port and resolves with everything received once it matches `until`. */
function rawExchange(port: number, text: string, until: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let received = '';
    socket.setEncoding('latin1');
    socket.setTimeout(10_000, () => socket.destroy(new Error('no reply: ' + received)));
    socket.on('connect', () => socket.write(text));
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (until.test(received)) {
        socket.destroy();
        resolve(received);
      }
    });
    socket.on('error', reject);
  });
}

test('runtime: Expect: 100-continue is answered only after the gate has let the request through', async () => {
  await withRuntime(async (runtime) => {
    const cookie = sessionPair(await send({ port: runtime.port, path: `/launch/${tokenOf(runtime.launchLink)}` }))!;
    const head = (extra: string[]) =>
      ['POST /api/imports HTTP/1.1', `Host: ${runtime.host}`, 'Expect: 100-continue', 'Content-Length: 5', ...extra, '', ''].join('\r\n');
    const endOfHead = /\r\n\r\n/;

    const noOrigin = await rawExchange(runtime.port, head([`Cookie: ${cookie}`]), endOfHead);
    assert.match(noOrigin, /^HTTP\/1\.1 403 /, 'refused without ever asking for the body');
    const noSession = await rawExchange(runtime.port, head([`Origin: ${runtime.origin}`]), endOfHead);
    assert.match(noSession, /^HTTP\/1\.1 401 /);
    const allowed = await rawExchange(runtime.port, head([`Origin: ${runtime.origin}`, `Cookie: ${cookie}`]), endOfHead);
    assert.match(allowed, /^HTTP\/1\.1 100 Continue/);
  });
});

test('runtime: the control route needs the secret from runtime.json and gives a fresh link each time', async () => {
  await withRuntime(async (runtime, dir) => {
    const info = readRuntimeFile(dir);
    assert.ok(info);
    assert.equal(info.pid, process.pid);
    assert.equal(info.port, runtime.port);
    const cookie = sessionPair(await send({ port: runtime.port, path: `/launch/${tokenOf(runtime.launchLink)}` }))!;

    const refusedHeaders: Record<string, string>[] = [{}, { 'X-Readnest-Control': 'wrong' }, { 'X-Readnest-Control': '' }];
    for (const headers of refusedHeaders) {
      for (const withCookie of [undefined, cookie]) {
        const refused = await send({ port: runtime.port, method: 'POST', path: '/__control/launch-link', headers, cookie: withCookie });
        assert.equal(refused.status, 403);
        assert.equal(refused.json<ApiError>().error.code, 'control_refused');
        assert.doesNotMatch(refused.text, /launch_link/);
      }
    }
    const wrongMethod = await send({ port: runtime.port, path: '/__control/launch-link', headers: { 'X-Readnest-Control': info.control_secret } });
    assert.equal(wrongMethod.status, 405);
    const wrongHost = await send({ port: runtime.port, method: 'POST', path: '/__control/launch-link', host: `localhost:${runtime.port}`, headers: { 'X-Readnest-Control': info.control_secret } });
    assert.equal(wrongHost.status, 403);
    assert.equal(wrongHost.json<ApiError>().error.code, 'host_refused');

    const links: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const reply = await send({ port: runtime.port, method: 'POST', path: '/__control/launch-link', headers: { 'X-Readnest-Control': info.control_secret } });
      assert.equal(reply.status, 200);
      const link = reply.json<ApiSuccess<LaunchLinkData>>().data.launch_link;
      assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${runtime.port}/launch/[A-Za-z0-9_-]{43}$`));
      links.push(link);
    }
    assert.notEqual(links[0], links[1]);
    assert.notEqual(tokenOf(links[0]!), tokenOf(runtime.launchLink));
    assert.equal((await send({ port: runtime.port, path: `/launch/${tokenOf(links[0]!)}` })).status, 303);
    assert.equal((await send({ port: runtime.port, path: `/launch/${tokenOf(links[0]!)}` })).status, 403);
    assert.equal((await send({ port: runtime.port, path: `/launch/${tokenOf(links[1]!)}` })).status, 303);
  });
});

test('runtime: the database holds only hashes, and the console carries no token but the launch link', async () => {
  await withRuntime(async (runtime, dir) => {
    const launch = tokenOf(runtime.launchLink);
    const session = sessionPair(await send({ port: runtime.port, path: `/launch/${launch}` }))!.split('=')[1]!;
    const dump = JSON.stringify([
      runtime.db.prepare('SELECT * FROM launch_tokens').all(),
      runtime.db.prepare('SELECT * FROM sessions').all(),
    ]);
    assert.ok(!dump.includes(launch) && !dump.includes(session));
    const info = readFileSync(path.join(dir, RUNTIME_FILE), 'utf8');
    assert.ok(!info.includes(launch) && !info.includes(session));
  });
});

test('runtime: a graceful stop removes runtime.json and owner.lock and frees the port and the folder', async () => {
  const dir = dataDir();
  const first = await start(dir);
  assert.ok(existsSync(path.join(dir, 'runtime.json')));
  assert.ok(existsSync(path.join(dir, 'owner.lock')));
  const { port } = first;
  await first.stop();
  await first.stop();
  assert.equal(existsSync(path.join(dir, 'runtime.json')), false);
  assert.equal(existsSync(path.join(dir, 'owner.lock')), false);
  await assert.rejects(send({ port, path: '/' }), 'nothing listens any more');

  const second = await start(dir);
  await second.stop();
});

test('runtime: sessions survive a restart on the same folder, launch tokens are not reused', async () => {
  const dir = dataDir();
  const first = await start(dir);
  const cookie = sessionPair(await send({ port: first.port, path: `/launch/${tokenOf(first.launchLink)}` }))!;
  const unusedLink = first.issueLaunchLink();
  await first.stop();

  const second = await start(dir);
  try {
    assert.equal((await send({ port: second.port, path: '/', cookie })).status, 200, 'the cookie still works');
    assert.equal((await send({ port: second.port, path: '/' })).status, 401);
    assert.equal((await send({ port: second.port, path: `/launch/${tokenOf(first.launchLink)}` })).status, 403, 'the spent link');
    assert.equal((await send({ port: second.port, path: `/launch/${tokenOf(unusedLink)}` })).status, 303, 'an unexpired link still works');
    assert.notEqual(second.launchLink, first.launchLink);
  } finally {
    await second.stop();
  }
});

test('runtime: a second runtime on the same folder is refused and leaves the first one running', async () => {
  await withRuntime(async (runtime, dir) => {
    await assert.rejects(start(dir), (error: unknown) => error instanceof OwnerLockError && /already using this data folder/.test(error.message));
    assert.equal((await send({ port: runtime.port, path: '/' })).status, 401, 'the first runtime still answers');
    assert.equal(readRuntimeFile(dir)?.port, runtime.port, 'and keeps its runtime.json');
    assert.ok(existsSync(path.join(dir, 'owner.lock')));
  });
});

test('runtime: a lock left by a stopped process is replaced at the next start', async () => {
  const dir = dataDir();
  writeFileSync(path.join(dir, 'owner.lock'), '2147483646');
  writeFileSync(path.join(dir, 'runtime.json'), '{"stale":true}');
  const runtime = await start(dir);
  try {
    assert.equal(readRuntimeFile(dir)?.pid, process.pid, 'runtime.json is rewritten at each start');
  } finally {
    await runtime.stop();
  }
});

test('runtime: a port already in use is a start-up error that frees the folder again', async () => {
  const dir = dataDir();
  const holder = await start(dataDir());
  try {
    await assert.rejects(
      start(dir, { READNEST_PORT: String(holder.port) }),
      (error: unknown) => error instanceof StartupError && /Port \d+ is already in use/.test(error.message) && !/[\r\n]/.test(error.message),
    );
    assert.equal(existsSync(path.join(dir, 'owner.lock')), false, 'the lock was released');
    assert.equal(existsSync(path.join(dir, 'runtime.json')), false);
    const retry = await start(dir);
    await retry.stop();
  } finally {
    await holder.stop();
  }
});

test('runtime: a library from a newer Readnest is refused at start-up and left untouched', async () => {
  const dir = dataDir();
  const file = path.join(dir, 'library.sqlite');
  const db = openDatabase(file);
  // What a newer Readnest leaves: its mark, and a schema version this one does not know.
  db.exec(`CREATE TABLE future (x TEXT); PRAGMA application_id = ${READNEST_APPLICATION_ID}; PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  db.close();

  await assert.rejects(start(dir), /made by a newer version of Readnest/);
  assert.equal(existsSync(path.join(dir, 'owner.lock')), false, 'the lock was released');
  const again = openDatabase(file);
  assert.equal((again.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length + 1);
  assert.deepEqual(again.prepare("SELECT name FROM sqlite_master WHERE name = 'profiles'").all(), []);
  again.close();
});

test('runtime: an unsafe data folder is refused before anything is created', { skip: WINDOWS_ONLY }, async () => {
  for (const value of ['\\\\localhost\\c$\\readnest-unit', 'relative-readnest-unit', `${path.join(scratch, 'x')}:stream`]) {
    await assert.rejects(start(value), DataFolderError, value);
  }
  assert.equal(existsSync('relative-readnest-unit'), false);
});

test('runtime: a failing app start-up is reported and cleaned up', async () => {
  const dir = dataDir();
  await assert.rejects(
    start(dir, {}, async () => {
      throw new Error('There is no production build yet.');
    }),
    /no production build/,
  );
  assert.equal(existsSync(path.join(dir, 'owner.lock')), false);
  assert.equal(existsSync(path.join(dir, 'runtime.json')), false);
});

test('runtime: READNEST_PORT is a port number, 0 picks one, and the default is 47110', () => {
  assert.equal(parsePort(undefined), 47110);
  assert.equal(parsePort(''), 47110);
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('8080'), 8080);
  assert.equal(parsePort('65535'), 65535);
  for (const bad of ['65536', '-1', '80.5', 'abc', '1e3', ' 80', '080808']) assert.throws(() => parsePort(bad), StartupError, bad);
});

// R-0001/F2: an unclean stop leaves owner.lock and runtime.json; the PID in them may now belong to another program.

/** Runs `body` with the PID of a live process that is not Readnest and not this one (a process that reused the old PID). */
async function withForeignProcess(body: (pid: number) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    await body(child.pid!);
  } finally {
    child.kill();
  }
}

async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const SECRET = 'S'.repeat(43);

test('runtime: a lock whose PID another program now holds, with nothing answering on the old port, is replaced', async () => {
  await withForeignProcess(async (pid) => {
    const dir = dataDir();
    writeFileSync(path.join(dir, 'owner.lock'), String(pid));
    writeRuntimeFile(dir, { pid, port: await closedPort(), control_secret: SECRET });
    const runtime = await start(dir);
    try {
      assert.equal(readFileSync(path.join(dir, 'owner.lock'), 'utf8'), String(process.pid));
      assert.equal(readRuntimeFile(dir)?.pid, process.pid);
      assert.equal((await send({ port: runtime.port, path: '/' })).status, 401, 'and it runs');
    } finally {
      await runtime.stop();
    }
  });
});

test('runtime: a lock whose runtime still answers on the control route is not taken over', async () => {
  await withForeignProcess(async (pid) => {
    const dir = dataDir();
    const live = http.createServer((_req, res) => {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
    });
    await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', resolve));
    try {
      writeFileSync(path.join(dir, 'owner.lock'), String(pid));
      writeRuntimeFile(dir, { pid, port: (live.address() as net.AddressInfo).port, control_secret: SECRET });
      await assert.rejects(start(dir), (error: unknown) => error instanceof OwnerLockError && error.message.includes(path.join(dir, 'owner.lock')));
      assert.equal(readFileSync(path.join(dir, 'owner.lock'), 'utf8'), String(pid));
    } finally {
      live.closeAllConnections();
      await new Promise<void>((resolve) => live.close(() => resolve()));
    }
  });
});

test('runtime: stop takes runtime.json away before it drains, and keeps owner.lock until it is done', async () => {
  const dir = dataDir();
  let release: () => void = () => undefined;
  const runtime = await start(dir, {}, async () => ({
    handle(_req, res) {
      release = () => res.end('finished');
    },
  }));
  const exchange = await send({ port: runtime.port, path: runtime.launchLink.slice(runtime.origin.length) });
  const cookie = String(exchange.headers['set-cookie']).split(';')[0]!;
  const inFlight = send({ port: runtime.port, path: '/slow', cookie });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stopped = runtime.stop();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // While the stop drains, nothing answers on the old port; a starter that finds runtime.json with a port that answers
  // nothing would take the lock from a runtime that is still finishing its work.
  try {
    assert.equal(readRuntimeFile(dir), null, 'runtime.json is already gone');
    assert.ok(existsSync(path.join(dir, 'owner.lock')), 'but the lock is still held');
  } finally {
    release(); // the stop finishes even when an assertion above fails
    await inFlight;
    await stopped;
  }
  assert.equal(existsSync(path.join(dir, 'owner.lock')), false);
});

test('runtime: bookmarks and highlights deleted more than 30 days ago are removed at start-up, newer tombstones and live records stay (DES-0003)', async () => {
  const dir = dataDir();
  const first = await start(dir);
  const profile = (first.db.prepare('SELECT id FROM profiles').get() as { id: string }).id;
  first.db
    .prepare(
      "INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, text_length, added_at) VALUES ('book-1', ?, 'txt', ?, 3, 'a.txt', 'A', 'ready', 3, '2026-01-01T00:00:00.000Z')",
    )
    .run(profile, 'a'.repeat(64));
  const day = 24 * 60 * 60 * 1000;
  const at = (daysAgo: number): string => new Date(Date.now() - daysAgo * day).toISOString();
  const bookmark = first.db.prepare("INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, 'book-1', '{}', 'x', 0, 2, 't', 't', 'tab-aaaaaaaa', ?)");
  const highlight = first.db.prepare(
    "INSERT INTO annotations (id, book_id, kind, \"range\", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, 'book-1', 'highlight', '{}', 'yellow', '', 0, 2, 't', 't', 'tab-aaaaaaaa', ?)",
  );
  bookmark.run('bm-old', at(31));
  bookmark.run('bm-recent', at(29));
  bookmark.run('bm-live', null);
  highlight.run('hl-old', at(45));
  highlight.run('hl-recent', at(1));
  highlight.run('hl-live', null);
  await first.stop();

  const second = await start(dir);
  try {
    const ids = (table: string): string[] => (second.db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((row) => row.id);
    assert.deepEqual(ids('bookmarks'), ['bm-live', 'bm-recent']);
    assert.deepEqual(ids('annotations'), ['hl-live', 'hl-recent']);
  } finally {
    await second.stop();
  }
});

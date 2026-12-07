// Shared helper for the black-box acceptance tests (DES-0001, "Verification and acceptance evidence").
//
// It starts `node web/server.ts --no-open` from the repository root on a fresh temporary data folder with
// READNEST_PORT=0, reads the two stdout lines, and drives HTTP with explicit Host, Origin and Cookie headers.
// It needs a production build (`npm --prefix web run build`) and knows nothing about the server's internals.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const WEB_DIR = path.join(REPO_ROOT, 'web');
export const FIXTURE_DIR = path.join(WEB_DIR, 'tests', 'fixtures', 'txt');

export const RUNNING_LINE = /^Readnest is running at http:\/\/127\.0\.0\.1:(\d+)\/$/;
export const LAUNCH_LINE = /^Launch link \(works once\): http:\/\/127\.0\.0\.1:(\d+)\/launch\/([A-Za-z0-9_-]{43})$/;
export const START_ERROR_PREFIX = 'Readnest could not start:';

const STARTUP_TIMEOUT_MS = 30_000;

export function makeDataDir() {
  return mkdtempSync(path.join(tmpdir(), 'readnest-acc-'));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // A leftover temporary folder must not fail a test that already passed or failed on its own.
  }
}

function runtimeEnv(dataDir, env) {
  return { ...process.env, READNEST_PORT: '0', READNEST_DATA_DIR: dataDir, ...env };
}

function collect(stream, sink) {
  let buffered = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffered += chunk;
    let at;
    while ((at = buffered.indexOf('\n')) >= 0) {
      sink(buffered.slice(0, at).replace(/\r$/, ''));
      buffered = buffered.slice(at + 1);
    }
  });
  stream.on('end', () => {
    if (buffered) sink(buffered.replace(/\r$/, ''));
  });
}

function exited(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
    else child.once('exit', (code) => resolve(code));
  });
}

/**
 * Starts the runtime and waits for its two stdout lines. Rejects with the captured output when the
 * process exits first or no line pair appears in time. Always stop() what it returns.
 */
export async function startRuntime({ dataDir = makeDataDir(), env = {}, args = ['--no-open'] } = {}) {
  const child = spawn(process.execPath, ['web/server.ts', ...args], {
    cwd: REPO_ROOT,
    env: runtimeEnv(dataDir, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stdout = [];
  const stderr = [];
  collect(child.stdout, (line) => stdout.push(line));
  collect(child.stderr, (line) => stderr.push(line));
  const output = () => `stdout:\n${stdout.join('\n')}\nstderr:\n${stderr.join('\n')}`;
  const exit = exited(child);

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no launch link within ${STARTUP_TIMEOUT_MS} ms\n${output()}`)), STARTUP_TIMEOUT_MS);
    const poll = setInterval(() => {
      const running = stdout.map((l) => RUNNING_LINE.exec(l)).find(Boolean);
      const launch = stdout.map((l) => LAUNCH_LINE.exec(l)).find(Boolean);
      if (running && launch) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve({ running, launch });
      }
    }, 25);
    exit.then((code) => {
      clearTimeout(timer);
      clearInterval(poll);
      reject(new Error(`the runtime exited with code ${code} before it was ready\n${output()}`));
    });
  });

  let found;
  try {
    found = await ready;
  } catch (error) {
    child.kill();
    removeDir(dataDir);
    throw error;
  }
  const port = Number(found.running[1]);
  return {
    child,
    dataDir,
    port,
    host: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    launchPort: Number(found.launch[1]),
    launchToken: found.launch[2],
    stdout,
    output,
    async stop({ keepData = false } = {}) {
      child.kill();
      await exit;
      if (!keepData) removeDir(dataDir);
    },
  };
}

/** Runs the runtime expecting it to refuse to start. Resolves with its exit code and output. */
export async function runExpectingExit({ dataDir, env = {}, args = ['--no-open'] }) {
  const child = spawn(process.execPath, ['web/server.ts', ...args], {
    cwd: REPO_ROOT,
    env: runtimeEnv(dataDir, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = [];
  collect(child.stdout, (line) => lines.push(line));
  collect(child.stderr, (line) => lines.push(line));
  const timer = setTimeout(() => child.kill(), STARTUP_TIMEOUT_MS);
  const code = await exited(child);
  clearTimeout(timer);
  return { code, lines, text: lines.join('\n') };
}

/** Runs `node scripts/open.ts` in web/ (what `npm run open` runs) against a data folder. */
export async function runOpen(dataDir, { args = ['--no-open'], env = {} } = {}) {
  const child = spawn(process.execPath, ['scripts/open.ts', ...args], {
    cwd: WEB_DIR,
    env: runtimeEnv(dataDir, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = [];
  collect(child.stdout, (line) => lines.push(line));
  collect(child.stderr, (line) => lines.push(line));
  const timer = setTimeout(() => child.kill(), STARTUP_TIMEOUT_MS);
  const code = await exited(child);
  clearTimeout(timer);
  const launch = lines.map((l) => LAUNCH_LINE.exec(l)).find(Boolean);
  return { code, lines, text: lines.join('\n'), launchPort: launch ? Number(launch[1]) : null, launchToken: launch ? launch[2] : null };
}

/** Starts a runtime, runs the body, and always stops it and removes its data folder. */
export async function withRuntime(body, options) {
  const rt = await startRuntime(options);
  try {
    return await body(rt);
  } finally {
    await rt.stop();
  }
}

/**
 * One HTTP request with explicit headers. Host defaults to the runtime's own address; pass `host: null`
 * to leave Node's default. Never follows redirects. `cookie` is a raw Cookie header value.
 */
export function request(rt, { method = 'GET', path: urlPath = '/', host = rt.host, origin, cookie, headers = {}, body } = {}) {
  const sent = { ...headers };
  if (host !== null) sent.Host = host;
  if (origin !== undefined) sent.Origin = origin;
  if (cookie !== undefined) sent.Cookie = cookie;
  if (body !== undefined && sent['Content-Length'] === undefined) sent['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: rt.port, method, path: urlPath, headers: sent, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json() {
            return JSON.parse(text);
          },
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(20_000, () => req.destroy(new Error(`request timed out: ${method} ${urlPath}`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** The `readnest_session=…` pair from a Set-Cookie header, or null. */
export function sessionCookie(response) {
  const raw = response.headers['set-cookie'] ?? [];
  const header = raw.find((value) => value.startsWith('readnest_session='));
  return header ? header.split(';')[0] : null;
}

/** Follows a launch token once and returns the response. */
export function followLaunch(rt, token, options = {}) {
  return request(rt, { path: `/launch/${token}`, ...options });
}

/** Follows the runtime's own launch link and returns the Cookie header value of the new session. */
export async function signIn(rt, token = rt.launchToken) {
  const response = await followLaunch(rt, token);
  const cookie = sessionCookie(response);
  if (response.status !== 303 || !cookie) {
    throw new Error(`the launch link did not sign in: ${response.status} ${response.text.slice(0, 200)}\n${rt.output()}`);
  }
  return cookie;
}

/** Reads runtime.json from the data folder, where the runtime leaves its control secret (DES-0001, gate rule 5). */
export function readRuntimeFile(dataDir) {
  return JSON.parse(readFileSync(path.join(dataDir, 'runtime.json'), 'utf8'));
}

/** Writes raw bytes to the port and returns the status line and header block of the first reply. */
export function rawExchange(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let received = '';
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding('latin1');
    socket.setTimeout(15_000, () => finish({ statusLine: null, head: received }));
    socket.on('connect', () => socket.write(text));
    socket.on('data', (chunk) => {
      received += chunk;
      const end = received.indexOf('\r\n\r\n');
      if (end >= 0) finish({ statusLine: received.slice(0, received.indexOf('\r\n')), head: received.slice(0, end) });
    });
    socket.on('close', () => finish({ statusLine: received ? received.slice(0, received.indexOf('\r\n')) : null, head: received }));
    socket.on('error', reject);
  });
}

/** True when a TCP connection to host:port succeeds within the timeout. */
export function canConnect(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

/** Polls `check` until it returns a truthy value or the time runs out. */
export async function waitFor(check, { timeoutMs = 30_000, intervalMs = 100, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// AC-001-2 (docs/SECURITY.md, LOC-04 / D-025): a foreign Host is refused; a state-changing request with a missing
// or foreign Origin is refused; every request without a valid session, reads included, gets 401 session_expired
// with the `npm run open` guidance; no client-supplied path or ID selects a storage location.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  START_ERROR_PREFIX,
  makeDataDir,
  rawExchange,
  readRuntimeFile,
  removeDir,
  request,
  runExpectingExit,
  signIn,
  waitFor,
  withRuntime,
} from './helpers/runtime.mjs';

const BOOK_ID = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const STATE_CHANGING = [
  { method: 'POST', path: '/api/imports', body: 'hello' },
  { method: 'PUT', path: `/api/books/${BOOK_ID}/progress`, body: '{}' },
  { method: 'PATCH', path: `/api/books/${BOOK_ID}`, body: '{}' },
  { method: 'DELETE', path: `/api/books/${BOOK_ID}` },
];

function errorOf(response) {
  const json = response.json();
  assert.equal(typeof json.error?.code, 'string', `an error body, got ${response.text.slice(0, 200)}`);
  return json;
}

test('AC-001-2 a request with a Host other than the app host is refused with host_refused', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const hosts = [
      `localhost:${rt.port}`,
      `127.0.0.1:${rt.port + 1}`,
      '127.0.0.1',
      `[::1]:${rt.port}`,
      `evil.example:${rt.port}`,
      'evil.example',
    ];
    for (const host of hosts) {
      for (const target of ['/api/books', '/launch/' + 'A'.repeat(43)]) {
        const response = await request(rt, { path: target, host, cookie });
        assert.equal(response.status, 403, `Host ${host} on ${target}`);
        assert.equal(errorOf(response).error.code, 'host_refused', `Host ${host} on ${target}`);
      }
      const page = await request(rt, { path: '/', host, cookie });
      assert.equal(page.status, 403, `Host ${host} on a page`);
      const asset = await request(rt, { path: '/_next/static/chunks/any.js', host, cookie });
      assert.equal(asset.status, 403, `Host ${host} on an asset`);
    }

    const noSession = await request(rt, { path: '/api/books', host: 'evil.example' });
    assert.equal(noSession.status, 403, 'the Host check comes before the session check');
    assert.equal(errorOf(noSession).error.code, 'host_refused');

    const writes = await request(rt, { method: 'POST', path: '/api/imports', host: 'evil.example', origin: rt.origin, cookie, body: 'x' });
    assert.equal(writes.status, 403, 'the Host check comes before the Origin check');
    assert.equal(errorOf(writes).error.code, 'host_refused');
  });
});

test('AC-001-2 a state-changing request with a missing or foreign Origin is refused with origin_refused', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const foreign = [
      undefined,
      'http://evil.example',
      `http://localhost:${rt.port}`,
      `http://127.0.0.1:${rt.port + 1}`,
      `https://127.0.0.1:${rt.port}`,
      `${rt.origin}/`,
      'null',
    ];
    for (const target of STATE_CHANGING) {
      for (const origin of foreign) {
        const response = await request(rt, { ...target, origin, cookie });
        assert.equal(response.status, 403, `${target.method} ${target.path} with Origin ${origin}`);
        assert.equal(errorOf(response).error.code, 'origin_refused', `${target.method} ${target.path} with Origin ${origin}`);
      }
    }

    const withoutSession = await request(rt, { method: 'POST', path: '/api/imports', body: 'x' });
    assert.equal(withoutSession.status, 403, 'the Origin check comes before the session check');
    assert.equal(errorOf(withoutSession).error.code, 'origin_refused');

    const accepted = await request(rt, {
      method: 'POST',
      path: '/api/imports',
      origin: rt.origin,
      cookie,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Filename': 'origin-check.txt' },
      body: 'Origin check\n',
    });
    assert.ok(![401, 403].includes(accepted.status), `the exact Origin passes the gate, got ${accepted.status}`);
  });
});

test('AC-001-2 a WebSocket upgrade with a missing or foreign Origin is refused', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const upgrade = (origin, withCookie) =>
      [
        'GET /_next/webpack-hmr HTTP/1.1',
        `Host: ${rt.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        ...(origin ? [`Origin: ${origin}`] : []),
        ...(withCookie ? [`Cookie: ${cookie}`] : []),
        '',
        '',
      ].join('\r\n');

    for (const origin of [undefined, 'http://evil.example', `http://localhost:${rt.port}`]) {
      const reply = await rawExchange(rt.port, upgrade(origin, true));
      assert.match(reply.statusLine ?? '', /^HTTP\/1\.1 403 /, `Origin ${origin}: ${reply.head}`);
    }
    const noSession = await rawExchange(rt.port, upgrade(rt.origin, false));
    assert.doesNotMatch(noSession.statusLine ?? '', / 101 /, 'no WebSocket without a session');
  });
});

test('AC-001-2 every request without a valid session, reads included, gets 401 session_expired with guidance', async () => {
  await withRuntime(async (rt) => {
    const apiReads = ['/api/books', `/api/books/${BOOK_ID}`, `/api/books/${BOOK_ID}/text`, `/api/books/${BOOK_ID}/progress`, `/api/imports/${BOOK_ID}`];
    const badCookies = [
      undefined,
      'readnest_session=',
      'readnest_session=garbage',
      `readnest_session=${randomBytes(32).toString('base64url')}`,
      `readnest_session=${rt.launchToken}`,
      'other=1',
    ];
    for (const cookie of badCookies) {
      for (const target of apiReads) {
        const response = await request(rt, { path: target, cookie });
        assert.equal(response.status, 401, `${target} with cookie ${cookie}`);
        const json = errorOf(response);
        assert.equal(json.error.code, 'session_expired');
        assert.match(json.error.message, /npm run open/);
        assert.ok(json.request_id, 'a request_id');
      }
      const page = await request(rt, { path: '/', cookie });
      assert.equal(page.status, 401, `a page with cookie ${cookie}`);
      assert.match(page.headers['content-type'] ?? '', /text\/html/);
      assert.match(page.text, /npm run open/);
    }
    for (const target of ['/_next/static/chunks/main.js', '/favicon.ico', '/anything/else']) {
      const response = await request(rt, { path: target });
      assert.equal(response.status, 401, `${target} without a session`);
    }
    const upload = await request(rt, {
      method: 'POST',
      path: '/api/imports',
      origin: rt.origin,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Filename': 'no-session.txt' },
      body: 'No session\n',
    });
    assert.equal(upload.status, 401, 'an upload without a session');
    assert.equal(errorOf(upload).error.code, 'session_expired');

    const cookie = await signIn(rt);
    const books = await request(rt, { path: '/api/books', cookie });
    assert.equal(books.status, 200, 'the same read passes with a session');
    assert.ok(Array.isArray(books.json().data));
  });
});

test('AC-001-2 the control route needs the control secret from runtime.json, not a session', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const runtimeFile = readRuntimeFile(rt.dataDir);
    assert.equal(runtimeFile.port, rt.port);
    assert.equal(typeof runtimeFile.pid, 'number');
    assert.equal(typeof runtimeFile.control_secret, 'string');

    for (const headers of [{}, { 'X-Readnest-Control': 'wrong-secret' }]) {
      for (const withCookie of [undefined, cookie]) {
        const refused = await request(rt, { method: 'POST', path: '/__control/launch-link', headers, cookie: withCookie });
        assert.ok([401, 403].includes(refused.status), `refused, got ${refused.status}`);
        assert.doesNotMatch(refused.text, /launch_link/);
      }
    }

    const allowed = await request(rt, {
      method: 'POST',
      path: '/__control/launch-link',
      headers: { 'X-Readnest-Control': runtimeFile.control_secret },
    });
    assert.equal(allowed.status, 200, 'no Origin and no session are needed with the secret');
    assert.match(allowed.json().data.launch_link, new RegExp(`^http://127\\.0\\.0\\.1:${rt.port}/launch/[A-Za-z0-9_-]{43}$`));

    const wrongHost = await request(rt, {
      method: 'POST',
      path: '/__control/launch-link',
      host: `localhost:${rt.port}`,
      headers: { 'X-Readnest-Control': runtimeFile.control_secret },
    });
    assert.equal(wrongHost.status, 403, 'the secret does not replace the Host check');
    assert.equal(errorOf(wrongHost).error.code, 'host_refused');
  });
});

test('AC-001-2 no client-supplied path or ID selects a storage location', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const hostileIds = [
      '..%2F..%2Fowner.lock',
      '..%5C..%5Cowner.lock',
      '%2e%2e%2f%2e%2e%2fowner.lock',
      'C%3A%5CWindows%5Cwin.ini',
      '%5C%5Clocalhost%5Cc%24%5Cwindows',
      'books',
      '..',
      `${BOOK_ID}%00`,
    ];
    for (const id of hostileIds) {
      for (const suffix of ['', '/text', '/progress']) {
        const response = await request(rt, { path: `/api/books/${id}${suffix}`, cookie });
        assert.ok([400, 404].includes(response.status), `/api/books/${id}${suffix} gave ${response.status}`);
        assert.ok(['invalid_request', 'not_found'].includes(errorOf(response).error.code));
      }
    }
    const unknown = await request(rt, { path: `/api/books/${BOOK_ID}/text`, cookie });
    assert.equal(unknown.status, 404, 'a well-formed unknown ID is simply not found');
    assert.equal(errorOf(unknown).error.code, 'not_found');

    const names = ['..\\..\\evil-escape.txt', '../../evil-escape2.txt', 'C:\\evil-escape3.txt', '\\\\localhost\\c$\\evil-escape4.txt', 'a'.repeat(300) + '.txt'];
    for (const name of names) {
      const response = await request(rt, {
        method: 'POST',
        path: '/api/imports',
        origin: rt.origin,
        cookie,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Filename': encodeURIComponent(name) },
        body: 'A file whose name tries to leave the library.\n',
      });
      assert.ok(response.status < 500, `${name} gave ${response.status}`);
      if (response.status === 202) {
        const importId = response.json().data.import_id;
        await waitFor(
          async () => {
            const status = await request(rt, { path: `/api/imports/${importId}`, cookie });
            return status.status === 200 && ['ready', 'failed', 'canceled'].includes(status.json().data.state);
          },
          { what: `import ${importId} to finish` },
        );
      }
    }

    const escaped = ['evil-escape.txt', 'evil-escape2.txt', 'evil-escape3.txt', 'evil-escape4.txt'];
    const outside = [rt.dataDir, path.dirname(rt.dataDir), path.dirname(path.dirname(rt.dataDir)), tmpdir(), 'C:\\'];
    for (const folder of outside) {
      for (const name of escaped) {
        assert.equal(existsSync(path.join(folder, name)), false, `${name} must not exist in ${folder}`);
      }
    }
    const inside = readdirSync(rt.dataDir, { recursive: true }).map(String);
    assert.deepEqual(inside.filter((entry) => /evil|^a{20}/i.test(path.basename(entry))), [], 'storage names come from internal IDs only');
  });
});

test('AC-001-2 a data folder that is not a plain local path is refused at start-up', async () => {
  const scratch = makeDataDir();
  try {
    const real = path.join(scratch, 'real');
    mkdirSync(path.join(real, 'inner'), { recursive: true });
    const link = path.join(scratch, 'link');
    symlinkSync(real, link, 'junction');

    const refused = [
      ['a UNC path', '\\\\localhost\\c$\\readnest-acc'],
      ['a long UNC path', '\\\\?\\UNC\\localhost\\c$\\readnest-acc'],
      ['a device path', '\\\\.\\C:\\readnest-acc'],
      ['a relative path', 'readnest-acc-relative'],
      // A `:` is an ordinary file-name character off Windows: the alternate data stream case is Windows-only (run on windows-latest).
      ...(process.platform === 'win32' ? [['an alternate data stream', path.join(scratch, 'plain') + ':stream']] : []),
      ['a junction', link],
      ['a folder below a junction', path.join(link, 'inner')],
    ];
    for (const [what, dataDir] of refused) {
      const result = await runExpectingExit({ dataDir });
      assert.equal(result.code, 1, `${what}: ${result.text}`);
      assert.ok(
        result.lines.some((line) => line.startsWith(START_ERROR_PREFIX)),
        `${what} prints a line starting "${START_ERROR_PREFIX}": ${result.text}`,
      );
      assert.ok(!result.lines.some((line) => line.startsWith('Readnest is running')), `${what} is not served`);
    }
  } finally {
    removeDir(scratch);
  }
});

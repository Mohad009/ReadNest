// Demo mode in one process with a stand-in for Next.js: no launch link, the two configured hosts, the edge secret, the
// automatic short session, 403 `demo_read_only` for writes, and a bounded session table.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError } from '../src/lib/contracts.ts';
import { DEMO_EDGE_HEADER, DEMO_PAGE_HEADER, type DemoSettings } from '../src/lib/local/demo.ts';
import { createAuthStore } from '../src/lib/local/auth.ts';
import { DEMO_SESSION_EXPIRED_PAGE } from '../src/lib/local/pages.ts';
import { StartupError, startRuntime, type App, type Runtime } from '../src/lib/local/runtime.ts';
import { send, sessionPair } from './helpers/http.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-demo-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const DEMO: DemoSettings = { appHost: 'demo.example.test', contentHost: 'books.example.test', edgeSecret: 'e'.repeat(40), scheme: 'https' };
const EDGE = { [DEMO_EDGE_HEADER]: DEMO.edgeSecret };
const fakeApp = async (): Promise<App> => ({
  handle(_req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h1>app</h1>');
  },
});

async function withDemo(body: (runtime: Runtime) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(scratch, 'data-'));
  const runtime = await startRuntime({ env: { PORT: '0', READNEST_DATA_DIR: dir }, createApp: fakeApp, demo: DEMO });
  try {
    await body(runtime);
  } finally {
    await runtime.stop();
  }
}

test('demo runtime: no launch link, public origin, no control route', async () => {
  await withDemo(async (runtime) => {
    assert.equal(runtime.demo, true);
    assert.equal(runtime.launchLink, '');
    assert.equal(runtime.origin, 'https://demo.example.test');
    assert.throws(() => runtime.issueLaunchLink());
    const launch = await send({ port: runtime.port, host: DEMO.appHost, path: '/launch/' + 'A'.repeat(43), headers: EDGE });
    assert.equal(launch.status, 404);
    const control = await send({ port: runtime.port, host: DEMO.appHost, method: 'POST', path: '/__control/launch-link', headers: EDGE });
    assert.equal(control.status, 403);
    assert.equal(control.json<ApiError>().error.code, 'demo_read_only');
  });
});

test('demo runtime: edge secret and hosts are enforced; / gives a short Secure session', async () => {
  await withDemo(async (runtime) => {
    const port = runtime.port;
    assert.equal((await send({ port, host: DEMO.appHost, path: '/' })).status, 403);
    assert.equal((await send({ port, host: '127.0.0.1:' + port, path: '/', headers: EDGE })).status, 403);
    const first = await send({ port, host: DEMO.appHost, path: '/', headers: EDGE });
    assert.equal(first.status, 303);
    const setCookie = String(first.headers['set-cookie']);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.doesNotMatch(setCookie, /Max-Age|Expires/); // the session slides on the server (T-0076)
    const cookie = sessionPair(first)!;
    const page = await send({ port, host: DEMO.appHost, path: '/', cookie, headers: EDGE });
    assert.equal(page.status, 200);
    const write = await send({ port, host: DEMO.appHost, method: 'POST', path: '/api/imports', cookie, origin: 'https://demo.example.test', headers: EDGE });
    assert.equal(write.status, 403);
    assert.equal(write.json<ApiError>().error.code, 'demo_read_only');
    const apiNoSession = await send({ port, host: DEMO.appHost, path: '/api/books', headers: EDGE });
    assert.equal(apiNoSession.status, 401);
  });
});

test('demo runtime: one address opens at most 20 new sessions a minute; another address still can; no address shares one count', async () => {
  await withDemo(async (runtime) => {
    const port = runtime.port;
    const visit = (address?: string) =>
      send({ port, host: DEMO.appHost, path: '/', headers: address === undefined ? EDGE : { ...EDGE, 'cf-connecting-ip': address } });
    for (let i = 0; i < 20; i += 1) assert.equal((await visit('203.0.113.9')).status, 303, `visit ${i + 1}`);
    const refused = await visit('203.0.113.9');
    assert.equal(refused.status, 429);
    assert.equal(refused.headers['retry-after'], '60');
    assert.equal(refused.headers['set-cookie'], undefined, 'no session is made');
    assert.match(refused.text, /Too many new visits/);
    assert.equal((await visit('198.51.100.4')).status, 303, 'another visitor is not affected');
    // A visitor with a session is not counted: the limit is on new sessions only.
    const first = await visit('198.51.100.5');
    const cookie = sessionPair(first)!;
    for (let i = 0; i < 25; i += 1) {
      const page = await send({ port, host: DEMO.appHost, path: '/', cookie, headers: { ...EDGE, 'cf-connecting-ip': '198.51.100.5' } });
      assert.equal(page.status, 200);
    }
    for (let i = 0; i < 20; i += 1) assert.equal((await visit()).status, 303, `no address ${i + 1}`);
    assert.equal((await visit()).status, 429, 'requests without the header are limited together (fail safe)');
    assert.equal((await visit('not-an-ip')).status, 429, 'an odd value counts with them');
  });
});

test('T-0099: on https the demo cookie is __Host- (Secure, Path=/, no Domain), and only that name is read', async () => {
  await withDemo(async (runtime) => {
    const port = runtime.port;
    const first = await send({ port, host: DEMO.appHost, path: '/', headers: EDGE });
    const setCookie = String(first.headers['set-cookie']);
    assert.match(setCookie, /^__Host-readnest_session=[^;]+; /, 'the __Host- name');
    assert.match(setCookie, /; Secure;/);
    assert.match(setCookie, /; Path=\/(;|$)/);
    assert.doesNotMatch(setCookie, /Domain=/i, 'no Domain, as __Host- requires');
    const token = sessionPair(first)!.split('=')[1]!;
    const asks = (cookie: string) => send({ port, host: DEMO.appHost, path: '/api/books', cookie, headers: EDGE });
    assert.equal((await asks(`__Host-readnest_session=${token}`)).status, 200);
    // A cookie set for the whole domain by a script on the content host would have the plain name: it is not read.
    assert.equal((await asks(`readnest_session=${token}`)).status, 401, 'the plain name is ignored in the demo');
    assert.equal(
      (await send({ port, host: DEMO.appHost, method: 'POST', path: '/api/books/3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b/open', cookie: `readnest_session=${token}`, origin: 'https://demo.example.test', headers: EDGE })).status,
      401,
      'nor by the open route',
    );
    // A planted plain cookie beside the real one changes nothing: the visitor's own session is the one used.
    assert.equal((await asks(`readnest_session=${'x'.repeat(43)}; __Host-readnest_session=${token}`)).status, 200);
  });
});

test('T-0099: outside the demo the cookie keeps its name and attributes, and a __Host- copy is not read', async () => {
  const dir = mkdtempSync(path.join(scratch, 'data-'));
  const runtime = await startRuntime({ env: { PORT: '0', READNEST_DATA_DIR: dir }, createApp: fakeApp });
  try {
    const port = runtime.port;
    const host = `127.0.0.1:${port}`;
    const launched = await send({ port, host, path: new URL(runtime.launchLink).pathname });
    const setCookie = String(launched.headers['set-cookie']);
    assert.match(setCookie, /^readnest_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/, setCookie);
    const token = sessionPair(launched)!.split('=')[1]!;
    assert.equal((await send({ port, host, path: '/api/books', cookie: `readnest_session=${token}` })).status, 200);
    assert.equal((await send({ port, host, path: '/api/books', cookie: `__Host-readnest_session=${token}` })).status, 401);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T-0068: a repeated edge header is refused, whatever its values (an edge rule that adds instead of sets)', async () => {
  await withDemo(async (runtime) => {
    const port = runtime.port;
    const secret = DEMO.edgeSecret;
    for (const value of [[secret, secret], ['visitor-sent', secret], [secret, 'visitor-sent'], ['', secret], `visitor-sent, ${secret}`, `${secret},${secret}`]) {
      const reply = await send({ port, host: DEMO.appHost, path: '/', headers: { [DEMO_EDGE_HEADER]: value } });
      assert.equal(reply.status, 403, `edge header ${JSON.stringify(value).replaceAll(secret, '<secret>')}`);
      assert.equal(reply.headers['set-cookie'], undefined, 'no session is made');
    }
    assert.equal((await send({ port, host: DEMO.appHost, path: '/', headers: { [DEMO_EDGE_HEADER]: [secret] } })).status, 303, 'the secret sent once still passes');
  });
});

test('demo runtime: the content host serves only /r/ and carries the app as frame ancestor', async () => {
  await withDemo(async (runtime) => {
    const refused = await send({ port: runtime.port, host: DEMO.contentHost, path: '/', headers: EDGE });
    assert.equal(refused.status, 403);
    assert.match(String(refused.headers['content-security-policy']), /frame-ancestors https:\/\/demo\.example\.test/);
    const noEdge = await send({ port: runtime.port, host: DEMO.contentHost, path: '/r/x/', headers: {} });
    assert.equal(noEdge.status, 403);
  });
});

test('demo runtime: the session table stays bounded', async () => {
  await withDemo(async (runtime) => {
    const count = () => (runtime.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
    for (let i = 0; i < 5; i += 1) await send({ port: runtime.port, host: DEMO.appHost, path: '/', headers: EDGE });
    assert.equal(count(), 5);
    // Each session is made a second after the last, so their expiries differ and the order is certain (no ties broken by id).
    let clock = Date.now();
    const auth = createAuthStore(runtime.db, () => clock);
    runtime.db.prepare('DELETE FROM sessions').run();
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      clock += 1000;
      made.push(auth.issueDemoSession(60_000, 3));
    }
    assert.equal(count(), 3);
    assert.deepEqual(made.map((token) => auth.isSessionValid(token)), [false, false, true, true, true], 'the two oldest went, the three newest stayed');
  });
});

test('demo runtime: an expired demo session stops working and a deep link comes back to itself', async () => {
  await withDemo(async (runtime) => {
    let clock = 1_800_000_000_000;
    const auth = createAuthStore(runtime.db, () => clock);
    const token = auth.issueDemoSession(1000, 10);
    assert.equal(auth.isSessionValid(token), true);
    clock += 1001;
    assert.equal(auth.isSessionValid(token), false);
    auth.issueDemoSession(1000, 10);
    assert.equal((runtime.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at <= ?').get(new Date(clock).toISOString()) as { n: number }).n, 0);
    const deep = await send({ port: runtime.port, host: DEMO.appHost, path: '/books/abc?x=1', headers: EDGE });
    assert.equal(deep.status, 303);
    assert.equal(deep.headers.location, '/books/abc?x=1', 'the query comes back too (T-0081)');
  });
});

test('demo runtime: bad settings stop the start with one line', async () => {
  const dir = mkdtempSync(path.join(scratch, 'data-'));
  await assert.rejects(
    startRuntime({ env: { PORT: '0', READNEST_DATA_DIR: dir, READNEST_DEMO: '1' }, createApp: fakeApp }),
    (error) => error instanceof StartupError && !error.message.includes('\n'),
  );
});

test('T-0078: a demo page refused for want of a session says to reload, not to run npm run open', async () => {
  await withDemo(async (runtime) => {
    const page = await send({ port: runtime.port, host: DEMO.appHost, method: 'HEAD', path: '/library', headers: EDGE });
    assert.equal(page.status, 401);
    // HEAD sends no body, so the page is told apart by its length (the local page is longer).
    assert.equal(Number(page.headers['content-length']), Buffer.byteLength(DEMO_SESSION_EXPIRED_PAGE));
    assert.match(DEMO_SESSION_EXPIRED_PAGE, /reload the page/);
    assert.doesNotMatch(DEMO_SESSION_EXPIRED_PAGE, /npm run open|terminal/);
    const get = await send({ port: runtime.port, host: DEMO.appHost, path: '/library', headers: { ...EDGE, cookie: '__Host-readnest_session=' + 'A'.repeat(43) } });
    assert.equal(get.status, 303, 'a GET with a dead cookie (the demo name) gets a new session instead');
  });
});

test('T-0079: only the runtime marks a page as the demo\'s: app-host requests in demo mode, never a client\'s copy, never outside the demo', async () => {
  const seen: (string | undefined)[] = [];
  const recordingApp = async (): Promise<App> => ({
    handle(req, res) {
      seen.push(req.headers[DEMO_PAGE_HEADER] as string | undefined);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h1>app</h1>');
    },
  });
  const dir = mkdtempSync(path.join(scratch, 'data-'));
  const demo = await startRuntime({ env: { PORT: '0', READNEST_DATA_DIR: dir }, createApp: recordingApp, demo: DEMO });
  try {
    const cookie = sessionPair(await send({ port: demo.port, host: DEMO.appHost, path: '/', headers: EDGE }))!;
    await send({ port: demo.port, host: DEMO.appHost, path: '/', cookie, headers: { ...EDGE, [DEMO_PAGE_HEADER]: '0' } });
    assert.deepEqual(seen, ['1'], 'set by the runtime, whatever the client sent');
  } finally {
    await demo.stop();
  }
  seen.length = 0;
  const local = await startRuntime({ env: { READNEST_PORT: '0', READNEST_DATA_DIR: mkdtempSync(path.join(scratch, 'data-')) }, createApp: recordingApp });
  try {
    const token = local.launchLink.slice(local.launchLink.lastIndexOf('/') + 1);
    const cookie = sessionPair(await send({ port: local.port, path: `/launch/${token}` }))!;
    await send({ port: local.port, path: '/', cookie, headers: { [DEMO_PAGE_HEADER]: '1' } });
    assert.deepEqual(seen, [undefined], 'a client cannot turn demo mode on in the downloaded app');
  } finally {
    await local.stop();
  }
});

// AC-001-1 (docs/requirements/LOCAL.md, LOC-01/02): the runtime binds 127.0.0.1 only and prints a one-use launch
// link; following it sets the session cookie and lands in the library; the same link fails a second time;
// `npm run open` gives the running app a fresh one-use link without a restart.
import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import {
  LAUNCH_LINE,
  RUNNING_LINE,
  canConnect,
  followLaunch,
  makeDataDir,
  removeDir,
  request,
  runOpen,
  sessionCookie,
  withRuntime,
} from './helpers/runtime.mjs';

const SESSION_VALUE = /^readnest_session=[A-Za-z0-9_-]{43}$/;

function cookieAttributes(response) {
  const header = (response.headers['set-cookie'] ?? []).find((value) => value.startsWith('readnest_session='));
  assert.ok(header, 'a readnest_session Set-Cookie header');
  return header
    .split(';')
    .slice(1)
    .map((part) => part.trim().toLowerCase());
}

test('AC-001-1 startup prints the address and a launch link and listens on 127.0.0.1 only', async () => {
  await withRuntime(async (rt) => {
    const [first, second] = rt.stdout;
    assert.match(first, RUNNING_LINE, 'first stdout line');
    assert.match(second, LAUNCH_LINE, 'second stdout line');
    assert.ok(rt.port > 0, 'READNEST_PORT=0 picks a free port and the line shows the real one');
    assert.equal(rt.launchPort, rt.port, 'both lines show the same port');

    assert.equal(await canConnect('127.0.0.1', rt.port), true, 'reachable on 127.0.0.1');
    assert.equal(await canConnect('::1', rt.port), false, 'not reachable on the IPv6 loopback');
    const external = Object.values(networkInterfaces())
      .flat()
      .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal)
      .map((entry) => entry.address);
    for (const address of external) {
      assert.equal(await canConnect(address, rt.port), false, `not reachable on ${address}`);
    }
  });
});

test('AC-001-1 the launch link sets an HttpOnly SameSite=Strict session cookie and lands in the library', async () => {
  await withRuntime(async (rt) => {
    const response = await followLaunch(rt, rt.launchToken);
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, '/');
    assert.match(sessionCookie(response) ?? '', SESSION_VALUE, '32 random bytes as base64url');
    const attributes = cookieAttributes(response);
    assert.ok(attributes.includes('httponly'), 'HttpOnly');
    assert.ok(attributes.includes('samesite=strict'), 'SameSite=Strict');
    assert.ok(attributes.includes('path=/'), 'Path=/');
    assert.ok(attributes.includes('max-age=2592000'), 'Max-Age of 30 days');

    const library = await request(rt, { path: '/', cookie: sessionCookie(response) });
    assert.equal(library.status, 200);
    assert.match(library.headers['content-type'] ?? '', /text\/html/);
    assert.match(library.text, /Readnest/);
  });
});

test('AC-001-1 a used, unknown or malformed launch link is refused with guidance', async () => {
  await withRuntime(async (rt) => {
    const first = await followLaunch(rt, rt.launchToken);
    assert.equal(first.status, 303);

    for (const attempt of [1, 2]) {
      const again = await followLaunch(rt, rt.launchToken);
      assert.equal(again.status, 403, `use ${attempt + 1} of the same link`);
      assert.equal(sessionCookie(again), null, 'no session cookie for a used link');
      assert.match(again.text, /npm run open/, 'the page explains npm run open');
    }

    const unknown = await followLaunch(rt, 'A'.repeat(43));
    assert.equal(unknown.status, 403);
    assert.equal(sessionCookie(unknown), null);
    assert.match(unknown.text, /npm run open/);

    const malformed = await followLaunch(rt, 'not-a-token');
    assert.equal(malformed.status, 403);
    assert.equal(sessionCookie(malformed), null);
  });
});

test('AC-001-1 npm run open gives the running app a fresh one-use link without a restart', async () => {
  await withRuntime(async (rt) => {
    const pid = rt.child.pid;
    const opened = await runOpen(rt.dataDir);
    assert.equal(opened.code, 0, opened.text);
    assert.equal(opened.launchPort, rt.port, 'the link points at the running app');
    assert.match(opened.lines.find((line) => LAUNCH_LINE.test(line)) ?? '', LAUNCH_LINE);
    assert.notEqual(opened.launchToken, rt.launchToken, 'a fresh token');

    const fresh = await followLaunch(rt, opened.launchToken);
    assert.equal(fresh.status, 303);
    assert.equal(fresh.headers.location, '/');
    assert.match(sessionCookie(fresh) ?? '', SESSION_VALUE);
    const library = await request(rt, { path: '/', cookie: sessionCookie(fresh) });
    assert.equal(library.status, 200);

    const again = await followLaunch(rt, opened.launchToken);
    assert.equal(again.status, 403, 'the fresh link works once');

    assert.equal(rt.child.exitCode, null, 'the runtime is still running');
    assert.equal(rt.child.pid, pid, 'the runtime was not restarted');

    const second = await runOpen(rt.dataDir);
    assert.equal(second.code, 0, second.text);
    assert.notEqual(second.launchToken, opened.launchToken, 'every call issues a new token');
  });
});

test('AC-001-1 npm run open says so and exits 1 when no runtime is running', async () => {
  const dataDir = makeDataDir();
  try {
    const opened = await runOpen(dataDir);
    assert.equal(opened.code, 1, opened.text);
    assert.equal(opened.launchToken, null, 'no launch link is printed');
    assert.match(opened.text, /running/i, 'it says that no runtime is running');
  } finally {
    removeDir(dataDir);
  }
});

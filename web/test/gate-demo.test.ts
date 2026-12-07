import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ErrorCode } from '../src/lib/contracts.ts';
import { DemoConfigError, readDemoSettings, type DemoSettings } from '../src/lib/local/demo.ts';
import { decideGate, type GateDecision, type GateRequest } from '../src/lib/local/gate.ts';

const APP = 'demo.example.test';
const CONTENT = 'books.example.test';
const SECRET = 'x'.repeat(40);
const DEMO: DemoSettings = { appHost: APP, contentHost: CONTENT, edgeSecret: SECRET, scheme: 'https' };

type Row = { name: string; method?: string; url?: string; host?: string | undefined; edge?: string | undefined; upgrade?: boolean; session?: boolean; expect: GateDecision };
const refuse = (status: number, code: ErrorCode, json = true): GateDecision => ({ kind: 'refuse', status, code, json });

function decide(row: Row): GateDecision {
  const request: GateRequest = {
    method: row.method ?? 'GET',
    url: row.url ?? '/',
    host: 'host' in row ? row.host : APP,
    origin: undefined,
    upgrade: row.upgrade ?? false,
    edgeHeader: 'edge' in row ? row.edge : SECRET,
    hasSession: () => row.session ?? false,
  };
  return decideGate(request, 4711, DEMO);
}

const ROWS: Row[] = [
  { name: 'wrong host', host: 'evil.example.test', session: true, expect: refuse(403, 'host_refused') },
  { name: 'local app host is no longer accepted', host: '127.0.0.1:4711', session: true, expect: refuse(403, 'host_refused') },
  { name: 'missing host', host: undefined, session: true, expect: refuse(403, 'host_refused') },
  { name: 'missing edge header on the app host', edge: undefined, session: true, expect: refuse(403, 'host_refused') },
  { name: 'wrong edge header', edge: 'y'.repeat(40), session: true, expect: refuse(403, 'host_refused') },
  { name: 'missing edge header on the content host', host: CONTENT, url: '/r/abc/x', edge: undefined, expect: refuse(403, 'host_refused') },
  { name: 'no session, a deep link goes back to itself', url: '/library/books/1', expect: { kind: 'demo-session', location: '/library/books/1' } },
  { name: 'no session, protocol-relative path goes to /', url: '//evil.test/x', expect: { kind: 'demo-session', location: '/' } },
  { name: 'no session, backslash path goes to /', url: '/\\evil.test', expect: { kind: 'demo-session', location: '/' } },
  { name: 'no session, HEAD is not given a session', method: 'HEAD', url: '/library', expect: refuse(401, 'session_expired', false) },
  { name: 'no session, API path', url: '/api/books', expect: refuse(401, 'session_expired') },
  { name: 'auto-session on /', expect: { kind: 'demo-session', location: '/' } },
  { name: 'session on /', session: true, expect: { kind: 'pass' } },
  { name: 'session on an API read', url: '/api/books', session: true, expect: { kind: 'pass' } },
  { name: 'dot segment in an API path', url: '/api/%2e%2e/x', session: true, expect: refuse(400, 'invalid_request') },
  ...['POST', 'PUT', 'PATCH', 'DELETE'].flatMap((method): Row[] => [
    { name: `${method} on the app host`, method, url: '/api/books', session: true, expect: refuse(403, 'demo_read_only') },
    { name: `${method} without a session`, method, url: '/api/books', expect: refuse(403, 'demo_read_only') },
    { name: `${method} on the content host`, method, host: CONTENT, url: '/r/abc/x', expect: refuse(403, 'demo_read_only') },
  ]),
  { name: 'upgrade on the app host', upgrade: true, session: true, expect: refuse(403, 'host_refused') },
  { name: '/r/ on the app host', url: '/r/abc/x', session: true, expect: refuse(404, 'not_found') },
  { name: 'encoded /r/ on the app host', url: '/%72/abc', session: true, expect: refuse(404, 'not_found') },
  { name: '/r/ on the content host', host: CONTENT, url: '/r/abc/x', expect: { kind: 'content-grant', pathname: '/r/abc/x' } },
  { name: 'static asset on the content host', host: CONTENT, url: '/_next/static/a.js', expect: { kind: 'content-static', pathname: '/_next/static/a.js' } },
  { name: 'a page on the content host', host: CONTENT, url: '/', expect: refuse(403, 'host_refused') },
  { name: 'upgrade on the content host', host: CONTENT, url: '/r/abc/x', upgrade: true, expect: refuse(403, 'host_refused') },
  { name: '/launch/ refused even with a session', url: `/launch/${'A'.repeat(43)}`, session: true, expect: refuse(404, 'not_found') },
  { name: '/launch/ refused without a session', url: `/launch/${'A'.repeat(43)}`, expect: refuse(404, 'not_found') },
  { name: 'control route refused', method: 'POST', url: '/__control/launch-link', session: true, expect: refuse(403, 'demo_read_only') },
  { name: 'control route GET refused', url: '/__control/launch-link', session: true, expect: refuse(404, 'not_found') },
  { name: 'request target not in origin form', url: 'http://x/', session: true, expect: refuse(400, 'invalid_request') },
];

for (const row of ROWS) test(`demo gate: ${row.name}`, () => assert.deepEqual(decide(row), row.expect));

test('demo gate: with no demo settings the normal gate decides', () => {
  const request: GateRequest = { method: 'GET', url: '/', host: APP, origin: undefined, upgrade: false, hasSession: () => true };
  assert.deepEqual(decideGate(request, 4711, null), refuse(403, 'host_refused'));
});

const GOOD = { READNEST_DEMO: '1', READNEST_DEMO_APP_HOST: APP, READNEST_DEMO_CONTENT_HOST: CONTENT, READNEST_DEMO_EDGE_SECRET: SECRET };

test('demo settings: off by default and when 0', () => {
  assert.equal(readDemoSettings({}), null);
  assert.equal(readDemoSettings({ ...GOOD, READNEST_DEMO: '0' }), null);
});

test('demo settings: valid', () => assert.deepEqual(readDemoSettings(GOOD), DEMO));

const BAD: [string, Record<string, string | undefined>][] = [
  ['READNEST_DEMO not 1', { READNEST_DEMO: 'yes' }],
  ['missing app host', { READNEST_DEMO_APP_HOST: undefined }],
  ['app host with scheme', { READNEST_DEMO_APP_HOST: 'https://demo.example.test' }],
  ['app host with path', { READNEST_DEMO_APP_HOST: 'demo.example.test/x' }],
  ['app host uppercase', { READNEST_DEMO_APP_HOST: 'Demo.example.test' }],
  ['missing content host', { READNEST_DEMO_CONTENT_HOST: undefined }],
  ['bad scheme', { READNEST_DEMO_SCHEME: 'ftp' }],
  ['same hosts', { READNEST_DEMO_CONTENT_HOST: APP }],
  ['missing secret', { READNEST_DEMO_EDGE_SECRET: undefined }],
  ['short secret', { READNEST_DEMO_EDGE_SECRET: 'short' }],
  ['secret with a space', { READNEST_DEMO_EDGE_SECRET: `${'x'.repeat(40)} y` }],
];
for (const [name, change] of BAD) {
  test(`demo settings: refuse ${name}`, () => {
    assert.throws(() => readDemoSettings({ ...GOOD, ...change }), (error) => error instanceof DemoConfigError && !error.message.includes('\n') && !error.message.includes(SECRET));
  });
}

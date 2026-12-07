import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ErrorCode } from '../src/lib/contracts.ts';
import { DemoConfigError, readDemoSettings, type DemoSettings } from '../src/lib/local/demo.ts';
import { decideGate, type GateDecision, type GateRequest } from '../src/lib/local/gate.ts';

const APP = 'demo.example.test';
const CONTENT = 'books.example.test';
const SECRET = 'x'.repeat(40);
const ORIGIN = `https://${APP}`;
const BOOK = '0f8e2a1c-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const OPEN = `/api/books/${BOOK}/open`;
const DEMO: DemoSettings = { appHost: APP, contentHost: CONTENT, edgeSecret: SECRET, scheme: 'https' };

type Row = { name: string; method?: string; url?: string; host?: string | undefined; origin?: string; edge?: string | undefined; upgrade?: boolean; session?: boolean; expect: GateDecision };
const refuse = (status: number, code: ErrorCode, json = true): GateDecision => ({ kind: 'refuse', status, code, json });

function decide(row: Row): GateDecision {
  const request: GateRequest = {
    method: row.method ?? 'GET',
    url: row.url ?? '/',
    host: 'host' in row ? row.host : APP,
    origin: row.origin,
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
  { name: 'no session, a deep link keeps its query (T-0081)', url: '/?view=collection&id=abc', expect: { kind: 'demo-session', location: '/?view=collection&id=abc' } },
  { name: 'no session, the fragment is not part of it', url: '/books/1?q=x#top', expect: { kind: 'demo-session', location: '/books/1?q=x' } },
  { name: 'no session, an empty query is dropped', url: '/books/1?', expect: { kind: 'demo-session', location: '/books/1' } },
  { name: 'no session, a query with a control character is dropped', url: '/books/1?a=\u0001b', expect: { kind: 'demo-session', location: '/books/1' } },
  { name: 'no session, a query with a space is dropped', url: '/books/1?a= b', expect: { kind: 'demo-session', location: '/books/1' } },
  { name: 'no session, protocol-relative path with a query goes to /', url: '//evil.test/x?y=1', expect: { kind: 'demo-session', location: '/' } },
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
  // T-0080: reads other than GET, dot segments, and every spelling of the launch and control routes.
  { name: 'OPTIONS with a session', method: 'OPTIONS', session: true, expect: { kind: 'pass' } },
  { name: 'OPTIONS without a session, a page', method: 'OPTIONS', expect: refuse(401, 'session_expired', false) },
  { name: 'OPTIONS without a session, an API path', method: 'OPTIONS', url: '/api/books', expect: refuse(401, 'session_expired') },
  { name: 'HEAD with a session', method: 'HEAD', url: '/library', session: true, expect: { kind: 'pass' } },
  { name: 'HEAD under /r/ on the content host', method: 'HEAD', host: CONTENT, url: '/r/abc/x', expect: { kind: 'content-grant', pathname: '/r/abc/x' } },
  { name: 'HEAD of a static asset on the content host', method: 'HEAD', host: CONTENT, url: '/_next/static/a.js', expect: { kind: 'content-static', pathname: '/_next/static/a.js' } },
  ...['/api/books/../x', '/api/%2E%2E/x', '/api/.%2e/x', '/api/./books', '/api/%2e/books'].map((url): Row => ({ name: `dot segment ${url}`, url, session: true, expect: refuse(400, 'invalid_request') })),
  ...['/x/../r/abc', '/%2e%2e/r/abc', '/%72/abc/x'].map((url): Row => ({ name: `content route reached by ${url}`, url, session: true, expect: refuse(404, 'not_found') })),
  ...[
    '/launch',
    '/LAUNCH/' + 'A'.repeat(43),
    '/Launch/x',
    '/%6caunch/' + 'A'.repeat(43),
    '/%6C%61%75%6E%63%68',
    '/__control',
    '/__CONTROL/launch-link',
    '/%5f%5fcontrol/launch-link',
    '/__Control-x',
    '//launch/x',
    '/./launch/x',
    '/%2e/launch/x',
    '/x/../launch/x',
    '/./__control/launch-link',
    '/x/../__control/launch-link',
    '/x/%2e%2e/%5F%5FCONTROL/launch-link',
  ].flatMap((url): Row[] => [
    { name: `${url} with a session`, url, session: true, expect: refuse(404, 'not_found') },
    { name: `${url} without a session`, url, expect: refuse(404, 'not_found') },
  ]),
  { name: 'a page that only starts like launch passes', url: '/launches', session: true, expect: { kind: 'pass' } },
  // T-0076: opening an EPUB or PDF is the one change allowed, with the exact app Origin and a session.
  { name: 'open: app Origin and a session', method: 'POST', url: OPEN, origin: ORIGIN, session: true, expect: { kind: 'pass' } },
  { name: 'open: upper-case id (the route canonicalises it)', method: 'POST', url: `/api/books/${BOOK.toUpperCase()}/open`, origin: ORIGIN, session: true, expect: { kind: 'pass' } },
  { name: 'open: a query string is not part of the path', method: 'POST', url: `${OPEN}?x=1`, origin: ORIGIN, session: true, expect: { kind: 'pass' } },
  { name: 'open: no session', method: 'POST', url: OPEN, origin: ORIGIN, expect: refuse(401, 'session_expired') },
  { name: 'open: missing Origin', method: 'POST', url: OPEN, session: true, expect: refuse(403, 'origin_refused') },
  { name: 'open: wrong Origin', method: 'POST', url: OPEN, origin: 'https://evil.example.test', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'open: http Origin on an https demo', method: 'POST', url: OPEN, origin: `http://${APP}`, session: true, expect: refuse(403, 'origin_refused') },
  { name: 'open: content Origin', method: 'POST', url: OPEN, origin: `https://${CONTENT}`, session: true, expect: refuse(403, 'origin_refused') },
  { name: 'open: Origin "null"', method: 'POST', url: OPEN, origin: 'null', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'open: on the content host', method: 'POST', host: CONTENT, url: OPEN, origin: ORIGIN, session: true, expect: refuse(403, 'demo_read_only') },
  { name: 'open: without the edge header', method: 'POST', url: OPEN, origin: ORIGIN, edge: undefined, session: true, expect: refuse(403, 'host_refused') },
  ...['PUT', 'PATCH', 'DELETE'].map((method): Row => ({ name: `open: ${method}`, method, url: OPEN, origin: ORIGIN, session: true, expect: refuse(403, 'demo_read_only') })),
  ...[
    `/api/books/${BOOK}/progress`,
    `/api/books/${BOOK}/bookmarks`,
    `/api/books/${BOOK}`,
    '/api/imports',
    '/api/grants/abc',
    '/api/backups',
    `/api/books/${BOOK}/open/`,
    `/api/books/${BOOK}/open/x`,
    `/api/books/${BOOK}x/open`,
    '/api/books/1234/open',
    '/api/books/%2e%2e/open',
    `/api/books/${BOOK.replace(/-/g, '')}/open`,
    `/api/books/${BOOK}/%6fpen`,
    `/api//books/${BOOK}/open`,
    `/x/api/books/${BOOK}/open`,
  ].map((url): Row => ({ name: `POST ${url} with Origin and session`, method: 'POST', url, origin: ORIGIN, session: true, expect: refuse(403, 'demo_read_only') })),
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

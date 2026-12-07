import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ErrorCode } from '../src/lib/contracts.ts';
import { decideGate, hasDotSegment, isApiPath, isUnsafeSegment, pathnameOf, reachesContentRoute, sessionCookieValues, type GateDecision, type GateRequest } from '../src/lib/local/gate.ts';

const PORT = 4711;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TOKEN = 'A'.repeat(43);

type Row = {
  name: string;
  method?: string;
  url?: string | undefined;
  host?: string | undefined;
  origin?: string | undefined;
  upgrade?: boolean;
  session?: boolean;
  expect: GateDecision;
};

const refuse = (status: number, code: ErrorCode, json = true): GateDecision => ({ kind: 'refuse', status, code, json });
const PASS: GateDecision = { kind: 'pass' };
const CONTROL: GateDecision = { kind: 'control' };

function decide(row: Row): { decision: GateDecision; sessionAsked: number } {
  let sessionAsked = 0;
  const request: GateRequest = {
    method: row.method ?? 'GET',
    url: 'url' in row ? row.url : '/',
    host: 'host' in row ? row.host : HOST,
    origin: row.origin,
    upgrade: row.upgrade ?? false,
    hasSession: () => {
      sessionAsked += 1;
      return row.session ?? false;
    },
  };
  return { decision: decideGate(request, PORT), sessionAsked };
}

const CONTENT_HOST = `localhost:${PORT}`;
const grantPath = (pathname: string): GateDecision => ({ kind: 'content-grant', pathname });
const staticPath = (pathname: string): GateDecision => ({ kind: 'content-static', pathname });
const HOST_REFUSED = refuse(403, 'host_refused');

const WRONG_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT + 1}`, '127.0.0.1', `[::1]:${PORT}`, `evil.example:${PORT}`, 'evil.example', '', `127.0.0.1:${PORT} `, `127.0.0.1:0${PORT}`, undefined];
const WRONG_ORIGINS = [undefined, 'http://evil.example', `http://localhost:${PORT}`, `http://127.0.0.1:${PORT + 1}`, `https://127.0.0.1:${PORT}`, `${ORIGIN}/`, 'null', ''];

const ROWS: Row[] = [
  // Host: exactly 127.0.0.1:<port>, before every other check and on every route.
  ...WRONG_HOSTS.flatMap((host): Row[] => [
    { name: `Host ${JSON.stringify(host)} on a page with a session`, host, session: true, expect: refuse(403, 'host_refused') },
    { name: `Host ${JSON.stringify(host)} on the launch route`, host, url: `/launch/${TOKEN}`, expect: refuse(403, 'host_refused') },
    { name: `Host ${JSON.stringify(host)} on the control route`, host, method: 'POST', url: '/__control/launch-link', expect: refuse(403, 'host_refused') },
    { name: `Host ${JSON.stringify(host)} on a write with the right Origin`, host, method: 'POST', url: '/api/imports', origin: ORIGIN, session: true, expect: refuse(403, 'host_refused') },
    { name: `Host ${JSON.stringify(host)} on an upgrade`, host, upgrade: true, origin: ORIGIN, session: true, expect: refuse(403, 'host_refused') },
  ]),

  // Origin: exactly http://127.0.0.1:<port> for state-changing methods, before the session check.
  ...['POST', 'PUT', 'PATCH', 'DELETE'].flatMap((method): Row[] => [
    ...WRONG_ORIGINS.map((origin): Row => ({ name: `${method} with Origin ${JSON.stringify(origin)} and a session`, method, url: '/api/books/x', origin, session: true, expect: refuse(403, 'origin_refused') })),
    { name: `${method} with a missing Origin and no session is an Origin refusal first`, method, url: '/api/books/x', expect: refuse(403, 'origin_refused') },
    { name: `${method} with the exact Origin and no session`, method, url: '/api/books/x', origin: ORIGIN, expect: refuse(401, 'session_expired') },
    { name: `${method} with the exact Origin and a session`, method, url: '/api/books/x', origin: ORIGIN, session: true, expect: PASS },
  ]),
  { name: 'an unknown method needs the Origin as well', method: 'PROPFIND', url: '/api/books', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'GET with a foreign Origin is a read and passes with a session', origin: 'http://evil.example', session: true, expect: PASS },
  { name: 'HEAD needs no Origin', method: 'HEAD', session: true, expect: PASS },
  { name: 'OPTIONS needs no Origin', method: 'OPTIONS', session: true, expect: PASS },

  // Upgrades are checked for Origin whatever the method says, then for a session.
  { name: 'upgrade without Origin', upgrade: true, url: '/_next/webpack-hmr', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'upgrade with a foreign Origin', upgrade: true, url: '/_next/webpack-hmr', origin: 'http://evil.example', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'upgrade with localhost Origin', upgrade: true, url: '/_next/webpack-hmr', origin: `http://localhost:${PORT}`, session: true, expect: refuse(403, 'origin_refused') },
  { name: 'upgrade with the exact Origin and no session', upgrade: true, url: '/_next/webpack-hmr', origin: ORIGIN, expect: refuse(401, 'session_expired', false) },
  { name: 'upgrade with the exact Origin and a session', upgrade: true, url: '/_next/webpack-hmr', origin: ORIGIN, session: true, expect: PASS },
  { name: 'an upgrade cannot use the launch route', upgrade: true, url: `/launch/${TOKEN}`, origin: ORIGIN, expect: refuse(401, 'session_expired', false) },
  { name: 'an upgrade cannot use the control route', upgrade: true, method: 'POST', url: '/__control/launch-link', expect: refuse(403, 'origin_refused') },

  // Session: every other request, pages, assets and API reads alike.
  { name: 'a page without a session is a 401 page', url: '/', expect: refuse(401, 'session_expired', false) },
  { name: 'an asset without a session is a 401 page', url: '/_next/static/chunks/main.js', expect: refuse(401, 'session_expired', false) },
  { name: 'favicon without a session', url: '/favicon.ico', expect: refuse(401, 'session_expired', false) },
  { name: 'an API read without a session is 401 JSON', url: '/api/books', expect: refuse(401, 'session_expired') },
  { name: 'an API read with a query without a session', url: '/api/books?limit=5', expect: refuse(401, 'session_expired') },
  { name: 'book text without a session', url: '/api/books/3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b/text', expect: refuse(401, 'session_expired') },
  { name: 'a page with a session', url: '/', session: true, expect: PASS },
  { name: 'an asset with a session', url: '/_next/static/chunks/main.js', session: true, expect: PASS },
  { name: 'an API read with a session', url: '/api/books', session: true, expect: PASS },
  { name: 'HEAD without a session', method: 'HEAD', url: '/', expect: refuse(401, 'session_expired', false) },

  // The launch route: GET only, no session needed.
  { name: 'GET /launch/<token> needs no session', url: `/launch/${TOKEN}`, expect: { kind: 'launch', token: TOKEN } },
  { name: 'GET /launch/<token> with a session is still the launch route', url: `/launch/${TOKEN}`, session: true, expect: { kind: 'launch', token: TOKEN } },
  { name: 'the launch route ignores a query string', url: `/launch/${TOKEN}?x=1`, expect: { kind: 'launch', token: TOKEN } },
  { name: 'the launch route hands over a malformed token to be refused', url: '/launch/not-a-token', expect: { kind: 'launch', token: 'not-a-token' } },
  { name: 'the launch route with an empty token', url: '/launch/', expect: { kind: 'launch', token: '' } },
  { name: 'a longer launch path is handed over whole, to be refused', url: `/launch/${TOKEN}/more`, expect: { kind: 'launch', token: `${TOKEN}/more` } },
  { name: 'HEAD /launch/<token> never spends a token', method: 'HEAD', url: `/launch/${TOKEN}`, expect: refuse(401, 'session_expired', false) },
  { name: 'POST /launch/<token> without Origin', method: 'POST', url: `/launch/${TOKEN}`, expect: refuse(403, 'origin_refused') },
  { name: 'POST /launch/<token> with Origin and no session', method: 'POST', url: `/launch/${TOKEN}`, origin: ORIGIN, expect: refuse(401, 'session_expired', false) },
  { name: 'a doubled slash is not the launch route', url: `//launch/${TOKEN}`, expect: refuse(401, 'session_expired', false) },
  { name: 'the launch route is case-sensitive', url: `/Launch/${TOKEN}`, expect: refuse(401, 'session_expired', false) },
  { name: 'an encoded letter is not the launch route', url: `/%6Caunch/${TOKEN}`, expect: refuse(401, 'session_expired', false) },

  // The control route: no session and no Origin; the handler checks the secret.
  { name: 'POST /__control/launch-link with no Origin and no session', method: 'POST', url: '/__control/launch-link', expect: CONTROL },
  { name: 'POST /__control/launch-link with a session', method: 'POST', url: '/__control/launch-link', session: true, expect: CONTROL },
  { name: 'GET /__control/launch-link is still the control route (it answers 405)', url: '/__control/launch-link', expect: CONTROL },
  { name: 'another path below /__control/ needs a session', method: 'POST', url: '/__control/other', origin: ORIGIN, expect: refuse(401, 'session_expired') },
  { name: 'the control path with a trailing slash is not the control route', method: 'POST', url: '/__control/launch-link/', origin: ORIGIN, expect: refuse(401, 'session_expired') },

  // Dot segments below /api: Next.js would normalise them (a 308 redirect, or a different route), so an API path that
  // names one is refused here, after the session check, so a caller without a session learns nothing.
  ...['/api/books/..', '/api/books/.', '/api/books/%2e%2e', '/api/books/%2E%2E', '/api/books/.%2e', '/api/books/%2e', '/api/./books', '/api/books/../x', '/api/books/x/..?y=1', '/api/books/x/..#f', '/api/../', '/__control/other/..'].map(
    (url): Row => ({ name: `the dot segment in ${url} is refused with a session`, url, session: true, expect: refuse(400, 'invalid_request') }),
  ),
  { name: 'a dot segment in a write is refused after the Origin check', method: 'DELETE', url: '/api/books/..', origin: ORIGIN, session: true, expect: refuse(400, 'invalid_request') },
  { name: 'a dot segment in a write with a foreign Origin is an Origin refusal first', method: 'DELETE', url: '/api/books/..', origin: 'http://evil.example', session: true, expect: refuse(403, 'origin_refused') },
  { name: 'a dot segment without a session is a session refusal', url: '/api/books/..', expect: refuse(401, 'session_expired') },
  { name: 'a dot segment on a wrong Host is a Host refusal', url: '/api/books/..', host: 'evil.example', session: true, expect: refuse(403, 'host_refused') },
  { name: 'an upgrade with a dot segment is refused', upgrade: true, url: '/api/books/..', origin: ORIGIN, session: true, expect: refuse(400, 'invalid_request') },
  ...['/api/books/...', '/api/books/a..b', '/api/books/..%2F..%2Fowner.lock', '/api/books/%2e%2e%2f', '/api/books/%252e%252e', '/api/books/.x', '/api/books/%2e%zz', '/library/..', '/_next/static/../x.js'].map(
    (url): Row => ({ name: `${url} passes the gate (no dot segment below /api; the handlers validate IDs)`, url, session: true, expect: PASS }),
  ),

  // The content host (DES-0002, rule 2): GET and HEAD under /r/ and the build's static assets; everything else is host_refused.
  // It reads no cookie, so the session is never asked, and it needs no Origin.
  ...['GET', 'HEAD'].flatMap((method): Row[] => [
    { name: `${method} /r/<grant>/ on the content host`, method, host: CONTENT_HOST, url: `/r/${TOKEN}/`, expect: grantPath(`/r/${TOKEN}/`) },
    { name: `${method} /r/<grant>/ on the content host ignores a session`, method, host: CONTENT_HOST, url: `/r/${TOKEN}/`, session: true, expect: grantPath(`/r/${TOKEN}/`) },
    { name: `${method} a resource under a grant`, method, host: CONTENT_HOST, url: `/r/${TOKEN}/OEBPS/chapter-1.xhtml?x=1`, expect: grantPath(`/r/${TOKEN}/OEBPS/chapter-1.xhtml`) },
    { name: `${method} /r/ itself goes to the content server, which answers 404`, method, host: CONTENT_HOST, url: '/r/', expect: grantPath('/r/') },
    { name: `${method} a traversal under a grant goes to the content server, which answers 404`, method, host: CONTENT_HOST, url: `/r/${TOKEN}/../../library.sqlite`, expect: grantPath(`/r/${TOKEN}/../../library.sqlite`) },
    { name: `${method} a build asset`, method, host: CONTENT_HOST, url: '/_next/static/chunks/main.js', expect: staticPath('/_next/static/chunks/main.js') },
    { name: `${method} a build asset with a query`, method, host: CONTENT_HOST, url: '/_next/static/chunks/main.js?v=1', expect: staticPath('/_next/static/chunks/main.js') },
  ]),
  ...['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND'].flatMap((method): Row[] => [
    { name: `${method} /r/<grant>/ on the content host`, method, host: CONTENT_HOST, url: `/r/${TOKEN}/`, origin: `http://localhost:${PORT}`, session: true, expect: HOST_REFUSED },
    { name: `${method} a build asset on the content host`, method, host: CONTENT_HOST, url: '/_next/static/chunks/main.js', origin: ORIGIN, session: true, expect: HOST_REFUSED },
  ]),
  { name: 'an upgrade on the content host', upgrade: true, host: CONTENT_HOST, url: `/r/${TOKEN}/`, origin: `http://localhost:${PORT}`, expect: HOST_REFUSED },
  ...['/', '/books/x', '/api/books', '/api', '/launch/' + TOKEN, '/__control/launch-link', '/_next/image?url=x', '/_next/data/x.json', '/_next/static', '/r', '/R/x', '/rx/y', '//r/x', '/x/r/y', '/library'].map(
    (url): Row => ({ name: `GET ${url} on the content host is refused`, host: CONTENT_HOST, url, session: true, expect: HOST_REFUSED }),
  ),
  // A build-asset path with a dot segment, backslash or NUL is refused, plain or percent-encoded: Next.js would resolve or follow it.
  ...['/_next/static/../../package.json', '/_next/static/chunks/../x.js', '/_next/static/%2e%2e/x', '/_next/static/%2E/x', '/_next/static/a%2Fb', '/_next/static/a%5Cb', '/_next/static/a\\b', '/_next/static/a%00b', '/_next/static/%zz'].map(
    (url): Row => ({ name: `${url} is not a build asset path`, host: CONTENT_HOST, url, expect: HOST_REFUSED }),
  ),
  { name: 'an absolute-form target on the content host', host: CONTENT_HOST, url: 'http://evil.example/r/x/', expect: HOST_REFUSED },
  { name: 'a missing target on the content host', host: CONTENT_HOST, url: undefined, expect: HOST_REFUSED },

  // The app host never serves /r/ (rule 1), however the path is written and with or without a session.
  ...['/r', '/r/', `/r/${TOKEN}`, `/r/${TOKEN}/`, `/r/${TOKEN}/publication.json`, '/R/x', '/%72/x', '/%52/x', '/a/../r/x', '/./r/x', '//r/x', '/r/../r/x', '/a/%2e%2e/r', '/r?x=1'].flatMap((url): Row[] => [
    { name: `${url} on the app host with a session`, url, session: true, expect: refuse(404, 'not_found') },
    { name: `${url} on the app host without a session`, url, expect: refuse(404, 'not_found') },
  ]),
  { name: 'a write to /r/ on the app host', method: 'POST', url: `/r/${TOKEN}/`, origin: ORIGIN, session: true, expect: refuse(404, 'not_found') },
  ...['/rx', '/rx/y', '/library/r', '/_next/static/r/x.js', '/api/r', '/books/r', '/%72x', '/r%2Fx'].map(
    (url): Row => ({ name: `${url} on the app host is not a /r path`, url, session: true, expect: PASS }),
  ),

  // Request targets that are not in origin form.
  { name: 'an absolute-form target', url: 'http://evil.example/', session: true, expect: refuse(400, 'invalid_request') },
  { name: 'an asterisk target', method: 'OPTIONS', url: '*', session: true, expect: refuse(400, 'invalid_request') },
  { name: 'a missing target', url: undefined, session: true, expect: refuse(400, 'invalid_request') },
];

for (const row of ROWS) {
  test(`gate: ${row.name}`, () => {
    assert.deepEqual(decide(row).decision, row.expect);
  });
}

test('gate: the session is only looked up when it decides the outcome', () => {
  const asked = (row: Omit<Row, 'name' | 'expect'>) => decide({ name: '', expect: PASS, ...row }).sessionAsked;
  assert.equal(asked({ host: 'evil.example', session: true }), 0, 'refused Host');
  assert.equal(asked({ method: 'POST', session: true }), 0, 'refused Origin');
  assert.equal(asked({ url: `/launch/${TOKEN}` }), 0, 'launch route');
  assert.equal(asked({ method: 'POST', url: '/__control/launch-link' }), 0, 'control route');
  assert.equal(asked({ session: true }), 1, 'an ordinary page');
});

test('gate: the content host never asks for a session', () => {
  const asked = (row: Omit<Row, 'name' | 'expect'>) => decide({ name: '', expect: PASS, host: CONTENT_HOST, session: true, ...row }).sessionAsked;
  for (const url of [`/r/${TOKEN}/`, '/_next/static/a.js', '/', '/api/books']) assert.equal(asked({ url }), 0, url);
});

test('gate: reachesContentRoute resolves what Next.js would resolve', () => {
  for (const path of ['/r', '/r/', '/r/x', '/R/x', '/%72/x', '/a/../r/x', '/./r', '//r/x', '/r/../r']) assert.equal(reachesContentRoute(path), true, path);
  for (const path of ['/', '/rx', '/x/r', '/r/..', '/a/../x', '/%zz/r', '/_next/static/r']) assert.equal(reachesContentRoute(path), false, path);
});

test('gate: isUnsafeSegment names the segments a path must never carry', () => {
  for (const segment of ['.', '..', 'a/b', 'a\\b', 'a\u0000b']) assert.equal(isUnsafeSegment(segment), true, JSON.stringify(segment));
  for (const segment of ['', 'a', '...', '.a', 'a.b', '%2e', 'a b']) assert.equal(isUnsafeSegment(segment), false, JSON.stringify(segment));
});

test('gate: pathnameOf cuts the query and fragment and accepts only origin form', () => {
  assert.equal(pathnameOf('/a/b?x=1'), '/a/b');
  assert.equal(pathnameOf('/a#frag'), '/a');
  assert.equal(pathnameOf('/'), '/');
  assert.equal(pathnameOf('http://evil/'), null);
  assert.equal(pathnameOf('*'), null);
  assert.equal(pathnameOf(undefined), null);
});

test('gate: hasDotSegment finds a whole segment of . or .., plain or percent-encoded, and nothing longer', () => {
  for (const path of ['/..', '/.', '/a/../b', '/a/./b', '/a/%2e%2E/b', '/a/.%2e', '/a/%2E', '/a/..']) assert.equal(hasDotSegment(path), true, path);
  for (const path of ['/', '/a/b', '/a/.../b', '/a/..b', '/a/b..', '/a/.x', '/a/%2e%2e%2f', '/a/%252e', '/a/%zz', '/a/%2e%']) assert.equal(hasDotSegment(path), false, path);
});

test('gate: API paths get JSON, pages get HTML', () => {
  for (const path of ['/api', '/api/books', '/__control/launch-link']) assert.equal(isApiPath(path), true, path);
  for (const path of ['/', '/api2', '/apis/books', '/_next/static/a.js', '/library']) assert.equal(isApiPath(path), false, path);
});

test('gate: sessionCookieValues finds every readnest_session value and skips the rest', () => {
  assert.deepEqual(sessionCookieValues(undefined), []);
  assert.deepEqual(sessionCookieValues(''), []);
  assert.deepEqual(sessionCookieValues('other=1'), []);
  assert.deepEqual(sessionCookieValues('readnest_session='), ['']);
  assert.deepEqual(sessionCookieValues('a=b; readnest_session=abc; c=d'), ['abc']);
  assert.deepEqual(sessionCookieValues('readnest_session=one;readnest_session=two'), ['one', 'two']);
  assert.deepEqual(sessionCookieValues('xreadnest_session=no; readnest_sessionx=no; garbage'), []);
  assert.deepEqual(sessionCookieValues('readnest_session=a=b'), ['a=b']);
});

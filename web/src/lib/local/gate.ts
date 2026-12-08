// The gate (DES-0001, "Gate"; SECURITY.md, "Local runtime boundary"). It decides, from the request line and a few
// headers alone, whether a request may go on. server.ts asks it first, before Next.js handles anything, so every
// route below the gate, present and future, is covered. The decision is a pure function so a table can test it.
//
// Order: Host (DNS-rebinding defence), then Origin for requests that change state and for WebSocket upgrades, then
// the two routes that need no session, then the session for everything else, then the shape of API paths.
//
// Two hosts share the port (DES-0002, "Two hosts on one port"): 127.0.0.1:<port> is the app and never serves /r/...;
// localhost:<port> is the content origin, which serves only GET and HEAD under /r/<grant>/ and the build's static
// assets, reads no cookie, and refuses everything else with 403 `host_refused`.
import { SESSION_COOKIE_NAME, type ErrorCode } from '../contracts.ts';
import { secretsMatch } from './auth.ts';
import { DEMO_SECURE_COOKIE_NAME, type DemoSettings } from './demo.ts';

/** Methods that only read. Anything else must carry the exact Origin (DES-0001 lists POST, PUT, PATCH, DELETE). */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const LAUNCH_PREFIX = '/launch/';
export const CONTROL_LAUNCH_LINK_PATH = '/__control/launch-link';

export type GateRequest = {
  method: string;
  /** The request target as received (`req.url`). */
  url: string | undefined;
  host: string | undefined;
  origin: string | undefined;
  /** A WebSocket (or other) upgrade request. */
  upgrade: boolean;
  /** The `x-readnest-edge` header; read only in demo mode. */
  edgeHeader?: string | undefined;
  /** Asked only when the session decides the outcome, so refused requests cost no database read. */
  hasSession: () => boolean;
};

export type GateDecision =
  | { kind: 'refuse'; status: number; code: ErrorCode; json: boolean }
  | { kind: 'launch'; token: string }
  | { kind: 'control' }
  | { kind: 'pass' }
  /** Demo mode only: a visitor with no session asked for a page; the runtime issues a short-lived session and redirects to `location`. */
  | { kind: 'demo-session'; location: string }
  /** Content host: a GET or HEAD under /r/. The grant and the path are checked by the content server (DES-0002, rules 4 and 5). */
  | { kind: 'content-grant'; pathname: string }
  /** Content host: a path under /_next/static/ with no dot segment; the runtime serves it only if the build has that file. */
  | { kind: 'content-static'; pathname: string };

/** The path of a request target, or null when it is not in origin form (`/…`). Query and fragment are cut off. */
export function pathnameOf(url: string | undefined): string | null {
  if (typeof url !== 'string' || !url.startsWith('/')) return null;
  const end = url.search(/[?#]/);
  return end < 0 ? url : url.slice(0, end);
}

/** True for the paths whose clients expect JSON rather than a page. */
export function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/__control/');
}

/**
 * True when a path has a segment that means `.` or `..`, written plainly or percent-encoded (`%2e`, `.%2E`). Next.js
 * normalises such paths (a 308 redirect, or another route), so below /api they are refused rather than resolved.
 */
export function hasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((segment) => {
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === '.' || decoded === '..';
    } catch {
      return false; // Not valid percent-encoding, so not a dot segment either.
    }
  });
}

/** The content origin's prefix for read grants (DES-0002, rule 2). */
export const GRANT_PREFIX = '/r/';
export const STATIC_PREFIX = '/_next/static/';

/**
 * True when the path, however it is written, would reach the `/r` routes of the Next.js build: percent-encoded letters and
 * `.` or `..` segments are resolved the way Next.js resolves them, and the case is ignored. The app host never serves these
 * (DES-0002, rule 1): they exist for the content host.
 */
export function reachesContentRoute(pathname: string): boolean {
  return resolvedSegments(pathname)[0]?.toLowerCase() === 'r';
}

/** The segments a path names once decoded and with empty, `.` and `..` segments resolved, as a server that normalises it would. */
function resolvedSegments(pathname: string): string[] {
  const parts: string[] = [];
  for (const segment of pathname.split('/')) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Not valid percent-encoding: the segment stays as written.
    }
    if (decoded === '' || decoded === '.') continue;
    if (decoded === '..') parts.pop();
    else parts.push(decoded);
  }
  return parts;
}

/** True for a decoded segment that is, or contains, something a path must never name: `.`, `..`, a slash, a backslash or NUL. */
export function isUnsafeSegment(decoded: string): boolean {
  return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\u0000');
}

/** True when every segment of a build-asset path is plain: no dot segment, slash, backslash or NUL, plain or percent-encoded. */
function isPlainAssetPath(pathname: string): boolean {
  return pathname.split('/').every((segment) => {
    try {
      return !isUnsafeSegment(decodeURIComponent(segment));
    } catch {
      return false;
    }
  });
}

/** DES-0002, rule 2: the content origin serves GET and HEAD under /r/ and the build assets; everything else is `host_refused`. */
function decideContent(request: GateRequest, method: string, pathname: string | null): GateDecision {
  const refused: GateDecision = { kind: 'refuse', status: 403, code: 'host_refused', json: true };
  if (request.upgrade || pathname === null || (method !== 'GET' && method !== 'HEAD')) return refused;
  if (pathname.startsWith(GRANT_PREFIX)) return { kind: 'content-grant', pathname };
  if (pathname.startsWith(STATIC_PREFIX) && isPlainAssetPath(pathname)) return { kind: 'content-static', pathname };
  return refused;
}

/**
 * Where a new demo visitor goes back to: the page asked for with its query (T-0081, N1), if it is a plain absolute path on this
 * host; otherwise `/`. A query with a control character is dropped, the path kept.
 */
function demoLocation(pathname: string, url: string): string {
  if (pathname.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(pathname)) return '/';
  const rest = url.slice(pathname.length);
  const query = rest.startsWith('?') ? rest.split('#')[0] ?? '' : '';
  return query.length > 1 && !/[\u0000-\u001f\u007f\s]/.test(query) ? pathname + query : pathname;
}

/** The session cookie's name: `__Host-readnest_session` in a demo on https, else `readnest_session` (T-0099). */
export function sessionCookieName(demo: Pick<DemoSettings, 'scheme'> | null): string {
  return demo !== null && demo.scheme === 'https' ? DEMO_SECURE_COOKIE_NAME : SESSION_COOKIE_NAME;
}

/** The first segment a path names, decoded, with dot and empty segments resolved, in lower case (T-0080). */
const firstSegment = (pathname: string): string => resolvedSegments(pathname)[0]?.toLowerCase() ?? '';

/** `POST /api/books/<uuid>/open`, the demo's only allowed change (T-0076). The UUID is checked again by the route. */
const DEMO_OPEN_PATH = /^\/api\/books\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/open$/i;

/**
 * Demo mode (SECURITY.md, "Demo mode"): the two configured hosts replace 127.0.0.1/localhost, every request must carry the
 * edge secret, nothing may change but opening an EPUB or PDF (T-0076), and the launch and control routes do not exist.
 * Nobody launches a demo, so a visitor with no session who asks for a page is given one.
 */
function decideDemoGate(request: GateRequest, demo: DemoSettings): GateDecision {
  const method = request.method.toUpperCase();
  const pathname = pathnameOf(request.url);
  const onContent = request.host === demo.contentHost;
  if (!onContent && request.host !== demo.appHost) return { kind: 'refuse', status: 403, code: 'host_refused', json: true };
  if (typeof request.edgeHeader !== 'string' || !secretsMatch(request.edgeHeader, demo.edgeSecret)) {
    return { kind: 'refuse', status: 403, code: 'host_refused', json: true };
  }
  // The production app has no WebSocket endpoints, so a demo has no use for an upgrade either.
  if (request.upgrade) return { kind: 'refuse', status: 403, code: 'host_refused', json: true };
  if (!READ_METHODS.has(method)) {
    // The one change a visitor may ask for: opening an EPUB or PDF, which makes a read grant (T-0076). It needs the exact app
    // Origin, as every change does in normal mode, and a session; the grant lives in memory only and is bounded (grants.ts).
    if (onContent || method !== 'POST' || pathname === null || !DEMO_OPEN_PATH.test(pathname)) {
      return { kind: 'refuse', status: 403, code: 'demo_read_only', json: true };
    }
    if (request.origin !== `${demo.scheme}://${demo.appHost}`) return { kind: 'refuse', status: 403, code: 'origin_refused', json: true };
    return request.hasSession() ? { kind: 'pass' } : { kind: 'refuse', status: 401, code: 'session_expired', json: true };
  }
  if (onContent) return decideContent(request, method, pathname);

  if (pathname === null) return { kind: 'refuse', status: 400, code: 'invalid_request', json: true };
  if (reachesContentRoute(pathname)) return { kind: 'refuse', status: 404, code: 'not_found', json: true };
  // Every spelling, encoded or in capitals, so nothing that looks like these routes reaches Next.js in the demo (T-0080).
  const first = firstSegment(pathname);
  if (first === 'launch' || first.startsWith('__control')) return { kind: 'refuse', status: 404, code: 'not_found', json: true };
  if (!request.hasSession()) {
    if (method === 'GET' && !isApiPath(pathname)) return { kind: 'demo-session', location: demoLocation(pathname, request.url ?? pathname) };
    return { kind: 'refuse', status: 401, code: 'session_expired', json: isApiPath(pathname) };
  }
  if (isApiPath(pathname) && hasDotSegment(pathname)) return { kind: 'refuse', status: 400, code: 'invalid_request', json: true };
  return { kind: 'pass' };
}

export function decideGate(request: GateRequest, port: number, demo?: DemoSettings | null): GateDecision {
  if (demo) return decideDemoGate(request, demo);
  const method = request.method.toUpperCase();
  const pathname = pathnameOf(request.url);

  // 1. Host must be exactly the app host or the content host. The content host reads no cookie and never asks for a session.
  if (request.host === `localhost:${port}`) return decideContent(request, method, pathname);
  if (request.host !== `127.0.0.1:${port}`) return { kind: 'refuse', status: 403, code: 'host_refused', json: true };

  if (pathname === null) return { kind: 'refuse', status: 400, code: 'invalid_request', json: true };

  // The app host never serves /r/ (DES-0002, rule 1), whatever the session: those paths belong to the content host.
  if (reachesContentRoute(pathname)) return { kind: 'refuse', status: 404, code: 'not_found', json: true };

  const control = !request.upgrade && pathname === CONTROL_LAUNCH_LINK_PATH;

  // 2. Origin must be exactly the app origin for state-changing requests and upgrades. The control route is
  //    called by a CLI, which sends no Origin; its own secret protects it.
  if (!control && (request.upgrade || !READ_METHODS.has(method)) && request.origin !== `http://127.0.0.1:${port}`) {
    return { kind: 'refuse', status: 403, code: 'origin_refused', json: true };
  }

  // 3. The two routes that need no session.
  if (control) return { kind: 'control' };
  if (!request.upgrade && method === 'GET' && pathname.startsWith(LAUNCH_PREFIX)) {
    return { kind: 'launch', token: pathname.slice(LAUNCH_PREFIX.length) };
  }

  // 4. Everything else needs a valid, unexpired, unrevoked session.
  if (!request.hasSession()) {
    return { kind: 'refuse', status: 401, code: 'session_expired', json: isApiPath(pathname) };
  }

  // 5. An API path is canonical: no `.` or `..` segment, however it is written (DES-0001: no client-supplied path
  //    selects a location). After the session check, so a caller without a session learns nothing.
  if (isApiPath(pathname) && hasDotSegment(pathname)) return { kind: 'refuse', status: 400, code: 'invalid_request', json: true };
  return { kind: 'pass' };
}

/** Every value of the session cookie (`readnest_session`, or the name given) in a Cookie header, in order. Malformed pieces are skipped. */
export function sessionCookieValues(header: string | undefined, name: string = SESSION_COOKIE_NAME): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const piece of header.split(';')) {
    const at = piece.indexOf('=');
    if (at < 0) continue;
    if (piece.slice(0, at).trim() === name) values.push(piece.slice(at + 1).trim());
  }
  return values;
}

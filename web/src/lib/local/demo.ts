// Demo mode (DES "hosted demo"; SECURITY.md, "Demo mode"). Off unless READNEST_DEMO=1. This is the one place that reads and
// checks the four settings; a missing or malformed value stops the start with a one-line reason instead of a half-open demo.

export const DEMO_EDGE_HEADER = 'x-readnest-edge';
/** Set by the runtime, never by a client, on app-host requests it hands to Next.js in demo mode (T-0079). */
export const DEMO_PAGE_HEADER = 'x-readnest-demo-page';

export type DemoSettings = {
  /** Host header of the app origin, exactly as the edge forwards it (no scheme, no path). */
  appHost: string;
  /** Host header of the content origin; books are served only here (DES-0002). */
  contentHost: string;
  /** Value the edge adds in the `x-readnest-edge` header; a request without it is refused. */
  edgeSecret: string;
  /** `https` in every real demo; `http` exists only so the browser test can run the demo without a certificate (READNEST_DEMO_SCHEME=http). */
  scheme: 'http' | 'https';
};

const HOST_PATTERN = /^(?=.{1,253}(?::\d{1,5})?$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
export const MIN_EDGE_SECRET_LENGTH = 32;

export class DemoConfigError extends Error {}

/** The demo settings, or null when demo mode is off. Throws `DemoConfigError` (one-line message) when it is on but incomplete or malformed. */
export function readDemoSettings(env: Record<string, string | undefined>): DemoSettings | null {
  if (env.READNEST_DEMO === undefined || env.READNEST_DEMO === '' || env.READNEST_DEMO === '0') return null;
  if (env.READNEST_DEMO !== '1') throw new DemoConfigError('READNEST_DEMO must be 1 to turn demo mode on.');
  const appHost = env.READNEST_DEMO_APP_HOST;
  const contentHost = env.READNEST_DEMO_CONTENT_HOST;
  const edgeSecret = env.READNEST_DEMO_EDGE_SECRET;
  const scheme = env.READNEST_DEMO_SCHEME ?? 'https';
  if (scheme !== 'http' && scheme !== 'https') throw new DemoConfigError('READNEST_DEMO_SCHEME must be https (http is for tests only).');
  if (!appHost || !HOST_PATTERN.test(appHost)) throw new DemoConfigError('READNEST_DEMO_APP_HOST must be a lowercase host name such as app.example.com.');
  if (!contentHost || !HOST_PATTERN.test(contentHost)) throw new DemoConfigError('READNEST_DEMO_CONTENT_HOST must be a lowercase host name such as books.example.com.');
  if (appHost === contentHost) throw new DemoConfigError('READNEST_DEMO_APP_HOST and READNEST_DEMO_CONTENT_HOST must differ (two origins).');
  if (!edgeSecret || edgeSecret.length < MIN_EDGE_SECRET_LENGTH || /\s/.test(edgeSecret)) {
    throw new DemoConfigError(`READNEST_DEMO_EDGE_SECRET must be at least ${MIN_EDGE_SECRET_LENGTH} characters with no spaces.`);
  }
  return { appHost, contentHost, edgeSecret, scheme };
}

/** The header Cloudflare sets to the visitor's address on every request it forwards (it replaces any value a client sent). */
export const DEMO_CLIENT_ADDRESS_HEADER = 'cf-connecting-ip';
/** New demo sessions one address may open in a minute (owner, 7 December 2026: a client past the challenge must not evict everyone). */
export const DEMO_NEW_SESSIONS_PER_ADDRESS = 20;
export const DEMO_NEW_SESSION_WINDOW_MS = 60_000;
/** Addresses remembered at once; past this the oldest windows are forgotten first. */
export const DEMO_ADDRESSES_TRACKED = 10_000;

/**
 * The address a demo request counts against: the `cf-connecting-ip` value when it is one plain IPv4 or IPv6 address, else `''`.
 * Every demo request comes through Cloudflare, so the header can be trusted; when it is missing or odd (a repeated header, a
 * request that did not come through Cloudflare), all such requests share the one `''` bucket, so they are limited together
 * rather than not at all (fail safe).
 */
export function demoClientAddress(value: string | string[] | undefined): string {
  const text = (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
  return text.length <= 45 && /^[0-9a-fA-F.:]+$/.test(text) ? text.toLowerCase() : '';
}

export type NewSessionLimiter = {
  /** True if `address` may open one more demo session now; counts it. */
  allow(address: string): boolean;
  /** Addresses remembered (for tests). */
  size(): number;
};

/** A fixed-window count of new demo sessions per address, bounded in memory. */
export function createNewSessionLimiter({
  perWindow = DEMO_NEW_SESSIONS_PER_ADDRESS,
  windowMs = DEMO_NEW_SESSION_WINDOW_MS,
  maxTracked = DEMO_ADDRESSES_TRACKED,
  now = () => Date.now(),
}: { perWindow?: number; windowMs?: number; maxTracked?: number; now?: () => number } = {}): NewSessionLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    allow(address) {
      const at = now();
      const current = windows.get(address);
      if (current !== undefined && at - current.start < windowMs) {
        if (current.count >= perWindow) return false;
        current.count += 1;
        return true;
      }
      windows.delete(address);
      if (windows.size >= maxTracked) {
        for (const [key, window] of windows) if (at - window.start >= windowMs) windows.delete(key);
        // Still full: forget the oldest windows (a Map keeps insertion order, and a new window is always inserted last).
        for (const key of windows.keys()) {
          if (windows.size < maxTracked) break;
          windows.delete(key);
        }
      }
      windows.set(address, { start: at, count: 1 });
      return true;
    },
    size: () => windows.size,
  };
}

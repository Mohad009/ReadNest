// The content host's side of the runtime (DES-0002, "Two hosts on one port" rules 4 to 6 and 8; I10 and I11). The gate decides
// that a request is for `/r/<grant>/...`; this module checks the grant, looks the path up in the book's prepared resource
// table, and serves the file with the content origin's headers. It never joins a request path onto a file path: the file
// is named by a `file_key` from `book_resources`, or is the book's own `publication.json` or original.
//
//   /r/<grant>/                  the frame document: a page of the Next.js build, handed to Next.js by the runtime
//   /r/<grant>/publication.json  an EPUB's Readium manifest, its links relative to this URL
//   /r/<grant>/book.pdf          a PDF's original
//   /r/<grant>/<href>            an EPUB resource listed in book_resources, under the media type stored there
import { open, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DatabaseSync } from './database.ts';
import { GRANT_PREFIX, STATIC_PREFIX, isUnsafeSegment } from './gate.ts';
import type { ReadGrants } from './grants.ts';
import { sendApiError } from './pages.ts';
import { bookOriginal, preparedDir } from './storage.ts';

/** Who may frame the content origin. Demo mode sets the app's public origin; the runtime puts it back when it stops. */
let frameAncestor: string | null = null;
export function setFrameAncestor(origin: string | null): void {
  frameAncestor = origin;
}

/** The headers of every response from the content origin (DES-0002, rule 6). */
export function contentHeaders(port: number): Record<string, string> {
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self' 'unsafe-inline' blob:",
      "style-src 'self' 'unsafe-inline' blob:",
      "img-src 'self' blob: data:",
      "font-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "frame-src 'self' blob:",
      "worker-src 'self' blob:",
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors ${frameAncestor ?? `http://127.0.0.1:${port}`}`,
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

/** Sets the content headers on a response that is about to be written by this process (a refusal, a 404, a file). */
export function setContentHeaders(res: ServerResponse, port: number): void {
  for (const [name, value] of Object.entries(contentHeaders(port))) res.setHeader(name, value);
}

/**
 * Makes sure a response written by someone else (Next.js, for the frame page and the build assets) leaves with the content
 * headers, whatever that code sets: they are applied when the head is written, over anything it chose, and a header of the same
 * name passed to `writeHead` is dropped. The content origin sets no cookie (rule 2), so a Set-Cookie is dropped too.
 */
export function enforceContentHeaders(res: ServerResponse, port: number): void {
  const forced = contentHeaders(port);
  const forcedNames = new Set([...Object.keys(forced).map((name) => name.toLowerCase()), 'set-cookie']);
  const isForced = (name: unknown): boolean => forcedNames.has(String(name).toLowerCase());
  const original = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const without = (headers: unknown): unknown => {
    if (Array.isArray(headers)) {
      // Either [[name, value], ...] or the flat [name, value, name, value, ...].
      if (headers.every((item) => Array.isArray(item))) return headers.filter((pair) => !isForced((pair as unknown[])[0]));
      return headers.filter((_, index) => !isForced(headers[index - (index % 2)]));
    }
    if (headers !== null && typeof headers === 'object') return Object.fromEntries(Object.entries(headers).filter(([name]) => !isForced(name)));
    return headers;
  };
  res.writeHead = ((...args: unknown[]): ServerResponse => {
    res.removeHeader('Set-Cookie');
    for (const [name, value] of Object.entries(forced)) res.setHeader(name, value);
    return original(...args.map(without));
  }) as typeof res.writeHead;
}

/**
 * 404 `not_found`, the same envelope every time (DES-0002, rule 4: no detail says which check failed, so a deleted book, a closed
 * grant and a path that is not listed are told apart by nothing in the answer). It is the API's own error shape, as the gate's refusals
 * on this host already are, so a reader of the content host and of the API treats a refusal alike.
 */
export function sendNotFound(res: ServerResponse, port: number, head = false): void {
  setContentHeaders(res, port);
  sendApiError(res, 404, 'not_found', head);
}

/** A path under a grant: the grant, and the rest after `/r/<grant>/` (null when there is no slash after the grant). */
export function splitGrantPath(pathname: string): { grant: string; rest: string | null } {
  const tail = pathname.startsWith(GRANT_PREFIX) ? pathname.slice(GRANT_PREFIX.length) : pathname;
  const slash = tail.indexOf('/');
  return slash < 0 ? { grant: tail, rest: null } : { grant: tail.slice(0, slash), rest: tail.slice(slash + 1) };
}

/**
 * The lookup key of a resource path (DES-0002, rule 5): each segment is decoded, refused when it is `.` or `..` or holds a slash,
 * backslash or NUL once decoded, and written again the way `book_resources.href` is (encodeURIComponent per segment). A segment
 * that holds `%2e`, `%2f` or `%5c` as written is refused as well, since no stored href is written that way. Null means 404.
 */
export function resourceKey(rest: string): string | null {
  if (rest === '') return null;
  const encoded: string[] = [];
  for (const raw of rest.split('/')) {
    if (raw === '' || /%2e|%2f|%5c/i.test(raw)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (isUnsafeSegment(decoded)) return null;
    encoded.push(encodeURIComponent(decoded));
  }
  return encoded.join('/');
}

/**
 * True when `pathname` (already without dot segments, backslashes or NUL) names a file of the build's static output
 * (`.next/static`). The content host serves those public assets and nothing else outside /r/ (DES-0002, rule 8), so a path
 * the build has no file for is refused like any other.
 */
export async function isBuildAsset(staticDir: string, pathname: string): Promise<boolean> {
  if (!pathname.startsWith(STATIC_PREFIX)) return false;
  let segments: string[];
  try {
    segments = pathname.slice(STATIC_PREFIX.length).split('/').map(decodeURIComponent);
  } catch {
    return false;
  }
  if (segments.length === 0 || segments.some((segment) => segment === '' || isUnsafeSegment(segment))) return false;
  const file = path.join(staticDir, ...segments);
  if (!file.startsWith(staticDir + path.sep)) return false;
  return (await stat(file).catch(() => null))?.isFile() ?? false;
}

/** The frame page of the Next.js build for a grant, as the path Next.js routes (no trailing slash, no query). */
export const frameRoute = (grant: string): string => `${GRANT_PREFIX}${grant}`;

type ResourceRow = { file_key: string; media_type: string; byte_size: number };

/** Streams one file as a 200 with the content headers; any trouble opening it is a 404 (nothing else says why). */
async function sendFile(req: IncomingMessage, res: ServerResponse, port: number, file: string, type: string, expectedSize?: number): Promise<void> {
  const head = req.method === 'HEAD';
  const handle = await open(file, 'r').catch(() => null);
  if (handle === null) return sendNotFound(res, port, head);
  try {
    const stats = await handle.stat().catch(() => null);
    if (!stats || !stats.isFile() || (expectedSize !== undefined && stats.size !== expectedSize)) return sendNotFound(res, port, head);
    setContentHeaders(res, port);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stats.size });
    if (head) {
      res.end();
      return;
    }
    // A client that goes away mid-way only ends this response.
    await pipeline(handle.createReadStream({ autoClose: false }), res).catch(() => undefined);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type ContentRoute =
  /** The frame document: the caller hands this request to Next.js, whose route is `route`. */
  | { kind: 'frame'; route: string }
  /** The response has been written (a file or a 404). */
  | { kind: 'done' };

export type ContentServer = {
  /**
   * Answers a request under /r/ on the content host. The grant is rechecked (rule 4) and the path looked up (rule 5); the frame
   * document itself is not served here: `{kind: 'frame'}` tells the caller to hand it to Next.js.
   */
  serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<ContentRoute>;
};

export type ContentContext = {
  db: DatabaseSync;
  dataRoot: string;
  grants: ReadGrants;
  /** The bound port, known only once the server listens. */
  port: () => number;
};

export function createContentServer({ db, dataRoot, grants, port }: ContentContext): ContentServer {
  const resourceOf = db.prepare('SELECT file_key, media_type, byte_size FROM book_resources WHERE book_id = ? AND href = ?');
  return {
    async serve(req, res, pathname) {
      const { grant, rest } = splitGrantPath(pathname);
      const target = rest === null ? null : grants.resolve(grant);
      if (target === null || rest === null) {
        sendNotFound(res, port(), req.method === 'HEAD');
        return { kind: 'done' };
      }
      const { bookId, format } = target;
      if (rest === '') return { kind: 'frame', route: frameRoute(grant) };

      if (format === 'pdf') {
        if (rest === 'book.pdf') await sendFile(req, res, port(), bookOriginal(dataRoot, bookId), 'application/pdf');
        else sendNotFound(res, port(), req.method === 'HEAD');
      } else if (rest === 'publication.json') {
        await sendFile(req, res, port(), path.join(preparedDir(dataRoot, bookId), 'publication.json'), 'application/webpub+json; charset=utf-8');
      } else {
        const key = resourceKey(rest);
        const row = key === null ? undefined : (resourceOf.get(bookId, key) as ResourceRow | undefined);
        if (row) await sendFile(req, res, port(), path.join(preparedDir(dataRoot, bookId), 'r', row.file_key), row.media_type, row.byte_size);
        else sendNotFound(res, port(), req.method === 'HEAD');
      }
      return { kind: 'done' };
    },
  };
}

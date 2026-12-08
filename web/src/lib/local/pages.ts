// Responses written by the gate itself, before Next.js: the JSON error envelope and the two full-page
// explanations (session expired; launch link refused). The pages are plain HTML with inline styles, because
// without a session the app's own stylesheet and scripts under /_next/ cannot be served either.
import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { ApiError, ApiSuccess, ErrorCode } from '../contracts.ts';

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  host_refused: 'This request did not use the address Readnest runs at, so it was refused.',
  origin_refused: 'This request did not come from the Readnest page, so it was refused.',
  demo_read_only: 'This is the read-only demo, so nothing can be changed. Download Readnest to use your own books.',
  session_expired:
    'Your Readnest session has ended or was never started. Run npm run open in the web folder to get a new link; anything unsaved stays in this tab.',
  control_refused: 'This request needs the control secret that the running Readnest keeps in its data folder.',
  invalid_request: 'This request could not be understood.',
  not_found: 'Nothing here.',
  file_too_large: 'This file is larger than Readnest imports. A text file can be up to 32 MiB, an EPUB or PDF up to 100 MiB.',
  unsupported_format: 'Readnest imports EPUB, PDF and text (.txt) files.',
  not_utf8: 'This file is not UTF-8 text. Save it as UTF-8 and import it again.',
  binary_content: 'This file looks like a binary file, not plain text.',
  empty_file: 'This file has no text in it.',
  processing_timeout: 'Preparing this file took too long, so it was stopped. Retry it, or discard it.',
  processing_failed: 'Readnest could not prepare this file. Retry it, or discard it.',
  disk_full: 'There is not enough free disk space to import this file. Free some space and try again.',
  content_mismatch: 'The stored book file no longer matches what was imported, so it was not opened.',
  revision_conflict: 'The reading position was saved from somewhere else since this copy was read. Use the current one and save again.',
  operation_id_reused: 'That operation ID was already used for a different request.',
  invalid_locator: 'That reading position does not belong to this book.',
  drm_protected: 'This book is protected with DRM or encryption, so Readnest cannot open it. Readnest reads DRM-free books only.',
  encrypted_pdf: 'This PDF is encrypted or needs a password, so Readnest cannot open it.',
  corrupt_pdf: 'This PDF is damaged and cannot be opened.',
  invalid_archive: 'This EPUB is damaged or not a valid EPUB, so it cannot be opened.',
  unsupported_layout: 'This is a fixed-layout EPUB. Readnest reads reflowable EPUBs for now.',
  archive_too_large: 'This EPUB unpacks to more than Readnest allows (10,000 files, 512 MiB in all, 64 MiB for one file).',
  not_cancelable: 'This import has already finished, so it cannot be cancelled.',
  not_retryable: 'This import cannot be retried. Import the file again instead.',
  record_deleted: 'This was deleted, possibly in another tab, so it was not changed.',
  unsupported_annotation: 'Highlights and notes are not available for this kind of book yet.',
  limit_reached: 'Readnest keeps no more of these: 5,000 bookmarks and 5,000 highlights in a book, and 200 collections. Delete some to add more.',
  invalid_text: 'Titles, authors and collection names are plain text on one line: no line breaks or other control characters, and not longer than Readnest keeps.',
  name_taken: 'You already have a collection with that name. Names are the same whatever their capital letters.',
  invalid_cursor: 'That page marker belongs to a different list or was not made by Readnest. Start the list again from its first page.',
  book_busy: 'This book is still being imported. Cancel the import instead of deleting the book.',
  cleanup_failed: 'Readnest could not remove all of this book from this PC. Close any program that has its files open, then retry.',
  job_busy: 'A backup or restore is already in progress. Wait for it to finish, or cancel it, first.',
  backup_failed: 'Readnest could not make the backup. Make it again.',
  restore_busy: 'Finish or cancel the imports in progress first.',
  not_staged: 'This restore is not ready to replace the library. Start the restore again from the backup file.',
  restore_invalid: 'This file is not a Readnest backup, or the backup is damaged.',
  restore_incompatible: 'This backup was made by a newer version of Readnest. Update Readnest, then restore it.',
  restore_too_large: 'This backup is larger than Readnest can restore.',
  restore_failed: 'A book in this backup could not be prepared again, so nothing was restored.',
  restore_interrupted: 'Readnest stopped while restoring. Nothing was changed; start the restore again from the backup file.',
};

export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

export function messageFor(code: ErrorCode): string {
  return MESSAGES[code] ?? 'The request failed.';
}

/** The `{error:{code,message}, request_id}` envelope, shared by the gate's responses and the API routes. */
export function errorBody(code: ErrorCode): ApiError {
  return { error: { code, message: messageFor(code) }, request_id: randomUUID() };
}

/** The `{data, meta:{request_id}}` envelope; `meta` carries anything else a response reports, such as a page cursor. */
export function dataBody<T, M extends object = object>(data: T, meta?: M): ApiSuccess<T, M> {
  return { data, meta: { ...meta, request_id: randomUUID() } as ApiSuccess<T, M>['meta'] };
}

function send(res: ServerResponse, status: number, headers: Record<string, string | number>, body: string, head: boolean): void {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers, 'Content-Length': Buffer.byteLength(body) });
  res.end(head ? undefined : body);
}

export function sendJson(res: ServerResponse, status: number, payload: unknown, head = false): void {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify(payload), head);
}

export function sendApiError(res: ServerResponse, status: number, code: ErrorCode, head = false): void {
  sendJson(res, status, errorBody(code), head);
}

export function sendApiData<T>(res: ServerResponse, status: number, data: T): void {
  sendJson(res, status, dataBody(data));
}

const PAGE_STYLE = `
:root{color-scheme:light dark;--bg:#fafaf7;--fg:#1d2922;--muted:#566158;--surface:#fff;--border:#d7dcd3;--accent:#166534}
@media (prefers-color-scheme:dark){:root{--bg:#111814;--fg:#edf4ee;--muted:#acbbaf;--surface:#19231d;--border:#3e5145;--accent:#86efac}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:36rem;margin:0 auto;padding:4rem 1rem}
h1{font-size:1.5rem;margin:0 0 .75rem}
p{color:var(--muted);margin:.75rem 0}
code{display:inline-block;padding:.15rem .5rem;background:var(--surface);border:1px solid var(--border);border-radius:.375rem;color:var(--fg);font:1em ui-monospace,Consolas,monospace}
`;

function page(title: string, heading: string, paragraphs: string[]): string {
  const body = paragraphs.map((text) => `<p>${text}</p>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>${heading}</h1>
${body}
</main>
</body>
</html>
`;
}

export const SESSION_EXPIRED_PAGE = page('Readnest: session expired', 'Your Readnest session has ended', [
  'This browser is not signed in to Readnest, or its session has expired.',
  'To get back in, open a terminal in the <code>web</code> folder and run <code>npm run open</code>. It prints a new link that works once and opens it in your browser. You do not need to restart Readnest.',
  'Anything you had not saved yet stays in the tab you left open, and Readnest keeps trying to save it once you are back in.',
]);

/** The hosted demo's version (T-0078): no terminal, no launch link; the next page asked for opens a new session. */
export const DEMO_SESSION_EXPIRED_PAGE = page('Readnest demo: session ended', 'Your demo session has ended', [
  'Demo sessions end after a while without reading. <a href="/">Open the demo again</a> or reload the page to keep reading.',
]);

export const DEMO_TOO_MANY_SESSIONS_PAGE = page('Readnest demo: please wait', 'Too many new visits at once', [
  'The demo has just opened many visits from your address. Wait a minute, then <a href="/">open the demo again</a>.',
  'If this keeps happening, your browser may be refusing cookies: the demo needs one to keep your visit.',
]);

export const LAUNCH_REFUSED_PAGE = page('Readnest: launch link not accepted', 'This launch link cannot be used', [
  'Launch links work once and expire after 10 minutes, so this one was already used, has expired, or is not a link Readnest issued.',
  'To get a new one, open a terminal in the <code>web</code> folder and run <code>npm run open</code>. You do not need to restart Readnest.',
]);

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export function sendPage(res: ServerResponse, status: number, html: string, head = false): void {
  send(res, status, PAGE_HEADERS, html, head);
}

export function sendText(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
  send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }, text, false);
}

export function sendRedirect(res: ServerResponse, location: string, extra: Record<string, string | string[]> = {}): void {
  res.writeHead(303, { ...SECURITY_HEADERS, Location: location, 'Content-Length': 0, ...extra });
  res.end();
}

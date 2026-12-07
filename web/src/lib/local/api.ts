// Helpers for the route handlers under web/app/api/ (DES-0001, "Interfaces": JSON envelopes, error codes). They answer
// with Web `Response` objects, as Next.js route handlers do; the gate (Host, Origin, session) has already run.
import type { Annotation, BookDetail, BookProgress, Bookmark, Collection, DirectionRecord, ErrorCode, PreferencesRecord, ProgressRecord, ReadingLocator, RecordTombstone } from '../contracts.ts';
import { attachmentDisposition } from './export-format.ts';
import { SECURITY_HEADERS, dataBody, errorBody } from './pages.ts';

const JSON_HEADERS = { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' };

export function apiData<T>(data: T, status = 200, meta?: object): Response {
  return new Response(JSON.stringify(dataBody(data, meta)), { status, headers: JSON_HEADERS });
}

export function apiError(code: ErrorCode, status: number): Response {
  return new Response(JSON.stringify(errorBody(code)), { status, headers: JSON_HEADERS });
}

export { parseId } from './ids.ts';

/**
 * 409 `revision_conflict`: the error envelope with `data.current`, the record the client adopts the revision of (DES-0001,
 * Interfaces): the saved position, the preferences, the direction setting or (DES-0004) the book or the collection, by which request was stale.
 */
export function apiConflict(current: ProgressRecord<ReadingLocator> | PreferencesRecord | DirectionRecord | BookDetail<BookProgress> | Collection): Response {
  return new Response(JSON.stringify({ ...errorBody('revision_conflict'), data: { current } }), { status: 409, headers: JSON_HEADERS });
}

/**
 * 409 `revision_conflict` with the current bookmark or highlight, or 409 `record_deleted` with its tombstone (DES-0003, Interfaces):
 * the error envelope with `data.current`, so the tab can show both versions or say the record is gone.
 */
export function apiRecordConflict(code: 'revision_conflict' | 'record_deleted', current: Bookmark | Annotation | RecordTombstone): Response {
  return new Response(JSON.stringify({ ...errorBody(code), data: { current } }), { status: 409, headers: JSON_HEADERS });
}

/**
 * The JSON body of a request, read with a size cap: a `Content-Type` that is not application/json, a body over `maxBytes`
 * (413), or text that is not JSON is refused with `invalid_request`. The parsed value can still be anything; its shape is the
 * caller's to check.
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<{ value: unknown } | Response> {
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) return apiError('invalid_request', 400);
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) return apiError('invalid_request', 413);
  const chunks: Uint8Array[] = [];
  let received = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        return apiError('invalid_request', 413);
      }
      chunks.push(value);
    }
  }
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown };
  } catch {
    return apiError('invalid_request', 400);
  }
}

/**
 * The headers of a file the browser must save, never show (DES-0005, Business rules): an attachment under `safeName` (one that
 * safeFileName() made), not stored by the browser's cache, not sniffed, and under a CSP that runs and loads nothing.
 */
export function attachmentHeaders(safeName: string, type: string): Record<string, string> {
  return {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Disposition': attachmentDisposition(safeName),
    'Content-Security-Policy': "default-src 'none'",
  };
}

/** 405 for a method a route does not offer, as JSON like every other /api answer (not Next.js's empty 405). */
export function methodNotAllowed(allow: string): Response {
  const response = apiError('invalid_request', 405);
  response.headers.set('Allow', allow);
  return response;
}

/** The answer when a route runs without the runtime's services, which only happens in a process that is not the runtime. */
export function runtimeUnavailable(): Response {
  return apiError('processing_failed', 503);
}

/** `limit` and `cursor` of a list request, or the response that refuses them. */
export function listParams(url: string, { defaultLimit, maxLimit }: { defaultLimit: number; maxLimit: number }): { limit: number; cursor: string | null } | Response {
  const params = new URL(url).searchParams;
  const rawLimit = params.get('limit');
  let limit = defaultLimit;
  if (rawLimit !== null) {
    if (!/^\d{1,6}$/.test(rawLimit) || Number(rawLimit) < 1) return apiError('invalid_request', 400);
    limit = Math.min(Number(rawLimit), maxLimit);
  }
  return { limit, cursor: params.get('cursor') };
}

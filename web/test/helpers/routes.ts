// Calling the route handlers as Next.js does (a Request in, a Response out) with the runtime's services installed.
import assert from 'node:assert/strict';
import type { ApiSuccess, ImportAccepted } from '../../src/lib/contracts.ts';
import * as importsRoute from '../../app/api/imports/route.ts';
import { encodedName, type Harness } from './library.ts';

export const ORIGIN = 'http://127.0.0.1:47110';

export const idParams = (id: string) => ({ params: Promise.resolve({ id }) });
export const get = (url = `${ORIGIN}/api/books`) => new Request(url);
export const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** POST /api/imports: a raw body (bytes or a stream) with the percent-encoded file name header, none when `filename` is null. */
export function post(body: Uint8Array | ReadableStream<Uint8Array> | null, filename: string | null, extra: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', ...extra };
  if (filename !== null) headers['X-Readnest-Filename'] = encodedName(filename);
  return new Request(`${ORIGIN}/api/imports`, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
}

/** Imports through the route (it must be accepted), then lets the job runner finish. */
export async function importViaRoute(h: Harness, filename: string, bytes: Uint8Array): Promise<ImportAccepted> {
  const response = await importsRoute.POST(post(bytes, filename, { 'Content-Length': String(bytes.length) }));
  assert.equal(response.status, 202);
  const accepted = (await json<ApiSuccess<ImportAccepted>>(response)).data;
  await h.runner.idle();
  return accepted;
}

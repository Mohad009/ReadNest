import { apiData, apiError, methodNotAllowed, readJsonBody, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A new collection is a name of 100 characters and an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 8 * 1024;

// GET /api/collections: `{data: [{id, name, revision, book_count}]}` by name, `book_count` counting ready books (DES-0004, Interfaces).
export function GET(): Response {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  return apiData(runtime.collections.list());
}

// POST /api/collections with `{operation_id, name}`: 201 `{data: Collection}` once it is committed, and again for a replay; 409
// `name_taken` for a name that matches another collection's ignoring case, or `operation_id_reused`; 422 `limit_reached` for the 201st
// collection, `invalid_text` for a name that is empty, over 100 characters or has a control character (DES-0004, Interfaces). The body
// is read with a size cap and parsed here; every decision about it is the service's.
export async function POST(request: Request): Promise<Response> {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.collections.create(body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data, 201);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('GET, POST');
export { refuse as PUT, refuse as PATCH, refuse as DELETE };

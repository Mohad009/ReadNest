import { apiConflict, apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A progress save is a few hundred bytes; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 16 * 1024;

// GET /api/books/:id/progress: the saved position `{revision, locator, saved_at}`, or `{revision: 0, locator: null}` when none
// is saved (DES-0001, Interfaces). The ID is parsed as a UUID before it reaches a query.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const record = runtime.progress.get(id);
  return record === null ? apiError('not_found', 404) : apiData(record);
}

// PUT /api/books/:id/progress with Mutation<{reading_locator}>: 200 `{revision, saved_at}` once the save is committed; 409
// `revision_conflict` with `data.current`, or `operation_id_reused`; 422 `invalid_locator` (DES-0001, Interfaces). The body is
// read with a size cap and parsed here; every decision about it is the service's.
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.progress.save(id, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data);
    case 'conflict':
      return apiConflict(outcome.current);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('GET, PUT');
export { refuse as POST, refuse as PATCH, refuse as DELETE };

import { apiConflict, apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A rename or a delete is a few hundred bytes; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 8 * 1024;

// PATCH /api/collections/:id with Mutation<{name}>: 200 `{data: Collection}` once the change is committed, or for a replay; 409
// `revision_conflict` with `data.current` the current collection, `name_taken`, or `operation_id_reused`; 422 `invalid_text`; 404
// `not_found` (DES-0004, Interfaces). The ID is parsed as a UUID before it reaches a query.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.collections.rename(id, body.value);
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

// DELETE /api/collections/:id with {operation_id, expected_revision} in the body: 200 `{data: {id}}`, and again for a replay; the same
// 409s and 404 as PATCH. Its books are not touched (DES-0004, Interfaces).
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.collections.remove(id, body.value);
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

const refuse = (): Response => methodNotAllowed('PATCH, DELETE');
export { refuse as GET, refuse as POST, refuse as PUT };

import { apiData, apiError, apiRecordConflict, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A change is a colour and a note of at most 10,000 characters, which JSON may spell out six bytes to the character; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 128 * 1024;

// PATCH /api/annotations/:id with Mutation<{tab_id, color?, note?}> (at least one of the two): 200 `{data: Annotation}` once the change is
// committed; 409 `revision_conflict` with `data.current` the current highlight, 409 `record_deleted` with `data.current` its tombstone, or
// 409 `operation_id_reused`; 404 for a highlight of no ready book (DES-0003, Interfaces). The ID is parsed as a UUID before it reaches a query.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.annotations.update(id, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data);
    case 'conflict':
      return apiRecordConflict(outcome.code, outcome.current);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

// DELETE /api/annotations/:id with {operation_id, expected_revision, tab_id} in the body: 200 `{data: {id, revision, deleted_at}}`; the
// same 409s as PATCH (DES-0003, Interfaces).
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.annotations.remove(id, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data);
    case 'conflict':
      return apiRecordConflict(outcome.code, outcome.current);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('PATCH, DELETE');
export { refuse as GET, refuse as POST, refuse as PUT };

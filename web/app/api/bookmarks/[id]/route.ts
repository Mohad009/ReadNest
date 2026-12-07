import { apiData, apiError, apiRecordConflict, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A rename or a delete is a few hundred bytes; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 16 * 1024;

// PATCH /api/bookmarks/:id with Mutation<{tab_id, label}>: 200 `{data: Bookmark}` once the change is committed; 409 `revision_conflict`
// with `data.current` the current bookmark, 409 `record_deleted` with `data.current` its tombstone, or 409 `operation_id_reused`; 404
// for a bookmark of no ready book (DES-0003, Interfaces). The ID is parsed as a UUID before it reaches a query.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.bookmarks.update(id, body.value);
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

// DELETE /api/bookmarks/:id with {operation_id, expected_revision, tab_id} in the body: 200 `{data: {id, revision, deleted_at}}`; the
// same 409s as PATCH (DES-0003, Interfaces).
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.bookmarks.remove(id, body.value);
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

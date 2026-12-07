import { apiConflict, apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A direction save is a few hundred bytes; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// PUT /api/books/:id/direction with Mutation<{direction: 'book' | 'ltr' | 'rtl'}>: 200 `{revision, direction}` once the change
// is committed ('book' clears the override); 409 `revision_conflict` with `data.current`, or `operation_id_reused`; 400
// `invalid_request` for any other direction; 404 for a book that is not ready (DES-0002, Interfaces). The ID is parsed as a UUID
// before it reaches a query.
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.direction.save(id, body.value);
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

const refuse = (): Response => methodNotAllowed('PUT');
export { refuse as GET, refuse as POST, refuse as PATCH, refuse as DELETE };

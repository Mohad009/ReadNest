import { apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The body is an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// POST /api/restores/:id/confirm with {operation_id}: replaces the whole library with a staged restore (DES-0005, Behaviour 6 and
// Interfaces). 200 `{data: ArchiveJob}` in `done`, and the same answer for a replay; 404 `not_found`; 409 `not_staged` for a restore
// that is not staged, `restore_busy` while an import is queued or running, `operation_id_reused`; 500 with the restore's failure when
// the replace could not be made (the library is unchanged). The ID is parsed as a UUID before it reaches a query or a path.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = await runtime.restores.confirm(id, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

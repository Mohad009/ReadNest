import { apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The body is an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// POST /api/archive-jobs/:id/cancel with {operation_id}: cancels a backup before it has been downloaded, or a restore before it replaces
// the library, and deletes its files (DES-0005, Interfaces). 200 `{data: ArchiveJob}` in `canceled`, and the same answer for a replay; 404 `not_found`; 409 `not_cancelable` for a
// job that has finished, or `operation_id_reused`. The ID is parsed as a UUID before it reaches a query.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.restores.owns(id) ? runtime.restores.cancel(id, body.value) : runtime.backups.cancel(id, body.value);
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

import { apiData, apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// POST /api/imports/:id/cancel (DES-0002, Behaviour 2, Interfaces, Failure): stops a queued or running import, or discards a
// retryable failure's kept original. 200 `{import_id, state: 'canceled'}`; 409 `not_cancelable` for a ready, rejected or canceled
// import. The gate has already checked Host, Origin and session.
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  if (runtime.library.getImport(id) === null) return apiError('not_found', 404);
  const outcome = await runtime.runner.cancel(id);
  if (outcome === 'not_found') return apiError('not_found', 404);
  if (outcome === 'not_cancelable') return apiError('not_cancelable', 409);
  return apiData({ import_id: id, state: 'canceled' });
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

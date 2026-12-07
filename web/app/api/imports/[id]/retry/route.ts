import { apiData, apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// POST /api/imports/:id/retry (DES-0002, Behaviour 2, Interfaces, Failure): requeues a retryable failure whose original is kept,
// with a fresh set of attempts. 202 `{import_id, state: 'queued'}`; 409 `not_retryable` for anything else.
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  if (runtime.library.getImport(id) === null) return apiError('not_found', 404);
  const outcome = await runtime.runner.retry(id);
  if (outcome === 'not_found') return apiError('not_found', 404);
  if (outcome === 'not_retryable') return apiError('not_retryable', 409);
  return apiData({ import_id: id, state: 'queued' }, 202);
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

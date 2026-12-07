import { apiData, apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/imports/:id: where an import stands, `{import_id, book_id, state, error_code}` (DES-0001, Interfaces). The ID is
// parsed as a UUID before it reaches a query.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const status = runtime.library.getImport(id);
  return status === null ? apiError('not_found', 404) : apiData(status);
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

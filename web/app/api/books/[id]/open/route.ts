import { apiData, apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// POST /api/books/:id/open: a read grant for a ready EPUB or PDF (DES-0002, Interfaces and rule 3). The gate has already
// required the session and the exact Origin, as for every state-changing request; the grant is bound to that session. 404 for
// a book that is not ready, is not an EPUB or PDF, or does not exist; 409 `content_mismatch` when its prepared files are not
// the ones that were imported. The ID is parsed as a UUID before it reaches a query.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.grants.open(id, request.headers.get('cookie'));
  return outcome.kind === 'opened' ? apiData(outcome.data) : apiError(outcome.code, outcome.status);
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

import { apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The body is an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// POST /api/deletions/:book_id/retry with {operation_id}: tries a failed deletion again. 202 `{data: {book_id, state: 'pending'}}`, and
// the same answer for a replay; 404 `not_found` for a book with no deletion; 409 `not_retryable` for one that is not failed, or
// `operation_id_reused` (DES-0004, Interfaces). The ID is parsed as a UUID before it reaches a query.
export async function POST(request: Request, { params }: { params: Promise<{ book_id: string }> }): Promise<Response> {
  const bookId = parseId((await params).book_id);
  if (bookId === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.deletions.retry(bookId, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data, 202);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

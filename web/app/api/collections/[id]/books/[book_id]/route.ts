import { apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../../src/lib/local/api.ts';
import { services } from '../../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The body is an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

type Params = { params: Promise<{ id: string; book_id: string }> };

// PUT and DELETE /api/collections/:id/books/:book_id with {operation_id}: 200 `{data: {collection_id, book_id, member}}`. Both are
// idempotent: adding a member again or removing a non-member succeeds and changes nothing. 404 `not_found` for a collection that is
// not there or a book that is not ready; 409 `operation_id_reused` (DES-0004, Interfaces). The IDs are parsed as UUIDs before they
// reach a query.
async function change(request: Request, { params }: Params, member: boolean): Promise<Response> {
  const { id, book_id: bookId } = await params;
  const collectionId = parseId(id);
  const book = parseId(bookId);
  if (collectionId === null || book === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.collections.setMember(collectionId, book, member, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

export const PUT = (request: Request, context: Params): Promise<Response> => change(request, context, true);
export const DELETE = (request: Request, context: Params): Promise<Response> => change(request, context, false);

const refuse = (): Response => methodNotAllowed('PUT, DELETE');
export { refuse as GET, refuse as POST, refuse as PATCH };

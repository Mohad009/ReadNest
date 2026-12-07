import { apiConflict, apiData, apiError, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A change is a few hundred bytes (a title and an author of 500 characters at most); the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 16 * 1024;
/** A delete's body is an operation ID. */
const MAX_DELETE_BODY_BYTES = 4 * 1024;

// GET /api/books/:id: the book in any state, with its error_code (DES-0001, Interfaces). The ID is parsed as a UUID before it
// reaches a query.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const book = runtime.library.getBook(id);
  return book === null ? apiError('not_found', 404) : apiData(book);
}

// PATCH /api/books/:id with Mutation<{title?, author?, reading_status?, favorite?}>, at least one: 200 `{data: BookDetail}` once the
// change is committed, or for a replay; 409 `revision_conflict` with `data.current` the current book, or `operation_id_reused`; 422
// `invalid_text` for a title or author that is empty (a title), too long or has a control character, `invalid_request` for a status
// or favourite mark that is not one; 404 `not_found` for a book that is not ready (DES-0004, Interfaces). The ID is parsed as a UUID
// before it reaches a query.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.bookEdits.update(id, body.value);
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

// DELETE /api/books/:id with {operation_id}: 202 `{data: {id, state: 'deleting'}}` once the book is hidden and its deletion record is
// written in one transaction, and the same answer for a replay; 409 `book_busy` for a book whose import is not finished, or
// `operation_id_reused`; 404 `not_found` for a book that is not ready, one already being deleted included (DES-0004, Interfaces; I21).
// The ID is parsed as a UUID before it reaches a query. The files and rows are removed after the answer.
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_DELETE_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.deletions.request(id, body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data, 202);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('GET, PATCH, DELETE');
export { refuse as POST, refuse as PUT };

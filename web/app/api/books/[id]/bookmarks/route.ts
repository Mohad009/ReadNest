import { apiData, apiError, listParams, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { BOOKMARK_PAGE_SIZE } from '../../../../../src/lib/local/bookmarks.ts';
import { decodePositionCursor } from '../../../../../src/lib/local/records.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A bookmark is a locator and a label of at most 200 characters; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 16 * 1024;

// GET /api/books/:id/bookmarks?cursor=&limit= : the book's live bookmarks in reading order, `limit` 1 to 100 (100 by default), then
// `meta.next_cursor` (DES-0003, Interfaces). 404 for a book that is not ready. The ID is parsed as a UUID before it reaches a query.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const page = listParams(request.url, { defaultLimit: BOOKMARK_PAGE_SIZE, maxLimit: BOOKMARK_PAGE_SIZE });
  if (page instanceof Response) return page;
  const cursor = page.cursor === null ? null : decodePositionCursor(page.cursor);
  if (page.cursor !== null && cursor === null) return apiError('invalid_request', 400);
  const outcome = runtime.bookmarks.list(id, page.limit, cursor);
  return outcome.kind === 'listed' ? apiData(outcome.data, 200, { next_cursor: outcome.nextCursor }) : apiError(outcome.code, outcome.status);
}

// POST /api/books/:id/bookmarks with {operation_id, tab_id, locator, label}: 201 `{data: Bookmark}`, or 200 with the same bookmark for a
// replay; 422 `invalid_locator` or `limit_reached`; 409 `operation_id_reused` (DES-0003, Interfaces). The body is read with a size cap
// and parsed here; every decision about it is the service's.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.bookmarks.create(id, body.value);
  switch (outcome.kind) {
    case 'created':
      return apiData(outcome.data, 201);
    case 'replayed':
      return apiData(outcome.data);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('GET, POST');
export { refuse as PUT, refuse as PATCH, refuse as DELETE };

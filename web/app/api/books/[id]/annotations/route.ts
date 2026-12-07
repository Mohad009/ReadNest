import { apiData, apiError, listParams, methodNotAllowed, parseId, readJsonBody, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { ANNOTATION_PAGE_SIZE } from '../../../../../src/lib/local/annotations.ts';
import { decodePositionCursor } from '../../../../../src/lib/local/records.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/**
 * A highlight is a range with a quote of at most 4,000 characters and a note of at most 10,000, which JSON may spell out six bytes to
 * the character; the cap keeps a hostile body from being buffered.
 */
const MAX_BODY_BYTES = 128 * 1024;

// GET /api/books/:id/annotations?cursor=&limit= : the book's live highlights in reading order, `limit` 1 to 100 (100 by default), then
// `meta.next_cursor` (DES-0003, Interfaces). 404 for a book that is not ready. The ID is parsed as a UUID before it reaches a query.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const page = listParams(request.url, { defaultLimit: ANNOTATION_PAGE_SIZE, maxLimit: ANNOTATION_PAGE_SIZE });
  if (page instanceof Response) return page;
  const cursor = page.cursor === null ? null : decodePositionCursor(page.cursor);
  if (page.cursor !== null && cursor === null) return apiError('invalid_request', 400);
  const outcome = runtime.annotations.list(id, page.limit, cursor);
  return outcome.kind === 'listed' ? apiData(outcome.data, 200, { next_cursor: outcome.nextCursor }) : apiError(outcome.code, outcome.status);
}

// POST /api/books/:id/annotations with {operation_id, tab_id, range, color, note}: 201 `{data: Annotation}`, or 200 with the same highlight
// for a replay; 422 `invalid_locator` for a range that is not a passage of this book, `unsupported_annotation` for a PDF or
// `limit_reached`; 409 `operation_id_reused` (DES-0003, Interfaces). The body is read with a size cap and parsed here; every decision
// about it is the service's.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.annotations.create(id, body.value);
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

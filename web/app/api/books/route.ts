import { apiData, apiError, listParams, methodNotAllowed, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../../../src/lib/local/library.ts';
import { parseLibraryQuery } from '../../../src/lib/local/library-query.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/books?view=&collection=&q=&format=&status=&sort=&cursor=&limit= : ready books only (I22), 30 by default and 100 at most, then
// `meta.next_cursor` (DES-0001 and DES-0004, Interfaces). An unknown value of a parameter is 422 `invalid_request`, a cursor made for
// another query (or by nobody) 422 `invalid_cursor`, a collection that is not there 404, a limit that is not a number 400. The gate has
// already checked Host and session.
export function GET(request: Request): Response {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const params = listParams(request.url, { defaultLimit: DEFAULT_PAGE_SIZE, maxLimit: MAX_PAGE_SIZE });
  if (params instanceof Response) return params;
  const query = parseLibraryQuery(new URL(request.url).searchParams);
  if (query === null) return apiError('invalid_request', 422);
  const answer = runtime.library.list(query, params.limit, params.cursor);
  if (answer.kind === 'refused') return apiError(answer.code, answer.status);
  return apiData(answer.books, 200, { next_cursor: answer.nextCursor });
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

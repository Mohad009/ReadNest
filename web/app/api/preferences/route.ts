import { apiConflict, apiData, apiError, methodNotAllowed, readJsonBody, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** A preferences save is a few hundred bytes; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// GET /api/preferences: `{revision, theme, font_size, font_family, line_height, page_width}`, the defaults at revision 0 when
// none are saved (DES-0002, Interfaces).
export function GET(): Response {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  return apiData(runtime.preferences.get());
}

// PUT /api/preferences with Mutation<{theme, font_size, font_family, line_height, page_width}>: 200 with the saved record once
// it is committed; 409 `revision_conflict` with `data.current`, or `operation_id_reused`; 400 `invalid_request` for a value that
// is not one the Appearance panel offers (DES-0002, Interfaces). The body is read with a size cap and parsed here; every
// decision about it is the service's.
export async function PUT(request: Request): Promise<Response> {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = runtime.preferences.save(body.value);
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

const refuse = (): Response => methodNotAllowed('GET, PUT');
export { refuse as POST, refuse as PATCH, refuse as DELETE };

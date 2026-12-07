import { apiData, apiError, methodNotAllowed, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The declared Content-Length as a number, or null when there is none. */
function declaredLength(header: string | null): number | null {
  return header !== null && /^\d{1,15}$/.test(header) ? Number(header) : null;
}

// POST /api/restores: a backup archive as a raw body (`application/octet-stream`) with `X-Readnest-Operation-Id` and a Content-Length
// (DES-0005, Interfaces). 202 `{data: ArchiveJob}` in `validating`, and the same answer for a replay; 400 `invalid_request` without an
// operation ID or a Content-Length, or for a body that is not its declared length; 413 `restore_too_large` past the bounds; 409 `job_busy`
// while another backup or restore is active; 507 `disk_full`. Nothing here reads the archive: the restore job checks it.
export async function POST(request: Request): Promise<Response> {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.restores.accept({
    operationId: request.headers.get('x-readnest-operation-id'),
    contentLength: declaredLength(request.headers.get('content-length')),
    body: request.body,
  });
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data, 202);
    case 'refused': {
      const response = apiError(outcome.code, outcome.status);
      // As for an import (imports.ts, OVERRUN): only a body that was let go before its end ends the connection.
      if (outcome.closeConnection) response.headers.set('Connection', 'close');
      return response;
    }
  }
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

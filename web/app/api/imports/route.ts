import { apiData, apiError, methodNotAllowed, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The declared Content-Length as a number, or null when there is none. */
function declaredLength(header: string | null): number | null {
  return header !== null && /^\d{1,15}$/.test(header) ? Number(header) : null;
}

// POST /api/imports: one file per request, as a raw body with `X-Readnest-Filename: <percent-encoded name>` (DES-0001,
// Behaviour 4 and Interfaces). The gate has already checked Host, Origin and session. Nothing here reads the file's contents:
// the request streams it to staging and queues a job, and the worker validates it.
export async function POST(request: Request): Promise<Response> {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.imports.accept({
    filename: request.headers.get('x-readnest-filename'),
    contentLength: declaredLength(request.headers.get('content-length')),
    body: request.body,
  });
  switch (outcome.kind) {
    case 'accepted':
      return apiData(outcome.data, 202);
    case 'duplicate':
      return apiData(outcome.data, 200);
    case 'refused': {
      const response = apiError(outcome.code, outcome.status);
      // A refusal made before the body was used has read it to its end (up to the limit), so the connection can carry on and a client
      // that is still writing gets the answer. Only a body that ran past the limit ends it, and that has been read on for a bounded
      // amount first (OVERRUN in imports.ts): answering and closing a connection that is still being written to resets it, and the
      // answer is lost (R-0001/F3, T-0021).
      if (outcome.closeConnection) response.headers.set('Connection', 'close');
      return response;
    }
  }
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

import { apiError, attachmentHeaders, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/books/:id/download: the original file of a ready book, byte for byte as imported, as an attachment under a safe file name
// (DES-0005, Interfaces; I26). 404 `not_found` for a book that is not ready, is being deleted or is not there; 409
// `content_mismatch`, with nothing sent, when the stored file's SHA-256 is not the imported one. The ID is parsed as a UUID first.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.exports.original(id);
  if (outcome.kind === 'refused') return apiError(outcome.code, outcome.status);
  // No Content-Length: Next.js drops it from every route answer (send-response.js), so the file goes out chunked.
  return new Response(outcome.body, { status: 200, headers: attachmentHeaders(outcome.name, outcome.type) });
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

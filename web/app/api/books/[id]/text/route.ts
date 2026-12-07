import { apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { SECURITY_HEADERS } from '../../../../../src/lib/local/pages.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/books/:id/text: the normalised text of a ready TXT book as text/plain (DES-0001, Interfaces). The ID is parsed as
// a UUID first; the reader checks the original's SHA-256 against the book's content_hash and answers 409 content_mismatch
// when they differ. The sandbox policy keeps the response inert even if a browser were pointed at it directly.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.reader.openText(id);
  if (outcome.kind === 'refused') return apiError(outcome.code, outcome.status);
  return new Response(outcome.text, {
    status: 200,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; sandbox" },
  });
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

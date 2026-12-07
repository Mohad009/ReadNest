import { methodNotAllowed, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { SECURITY_HEADERS } from '../../../../src/lib/local/pages.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// DELETE /api/grants/:grant: the reader closes its read grant (sent with `keepalive` on pagehide). 204 for an unknown or
// malformed grant too, so the answer says nothing about which grants exist (DES-0002, Interfaces).
export async function DELETE(_request: Request, { params }: { params: Promise<{ grant: string }> }): Promise<Response> {
  const grant = (await params).grant;
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  runtime.grants.close(grant);
  return new Response(null, { status: 204, headers: SECURITY_HEADERS });
}

const refuse = (): Response => methodNotAllowed('DELETE');
export { refuse as GET, refuse as POST, refuse as PUT, refuse as PATCH };

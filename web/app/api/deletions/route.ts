import { apiData, methodNotAllowed, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/deletions: `{data: [{book_id, title, state, error_code, attempts}]}`, the pending and failed deletions in the order they
// were asked for, nothing else (DES-0004, Interfaces). It is what the sidebar's storage line reads (Behaviour 9).
export function GET(): Response {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  return apiData(runtime.deletions.list());
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

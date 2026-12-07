import { apiData, methodNotAllowed, runtimeUnavailable } from '../../../../src/lib/local/api.ts';
import { services } from '../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/archive-jobs/current: `{data: {backup, restore}}`, the latest backup and restore that did not finish more than 24 hours ago,
// so the Backup and restore page finds its job after a reload (DES-0005, Interfaces).
export function GET(): Response {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  // A staged restore past its 24 hours shows as expired.
  runtime.restores.sweep();
  return apiData(runtime.backups.current());
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

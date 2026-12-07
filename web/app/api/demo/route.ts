import { apiData, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { readDemoSettings } from '../../../src/lib/local/demo.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/demo: `{demo: boolean}`, whether this runtime is the read-only hosted demo. The client hides every write action when it
// is (T-0067); the gate is what refuses the writes. Nothing else about the settings is sent, never the edge secret or the hosts.
export function GET(): Response {
  if (services() === null) return runtimeUnavailable();
  return apiData({ demo: readDemoSettings(process.env) !== null });
}

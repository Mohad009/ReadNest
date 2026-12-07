import { apiData, apiError, methodNotAllowed, readJsonBody, runtimeUnavailable } from '../../../src/lib/local/api.ts';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

/** The body is an operation ID; the cap keeps a hostile body from being buffered. */
const MAX_BODY_BYTES = 4 * 1024;

// POST /api/backups with {operation_id}: starts a full backup as a background job (DES-0005, Interfaces). 202 `{data: ArchiveJob}`, and
// the same answer for a replay; 409 `job_busy` while another backup or restore is active (I31); 507 `disk_full` when the free space is
// below the originals' total plus the database plus 100 MiB. The finished file is GET /api/backups/:id/file, which the runtime serves.
export async function POST(request: Request): Promise<Response> {
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const outcome = await runtime.backups.start(body.value);
  switch (outcome.kind) {
    case 'saved':
    case 'replayed':
      return apiData(outcome.data, 202);
    case 'refused':
      return apiError(outcome.code, outcome.status);
  }
}

const refuse = (): Response => methodNotAllowed('POST');
export { refuse as GET, refuse as PUT, refuse as PATCH, refuse as DELETE };

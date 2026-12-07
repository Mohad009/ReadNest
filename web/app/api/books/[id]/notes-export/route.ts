import { apiError, attachmentHeaders, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { NOTES_FORMATS, type NotesFormat } from '../../../../../src/lib/local/export-format.ts';
import { services } from '../../../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

// GET /api/books/:id/notes-export?format=markdown|json: a ready book's live highlights in reading order, with its title, author and
// format, as a Markdown or JSON attachment (DES-0005, Behaviour 2; Interfaces). A book with none gives a valid file that says so.
// 422 `invalid_request` for any other format; 404 `not_found` for a book that is not ready, is being deleted or is not there.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const format = new URL(request.url).searchParams.get('format');
  if (format === null || !(NOTES_FORMATS as readonly string[]).includes(format)) return apiError('invalid_request', 422);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  const outcome = await runtime.exports.notes(id, format as NotesFormat);
  if (outcome.kind === 'refused') return apiError(outcome.code, outcome.status);
  return new Response(outcome.body, { status: 200, headers: attachmentHeaders(outcome.name, outcome.type) });
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

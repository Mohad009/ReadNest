import { readFile } from 'node:fs/promises';
import { apiError, methodNotAllowed, parseId, runtimeUnavailable } from '../../../../../src/lib/local/api.ts';
import { SECURITY_HEADERS } from '../../../../../src/lib/local/pages.ts';
import { services } from '../../../../../src/lib/local/services.ts';
import { preparedCover } from '../../../../../src/lib/local/storage.ts';

export const dynamic = 'force-dynamic';

/** The cover's type from its bytes: JPEG, PNG, GIF or WebP only (DES-0002, Interfaces). */
function sniff(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const head = bytes.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// GET /api/books/:id/cover: the cover image an EPUB declared, with its sniffed type, under a CSP that runs nothing; 404 without one.
// The path is built from the parsed ID only.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = parseId((await params).id);
  if (id === null) return apiError('invalid_request', 400);
  const runtime = services();
  if (runtime === null) return runtimeUnavailable();
  if (!runtime.library.hasCover(id)) return apiError('not_found', 404);
  let bytes: Buffer;
  try {
    bytes = await readFile(preparedCover(runtime.dataRoot, id));
  } catch {
    return apiError('not_found', 404);
  }
  const type = sniff(bytes);
  if (type === null) return apiError('not_found', 404);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'", 'Content-Length': String(bytes.length) },
  });
}

const refuse = (): Response => methodNotAllowed('GET');
export { refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE };

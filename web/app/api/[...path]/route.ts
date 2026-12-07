import { apiError } from '../../../src/lib/local/api.ts';

export const dynamic = 'force-dynamic';

// Every /api path that no route serves is a JSON `not_found`, never
// Next.js's HTML 404 page (DES-0001: all API responses are JSON). No request body is read, and nothing is stored.
function notFound(): Response {
  return apiError('not_found', 404);
}

export { notFound as GET, notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE };

/** The reader frame page (`/r/…`) is on the content origin, reads no cookie and makes no request to Next.js (F1): it never asks the runtime about demo mode. */
export const asksRuntime = (pathname: string): boolean => !pathname.startsWith('/r/');

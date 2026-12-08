// A small HTTP client for the in-process runtime tests: explicit Host, Origin and Cookie, no redirects followed.
import http from 'node:http';

export type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string; json<T = unknown>(): T };

export type RequestOptions = {
  port: number;
  method?: string;
  path?: string;
  host?: string;
  origin?: string;
  cookie?: string;
  /** An array sends the header once per value, as separate lines. */
  headers?: Record<string, string | string[]>;
  body?: string;
};

export function send({ port, method = 'GET', path = '/', host = `127.0.0.1:${port}`, origin, cookie, headers = {}, body }: RequestOptions): Promise<Reply> {
  const sent: Record<string, string | string[] | number> = { Host: host, ...headers };
  if (origin !== undefined) sent.Origin = origin;
  if (cookie !== undefined) sent.Cookie = cookie;
  if (body !== undefined) sent['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: sent, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: <T,>() => JSON.parse(text) as T });
      });
      res.on('error', reject);
    });
    req.setTimeout(10_000, () => req.destroy(new Error(`request timed out: ${method} ${path}`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** The session cookie's `name=value` pair of a Set-Cookie header (`readnest_session`, or `__Host-readnest_session` in a demo on https), or null. */
export function sessionPair(reply: Reply): string | null {
  const header = (reply.headers['set-cookie'] ?? []).find((value) => /^(?:__Host-)?readnest_session=/.test(value));
  return header ? (header.split(';')[0] ?? null) : null;
}

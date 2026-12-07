// Shared helpers for M-0005's black-box acceptance tests (docs/specs/DES-0005-export-backup-restore-migration-copies.md,
// Interfaces). They fetch downloads over HTTP with the session cookie, as a browser's explicit GET does, and keep the body as
// bytes. Nothing here imports the app's code.
import assert from 'node:assert/strict';
import http from 'node:http';

/** A GET whose body is kept as bytes. `cookie` is a raw Cookie header value; `host` defaults to the runtime's own address. */
export function getBytes(rt, urlPath, { cookie, host = rt.host } = {}) {
  const headers = { Host: host };
  if (cookie !== undefined) headers.Cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: rt.port, method: 'GET', path: urlPath, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString('utf8'), json: () => JSON.parse(bytes.toString('utf8')) });
      });
      res.on('error', reject);
    });
    req.setTimeout(30_000, () => req.destroy(new Error(`request timed out: GET ${urlPath}`)));
    req.on('error', reject);
    req.end();
  });
}

/** The headers every download and export carries (DES-0005, Business rules): saved by the browser, never shown or cached. */
export function assertAttachmentHeaders(response, type, what) {
  assert.equal(response.headers['content-type'], type, `${what}: Content-Type`);
  assert.match(response.headers['content-disposition'] ?? '', /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''[A-Za-z0-9%!#$&+\-.^_`|~]+$/, `${what}: Content-Disposition`);
  assert.equal(response.headers['cache-control'], 'no-store', `${what}: Cache-Control`);
  assert.equal(response.headers['x-content-type-options'], 'nosniff', `${what}: X-Content-Type-Options`);
  assert.equal(response.headers['content-security-policy'], "default-src 'none'", `${what}: Content-Security-Policy`);
}

/** The UTF-8 file name a Content-Disposition offers (its `filename*`). */
export function offeredName(response) {
  const match = /filename\*=UTF-8''([^;]+)$/.exec(response.headers['content-disposition'] ?? '');
  assert.ok(match, `a filename* in ${response.headers['content-disposition']}`);
  return decodeURIComponent(match[1]);
}

/** A refusal with the JSON error envelope and the given status and code. */
export function assertRefused(response, status, code, what) {
  assert.equal(response.status, status, `${what}: ${response.status} ${response.text.slice(0, 200)}`);
  assert.equal(response.json().error.code, code, `${what}: the code`);
  assert.equal(response.headers['content-disposition'], undefined, `${what}: no file is offered`);
}

// Sends a backup file to the runtime to be restored (DES-0005, Behaviour 5; Interfaces, POST /api/restores): the raw bytes, with the
// operation ID in `X-Readnest-Operation-Id`; the browser sets `Content-Length` from the file. It uses XMLHttpRequest because fetch
// cannot report how much of a request body has been sent, and the page shows "Uploading… 40%". A refusal rejects with the same
// ApiFailure the API client gives (failureFor); no answer at all rejects as `runtime_stopped`; `abort` stops the upload and rejects
// as `runtime_stopped` too, so the caller checks its own flag to tell a cancel from a stopped runtime. No React imports.
import type { ArchiveJob } from '../../lib/contracts.ts';
import { ApiFailure, failureFor } from '../api/client.ts';

export type RestoreUpload = { done: Promise<ArchiveJob>; abort: () => void };

/** The parsed JSON of an answer, or null when it has none. */
function bodyOf(xhr: XMLHttpRequest): unknown {
  if (!(xhr.getResponseHeader('content-type') ?? '').includes('json')) return null;
  try {
    return JSON.parse(xhr.responseText) as unknown;
  } catch {
    return null;
  }
}

export function uploadRestore(file: Blob, operationId: string, onProgress: (sent: number, total: number) => void): RestoreUpload {
  const xhr = new XMLHttpRequest();
  const done = new Promise<ArchiveJob>((resolve, reject) => {
    xhr.open('POST', '/api/restores');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Readnest-Operation-Id', operationId);
    xhr.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : file.size);
    xhr.onload = () => {
      const body = bodyOf(xhr);
      if (xhr.status >= 200 && xhr.status < 300) {
        const job = (body as { data?: ArchiveJob } | null)?.data;
        if (job !== undefined && job !== null && typeof job.id === 'string') resolve(job);
        else reject(new ApiFailure('http', xhr.status, null));
      } else {
        reject(failureFor(xhr.status, body));
      }
    };
    xhr.onerror = () => reject(new ApiFailure('runtime_stopped', 0, null));
    xhr.onabort = () => reject(new ApiFailure('runtime_stopped', 0, null));
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}

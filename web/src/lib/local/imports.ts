// The import request (DES-0001, "Failure, retry, conflict, concurrency and recovery", "Import request"; D-025):
//   1. the free disk space (fs.statfs) must cover the job's reservation plus 100 MiB of headroom, else 507 `disk_full`;
//   2. the body streams to staging/<job_id>/original with a running byte count and SHA-256, and over the limit it aborts and
//      deletes (413 `file_too_large`); then fsync;
//   3. in one transaction: the same content_hash among books that are not failed or canceled is a duplicate (staging is
//      deleted, `duplicate_of` is returned); otherwise the book (`validating`) and the job (`queued`) are inserted.
// Validation of the file's contents is the worker's, never this handler's. The file name is metadata, never a path.
import { createHash } from 'node:crypto';
import { mkdir, open, statfs } from 'node:fs/promises';
import { EPUB_LIMITS, MAX_BYTES, type BookFormat, type ErrorCode, type ImportAccepted, type ImportDuplicate } from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { newId } from './ids.ts';
import { removeTree, stagedOriginal, stagingDir } from './storage.ts';

const MIB = 1024 * 1024;
export const DISK_HEADROOM_BYTES = 100 * MIB;
export const MAX_FILENAME_LENGTH = 255;

/** The largest body any import may have; a refused upload is read (and thrown away) up to this. */
const LARGEST_UPLOAD = Math.max(...Object.values(MAX_BYTES));

/**
 * How much longer a body that has run past its limit is read, and thrown away, before the answer ends the connection (R-0001/F3,
 * T-0021). The client has not finished writing when the limit is reached: what it has already handed to the kernel is still on
 * its way (1 to 2 MiB were left when the limit was reached for bodies of 101 and 102 MiB over loopback). Answering and closing
 * under it resets the connection, and on Windows the reset discards the answer with it (`read ECONNRESET`). Reading on lets that
 * tail arrive, so the answer goes out on a connection nothing more is written to.
 *
 * Two bounds keep a client that never stops from holding the server: `bytes` more than the limit (32 MiB, some 16 times what was in
 * flight) and `ms` from the moment the limit was passed (10 s, for a tail that is held back or trickles in). Past either bound the
 * rest of the body is let go and the connection ends as before, and the answer may be lost: a body that long was not in flight but
 * still being produced, and a browser cannot read the server's answer to such a body anyway (DES-0001).
 */
export type Overrun = { bytes: number; ms: number };
export const OVERRUN: Overrun = { bytes: 32 * MIB, ms: 10_000 };

/**
 * The disk a job may need: the original and the prepared copy, plus 1 MiB for the manifest and slack (DES-0001). An EPUB also
 * reserves what it may expand to (DES-0002, UPL-03). Its declared size is only known once it is staged and opened, which happens in
 * the worker, so the reservation uses the most the limits let it expand: at most 100 times its size, and never past 512 MiB.
 */
export const reservationFor = (byteSize: number, format: BookFormat = 'txt'): number =>
  2 * byteSize + MIB + (format === 'epub' ? Math.min(EPUB_LIMITS.expandedBytes, EPUB_LIMITS.ratio * byteSize) : 0);

export type SourceName = { filename: string; title: string; format: BookFormat };

/** Why a file name header was refused: `invalid` is a bad header (400), `unsupported` a file that is not .txt, .epub or .pdf (415). */
export type NameProblem = 'invalid' | 'unsupported';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * The title DES-0001 derives from a file name: the name minus its extension, `-` and `_` as spaces, first letter upper-cased
 * (`the-quiet-tide.txt` becomes "The quiet tide"). Runs of spaces collapse and the ends are trimmed, since a title with
 * leading or doubled spaces is never what the person meant; a name with nothing left is "Untitled".
 */
export function titleFromFilename(filename: string): string {
  const stem = filename.replace(/\.[^.]*$/, '');
  const words = stem.replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
  const [first, ...rest] = Array.from(words);
  return first === undefined ? 'Untitled' : `${first.toUpperCase()}${rest.join('')}`;
}

/**
 * The `X-Readnest-Filename` header (percent-encoded) as metadata: NFC, at most 255 characters, no control characters, and no
 * directory part, since it is never a path. The extension (.txt, .epub or .pdf) chooses the format; it is a hint the worker checks
 * against the bytes, and any other extension is not an import at all.
 */
export function parseSourceName(header: string | null): SourceName | NameProblem {
  if (header === null || header === '') return 'invalid';
  let decoded: string;
  try {
    decoded = decodeURIComponent(header).normalize('NFC');
  } catch {
    return 'invalid';
  }
  if (CONTROL_CHARACTERS.test(decoded)) return 'invalid';
  const filename = decoded.slice(Math.max(decoded.lastIndexOf('/'), decoded.lastIndexOf('\\')) + 1);
  if (filename === '' || filename.length > MAX_FILENAME_LENGTH) return 'invalid';
  const extension = /\.(txt|epub|pdf)$/i.exec(filename)?.[1]?.toLowerCase();
  if (extension === undefined) return 'unsupported';
  return { filename, title: titleFromFilename(filename), format: extension as BookFormat };
}

/**
 * `closeConnection` is set when the body ran past its limit (the rest of it was let go, or only read on for the bounded OVERRUN) or
 * failed: the answer must end the connection. A refusal without it was sent after the whole body was read, so the connection is
 * left alone and a client that is still writing gets the answer (R-0001/F3).
 */
export type ImportOutcome =
  | { kind: 'accepted'; data: ImportAccepted }
  | { kind: 'duplicate'; data: ImportDuplicate }
  | { kind: 'refused'; status: number; code: ErrorCode; closeConnection?: true };

export type ImportRequest = {
  /** The raw `X-Readnest-Filename` header. */
  filename: string | null;
  /** The declared Content-Length, or null. A declared size over the limit is refused once the body has been read up to the limit. */
  contentLength: number | null;
  body: ReadableStream<Uint8Array> | null;
};

export type ImportService = {
  accept(request: ImportRequest): Promise<ImportOutcome>;
};

export type ImportOptions = {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  /** Tells the job runner there is a new job. */
  wake: () => void;
  now?: () => number;
  /** Free bytes on the volume holding the data folder. Defaults to fs.statfs. */
  freeBytes?: (dir: string) => Promise<number>;
  /** How much longer a body past its limit is read before the answer. Defaults to OVERRUN; tests make it small. */
  overrun?: Overrun;
};

export async function statfsFreeBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

const tooLarge = (): ImportOutcome => ({ kind: 'refused', status: 413, code: 'file_too_large', closeConnection: true });

/**
 * Reads and throws away what is left of the body of an upload that is being refused, so that the answer is not sent into a
 * connection the client is still writing to (which is then reset under it, and the answer is lost). `received` bytes of it are
 * already read. Past the limit it reads on for the bounded `overrun` (see OVERRUN) and lets the rest go: false then, or when the
 * body fails, tells the caller to end the connection.
 */
export async function drainBody(reader: ReadableStreamDefaultReader<Uint8Array> | null, received: number, cap: number, overrun: Overrun): Promise<boolean> {
  if (reader === null) return true;
  try {
    let size = received;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      size += value.byteLength;
      if (size > cap) {
        await discardOverrun(reader, overrun);
        return false;
      }
    }
  } catch {
    return false;
  }
}

/**
 * Reads and throws away up to `overrun.bytes` more of a body that has passed its limit, for at most `overrun.ms`, so that a client
 * that is still writing finishes before the connection ends (see OVERRUN). Stops early when the body ends; otherwise cancels what
 * is left. A body that fails is the same as one that ended.
 */
export async function discardOverrun(reader: ReadableStreamDefaultReader<Uint8Array> | null, { bytes, ms }: Overrun): Promise<void> {
  if (reader === null) return;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(resolve, ms, 'expired');
  });
  try {
    for (let left = bytes; left > 0; ) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === 'expired') break;
      if (next.done) return;
      left -= next.value.byteLength;
    }
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
  await reader.cancel().catch(() => undefined);
}

const isDiskFull = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
};

export function createImportService(options: ImportOptions): ImportService {
  const { db, dataRoot, profileId, wake } = options;
  const now = options.now ?? Date.now;
  const freeBytes = options.freeBytes ?? statfsFreeBytes;
  const overrun = options.overrun ?? OVERRUN;

  // Kept originals of retryable failures stay reserved until Retry, Discard or a re-import (DES-0002, Failure).
  const reservedByLiveJobs = db.prepare("SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM jobs WHERE state IN ('queued', 'running') OR keeps_original = 1");
  // I3 (DES-0004): a book being deleted holds no hash, so its file can be imported again as a new book.
  const findLive = db.prepare("SELECT id FROM books WHERE profile_id = ? AND content_hash = ? AND state NOT IN ('failed', 'canceled', 'deleting')");
  const dropFailed = db.prepare("DELETE FROM books WHERE profile_id = ? AND content_hash = ? AND state IN ('failed', 'canceled')");
  const keptOriginals = db.prepare(
    'SELECT jobs.id AS id FROM jobs JOIN books ON books.id = jobs.book_id WHERE books.profile_id = ? AND books.content_hash = ? AND jobs.keeps_original = 1',
  );
  const insertBook = db.prepare(
    `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'validating', ?)`,
  );
  const insertJob = db.prepare(
    "INSERT INTO jobs (id, book_id, kind, state, reserved_bytes, created_at) VALUES (?, ?, 'prepare', 'queued', ?, ?)",
  );

  /** The file streamed into staging. Returns its size and SHA-256, or the refusal. `received.bytes` counts what was read of the body. */
  async function stage(
    jobId: string,
    reader: ReadableStreamDefaultReader<Uint8Array> | null,
    received: { bytes: number },
    limit: number,
  ): Promise<{ size: number; hash: string } | ImportOutcome> {
    const file = await open(stagedOriginal(dataRoot, jobId), 'wx');
    const hash = createHash('sha256');
    let over = false;
    try {
      if (reader !== null) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received.bytes += value.byteLength;
          if (received.bytes > limit) {
            over = true;
            break;
          }
          hash.update(value);
          await file.write(value);
        }
      }
      if (!over) await file.sync();
    } finally {
      await file.close();
    }
    if (over) {
      // Past the limit: the file is refused, but the client may still be writing, so the rest is read on first (OVERRUN).
      await discardOverrun(reader, overrun);
      return tooLarge();
    }
    return { size: received.bytes, hash: hash.digest('hex') };
  }

  return {
    async accept({ filename, contentLength, body }) {
      const reader = body === null ? null : body.getReader();
      const received = { bytes: 0 };
      /** A refusal made before the body was used: the body is read to its end first (up to the limit, and a bounded OVERRUN past it), then the answer. */
      // Read up to the most this upload could have been: the format's limit once the name is known, else the largest of them.
      const refuseUnread = async (status: number, code: ErrorCode, cap = LARGEST_UPLOAD): Promise<ImportOutcome> =>
        (await drainBody(reader, received.bytes, cap, overrun)) ? { kind: 'refused', status, code } : { kind: 'refused', status, code, closeConnection: true };

      const name = parseSourceName(filename);
      if (name === 'invalid') return refuseUnread(400, 'invalid_request');
      if (name === 'unsupported') return refuseUnread(415, 'unsupported_format');
      const limit = MAX_BYTES[name.format];
      // Read up to the limit before answering, as for every refusal (R-0001/F3), so a client that writes its whole body first still
      // gets the 413: answering at once and closing reset the connection under a 100 MiB upload (CI run 44804128614).
      if (contentLength !== null && contentLength > limit) return refuseUnread(413, 'file_too_large', limit);

      // Before anything is written: the volume must hold this job's reservation and the jobs already queued, plus headroom.
      const expected = reservationFor(contentLength ?? limit, name.format);
      const reserved = Number((reservedByLiveJobs.get() as { bytes: number }).bytes);
      if ((await freeBytes(dataRoot)) - reserved < expected + DISK_HEADROOM_BYTES) return refuseUnread(507, 'disk_full', limit);

      const jobId = newId();
      const bookId = newId();
      let published = false;
      let replaced: string[] = [];
      try {
        await mkdir(stagingDir(dataRoot, jobId));
        const staged = await stage(jobId, reader, received, limit);
        if ('kind' in staged) return staged;

        const outcome = inTransaction<ImportOutcome>(db, () => {
          const existing = findLive.get(profileId, staged.hash) as { id: string } | undefined;
          if (existing) return { kind: 'duplicate', data: { duplicate_of: existing.id } };
          // A failed or canceled import of the same bytes is replaced by this one (DES-0001, Risks: retry is import again), and so is a
          // retryable failure's kept original (DES-0002, Failure).
          replaced = (keptOriginals.all(profileId, staged.hash) as { id: string }[]).map((row) => row.id);
          dropFailed.run(profileId, staged.hash);
          const at = new Date(now()).toISOString();
          insertBook.run(bookId, profileId, name.format, staged.hash, staged.size, name.filename, name.title, at);
          insertJob.run(jobId, bookId, reservationFor(staged.size, name.format), at);
          return { kind: 'accepted', data: { import_id: jobId, book_id: bookId, state: 'validating' } };
        });
        published = outcome.kind === 'accepted';
        for (const id of replaced) await removeTree(stagingDir(dataRoot, id)).catch(() => undefined);
        if (published) wake();
        return outcome;
      } catch (error) {
        if (isDiskFull(error)) return await refuseUnread(507, 'disk_full', limit);
        throw error;
      } finally {
        // Everything but an accepted import leaves nothing in staging/ (I2). A failed delete is left to the next start's reconcile.
        if (!published) await removeTree(stagingDir(dataRoot, jobId)).catch(() => undefined);
      }
    },
  };
}

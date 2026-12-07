// The job runner and start-up reconcile (DES-0001 and DES-0002, "Failure, retry, conflict, concurrency and recovery"; I1, I2, I7, I9).
//
// The runner is in-process and runs one job at a time. A job goes `running`, the worker is spawned (worker-process.ts), and on
// success the manifest is validated, the original and the prepared output are moved into books/<id>/, and then, in one
// transaction, the book becomes `ready` and the job `succeeded`. On a rejection, a timeout or a crash the book is `failed`
// with its error_code, the job is `failed`, and the staging and work folders are deleted. A move or commit failure leaves the
// book not ready and cleans up. Stopping kills the running worker and leaves its job `running`: the next start requeues it.
//
// DES-0002: a failure that is not a verdict on the file (processing_timeout, processing_failed, disk_full) keeps
// staging/<job_id>/original and its reservation (jobs.keeps_original) until Retry, Discard or a re-import of the same file.
// cancel() stops a queued or running job, or discards a kept original; retry() requeues a kept one with a fresh set of attempts.
import { lstat, mkdir, open, readFile, readdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  EPUB_LIMITS,
  TXT_NORMALISATION,
  isRetryableFailure,
  normaliseTxtV1,
  rejectionFor,
  type BookFormat,
  type EpubManifestV1,
  type ErrorCode,
  type PdfManifestV1,
  type PdfOutlineEntry,
  type TxtManifestV1,
} from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { parseId } from './ids.ts';
import { createKeyWriter } from './library-search.ts';
import {
  assertPlainStorageFolders,
  bookDir,
  bookOriginal,
  preparedDir,
  removeTree,
  stagedOriginal,
  stagingDir,
  workDir,
} from './storage.ts';
import { storagePath } from './paths.ts';
import { WORKER_EXIT_REJECTED, runWorker, workerCommand, type WorkerOutcome, type WorkerCommand } from './worker-process.ts';

/** A job interrupted this many times (a crash or a stop while it ran) is failed with `processing_failed` instead of retried. */
export const MAX_ATTEMPTS = 3;

const MANIFEST_KEYS = ['content_version', 'format', 'normalisation', 'schema_version', 'text_length', 'title_guess'];
const MAX_MANIFEST_BYTES = 4096;
const MAX_REJECTION_BYTES = 1024;

const errnoOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? 'error';
const isDiskFull = (error: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes(errnoOf(error));

type JobRow = { id: string; book_id: string; format: BookFormat };
export type BookRow = { id: string; content_hash: string; byte_size: number; format: BookFormat };

export type RunnerOptions = {
  db: DatabaseSync;
  dataRoot: string;
  now?: () => number;
  /** One line per notable event: codes and internal IDs only, never a path, a file name or text. Defaults to the console (stderr). */
  log?: (line: string) => void;
  /** Runs the worker for a job. Defaults to the real permission-restricted process. */
  runWorker?: (input: { command: WorkerCommand; signal: AbortSignal }) => Promise<WorkerOutcome>;
  /** Builds the worker's command line. Defaults to workerCommand(). */
  workerCommand?: (input: { format: BookFormat; original: string; workDir: string }) => WorkerCommand;
  /** Moves a file into place. Defaults to fs.rename; failure injection replaces it. */
  rename?: (from: string, to: string) => Promise<void>;
  /** The one worker slot, shared with a restore's preparation (DES-0005). Defaults to a slot of the runner's own. */
  slot?: WorkerSlot;
};

/**
 * One worker at a time (DES-0005, restore lifecycle: each original goes through the isolated worker "sharing the import runner's
 * worker slot"). `run` waits for the slot, runs `task`, and frees the slot however it ends.
 */
export type WorkerSlot = { run<T>(task: () => Promise<T>): Promise<T> };

export function createWorkerSlot(): WorkerSlot {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run(task) {
      const result = tail.then(task);
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

/** cancel()'s answer: done, no such import, or one that cannot be cancelled (ready, rejected or already canceled). */
export type CancelOutcome = 'canceled' | 'not_found' | 'not_cancelable';
/** retry()'s answer: requeued, no such import, or one that cannot be retried (not a retryable failure, or its original is gone). */
export type RetryOutcome = 'queued' | 'not_found' | 'not_retryable';

export type JobRunner = {
  /** Starts working through the queued jobs, if it is not already. */
  wake(): void;
  /** Cancels a queued or running import, or discards a retryable failure's kept original (DES-0002, Behaviour 2, Failure). */
  cancel(jobId: string): Promise<CancelOutcome>;
  /** Requeues a retryable failure whose original is kept, with a fresh set of attempts (DES-0002, Failure). */
  retry(jobId: string): Promise<RetryOutcome>;
  /** Resolves when no job is running and none is queued (or the runner has stopped). */
  idle(): Promise<void>;
  /** Kills the running worker, waits for the runner to let go of the database, and refuses further work. */
  stop(): Promise<void>;
};

type Attempt = { kind: 'published' } | { kind: 'failed'; code: ErrorCode } | { kind: 'interrupted' };

const failed = (code: ErrorCode): Attempt => ({ kind: 'failed', code });

export class PreparedOutputError extends Error {}

/** fs.rename, retried briefly when Windows says a file is busy (a virus scanner or an indexer holding it for a moment). */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(errnoOf(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/** Flushes a file to disk. The worker cannot (fsync is denied under the permission model), so what it wrote is flushed here. */
export async function flush(file: string): Promise<void> {
  const handle = await open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function regularFile(file: string, maxBytes: number): Promise<boolean> {
  try {
    const stats = await lstat(file);
    return stats.isFile() && stats.size <= maxBytes;
  } catch {
    return false;
  }
}

/** The worker's TXT output is not trusted: a manifest of exactly the documented shape, for this book, and a text that matches it. */
async function validateTxt(work: string, book: BookRow): Promise<TxtManifestV1> {
  const manifestFile = path.join(work, 'manifest.json');
  const textFile = path.join(work, 'text.txt');
  if (!(await regularFile(manifestFile, MAX_MANIFEST_BYTES))) throw new PreparedOutputError('no usable manifest');
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new PreparedOutputError('the manifest does not parse');
  }
  const shaped =
    typeof manifest === 'object' &&
    manifest !== null &&
    !Array.isArray(manifest) &&
    Object.keys(manifest).sort().join() === MANIFEST_KEYS.join() &&
    manifest.format === 'txt' &&
    manifest.schema_version === 1 &&
    manifest.normalisation === TXT_NORMALISATION &&
    manifest.content_version === book.content_hash &&
    manifest.title_guess === null &&
    Number.isSafeInteger(manifest.text_length) &&
    (manifest.text_length as number) > 0;
  if (!shaped) throw new PreparedOutputError('the manifest is not the one for this book');
  if (!(await regularFile(textFile, 4 * book.byte_size + 1024))) throw new PreparedOutputError('no usable text');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(textFile));
  } catch {
    throw new PreparedOutputError('the text is not UTF-8');
  }
  if (text.length !== manifest.text_length || normaliseTxtV1(text) !== text) throw new PreparedOutputError('the text does not match its manifest');
  return manifest as TxtManifestV1;
}

const EPUB_MANIFEST_KEYS = ['author_guess', 'content_version', 'cover', 'direction', 'format', 'language', 'reading_order', 'resources', 'schema_version', 'title_guess'];
const PDF_MANIFEST_KEYS = ['author_guess', 'content_version', 'format', 'has_text', 'outline', 'page_count', 'schema_version', 'title_guess'];
const FILE_KEY = /^r\d{5}$/;
/** The only types the worker stores (worker/epub.ts); anything else in a manifest means the output is not to be trusted. */
const STORED_TYPES =
  /^(application\/xhtml\+xml|application\/xml|image\/svg\+xml|text\/css|image\/(png|jpeg|gif|webp)|font\/(otf|ttf|woff|woff2|sfnt|collection)|application\/(font-woff|font-woff2|font-sfnt|vnd\.ms-opentype|x-font-ttf|x-font-otf|x-font-truetype|x-font-opentype)|(audio|video)\/[a-z0-9.+-]{1,50}|application\/octet-stream)$/;
const BCP47 = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
const EPUB_WORK_ENTRIES = new Set(['r', 'publication.json', 'manifest.json', 'cover']);
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const PUBLICATION_MAX_BYTES = 16 * 1024 * 1024;
const PDF_MANIFEST_MAX_BYTES = 1024 * 1024;
const EPUB_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).sort().join() === keys.join();
const optionalText = (value: unknown, max: number): boolean => value === null || (typeof value === 'string' && value.length > 0 && value.length <= max);

async function readJson(file: string, maxBytes: number, what: string): Promise<unknown> {
  if (!(await regularFile(file, maxBytes))) throw new PreparedOutputError(`no usable ${what}`);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    throw new PreparedOutputError(`the ${what} does not parse`);
  }
}

/** The worker's EPUB output, checked as untrusted: shape, this book's hash, every resource's file at its size, the reading order and cover among them. */
async function validateEpub(work: string, book: BookRow): Promise<EpubManifestV1> {
  const manifest = await readJson(path.join(work, 'manifest.json'), EPUB_MANIFEST_MAX_BYTES, 'manifest');
  if (!isRecord(manifest) || !hasKeys(manifest, EPUB_MANIFEST_KEYS)) throw new PreparedOutputError('the manifest is not an EPUB manifest');
  const { resources, reading_order: order } = manifest;
  const shaped =
    manifest.format === 'epub' &&
    manifest.schema_version === 1 &&
    manifest.content_version === book.content_hash &&
    optionalText(manifest.title_guess, 500) &&
    optionalText(manifest.author_guess, 500) &&
    optionalText(manifest.language, 35) &&
    (manifest.language === null || BCP47.test(manifest.language as string)) &&
    (manifest.direction === null || manifest.direction === 'ltr' || manifest.direction === 'rtl') &&
    Array.isArray(resources) &&
    resources.length > 0 &&
    resources.length <= EPUB_LIMITS.entries &&
    Array.isArray(order) &&
    order.length > 0;
  if (!shaped) throw new PreparedOutputError('the manifest is not the one for this book');
  const hrefs = new Set<string>();
  const keys = new Set<string>();
  let total = 0;
  for (const resource of resources as unknown[]) {
    if (!isRecord(resource) || !hasKeys(resource, ['byte_size', 'file_key', 'href', 'media_type'])) throw new PreparedOutputError('a resource is malformed');
    const { href, file_key: key, media_type: type, byte_size: size } = resource;
    if (typeof href !== 'string' || href.length < 1 || href.length > 1024 || hrefs.has(href)) throw new PreparedOutputError('a resource href is unusable');
    if (typeof key !== 'string' || !FILE_KEY.test(key) || keys.has(key)) throw new PreparedOutputError('a resource key is unusable');
    if (typeof type !== 'string' || !STORED_TYPES.test(type)) throw new PreparedOutputError('a resource type is not one the worker stores');
    if (!Number.isSafeInteger(size) || (size as number) < 0) throw new PreparedOutputError('a resource size is unusable');
    let stats;
    try {
      stats = await lstat(path.join(work, 'r', key));
    } catch {
      throw new PreparedOutputError('a resource file is missing');
    }
    if (!stats.isFile() || stats.size !== size) throw new PreparedOutputError('a resource file is not what the manifest says');
    total += size as number;
    hrefs.add(href);
    keys.add(key);
  }
  if (total > EPUB_LIMITS.expandedBytes) throw new PreparedOutputError('the prepared book is larger than the limit');
  if (!(order as unknown[]).every((href) => typeof href === 'string' && hrefs.has(href))) throw new PreparedOutputError('the reading order names a missing resource');
  if (manifest.cover !== null) {
    if (typeof manifest.cover !== 'string' || !keys.has(manifest.cover) || !(await regularFile(path.join(work, 'cover'), COVER_MAX_BYTES))) {
      throw new PreparedOutputError('the cover is not one of the resources');
    }
  }
  // Only the listed files are published: nothing else the worker left in its folder moves into prepared/.
  if ((await readdir(work)).some((name) => !EPUB_WORK_ENTRIES.has(name))) throw new PreparedOutputError('the work folder holds an unexpected file');
  if ((await readdir(path.join(work, 'r'))).some((name) => !keys.has(name))) throw new PreparedOutputError('a resource file is not in the manifest');
  const publication = await readJson(path.join(work, 'publication.json'), PUBLICATION_MAX_BYTES, 'publication manifest');
  if (!isRecord(publication) || !Array.isArray(publication.readingOrder)) throw new PreparedOutputError('the publication manifest has no reading order');
  return manifest as unknown as EpubManifestV1;
}

function validOutline(entries: unknown, pageCount: number, depth: number, count: { n: number }): entries is PdfOutlineEntry[] {
  if (!Array.isArray(entries) || depth > 7) return false;
  return entries.every((entry) => {
    count.n += 1;
    return (
      count.n <= 1000 &&
      isRecord(entry) &&
      hasKeys(entry, ['children', 'page', 'title']) &&
      typeof entry.title === 'string' &&
      entry.title.length > 0 &&
      entry.title.length <= 500 &&
      (entry.page === null || (Number.isSafeInteger(entry.page) && (entry.page as number) >= 1 && (entry.page as number) <= pageCount)) &&
      validOutline(entry.children, pageCount, depth + 1, count)
    );
  });
}

/** The worker's PDF output, checked as untrusted. */
async function validatePdf(work: string, book: BookRow): Promise<PdfManifestV1> {
  const manifest = await readJson(path.join(work, 'manifest.json'), PDF_MANIFEST_MAX_BYTES, 'manifest');
  const shaped =
    isRecord(manifest) &&
    hasKeys(manifest, PDF_MANIFEST_KEYS) &&
    manifest.format === 'pdf' &&
    manifest.schema_version === 1 &&
    manifest.content_version === book.content_hash &&
    Number.isSafeInteger(manifest.page_count) &&
    (manifest.page_count as number) >= 1 &&
    typeof manifest.has_text === 'boolean' &&
    optionalText(manifest.title_guess, 500) &&
    optionalText(manifest.author_guess, 500) &&
    validOutline(manifest.outline, manifest.page_count as number, 0, { n: 0 });
  if (!shaped) throw new PreparedOutputError('the manifest is not the one for this book');
  return manifest as unknown as PdfManifestV1;
}

/** Every file under a folder, for flushing. */
export async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}

/** What a book's validated prepared output says about it, as its ready row and its resources record it. */
export type PreparedRecord = {
  textLength: number | null;
  title: string | null;
  author: string | null;
  language: string | null;
  hasCover: boolean;
  resources: EpubManifestV1['resources'];
};

/**
 * Checks the worker's output in `work` for `book` as untrusted (its manifest is the one for this book's hash, every file is what the
 * manifest says) and returns what the book's row will record. Throws PreparedOutputError for output that is not to be trusted.
 */
export async function validatePreparedOutput(work: string, book: BookRow): Promise<PreparedRecord> {
  if (book.format === 'txt') {
    const manifest = await validateTxt(work, book);
    return { textLength: manifest.text_length, title: null, author: null, language: null, hasCover: false, resources: [] };
  }
  const epub = book.format === 'epub' ? await validateEpub(work, book) : null;
  const pdf = book.format === 'pdf' ? await validatePdf(work, book) : null;
  const found = epub ?? pdf;
  if (found === null) throw new PreparedOutputError('unknown format');
  return { textLength: null, title: found.title_guess, author: found.author_guess, language: epub?.language ?? null, hasCover: epub?.cover != null, resources: epub?.resources ?? [] };
}

/**
 * Moves validated output from `work` to `prepared`, a book folder's prepared/ that does not exist yet: a TXT's text.txt and
 * manifest.json; for an EPUB or PDF the whole work folder (r/<file_key>, publication.json, cover and manifest.json). Not flushed here.
 */
export async function movePreparedOutput(format: BookFormat, work: string, prepared: string, move: (from: string, to: string) => Promise<void> = renameWithRetry): Promise<void> {
  if (format === 'txt') {
    await mkdir(prepared);
    await move(path.join(work, 'text.txt'), path.join(prepared, 'text.txt'));
    await move(path.join(work, 'manifest.json'), path.join(prepared, 'manifest.json'));
    return;
  }
  await move(work, prepared);
}

export function createJobRunner(options: RunnerOptions): JobRunner {
  const { db, dataRoot } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const run = options.runWorker ?? runWorker;
  const commandFor = options.workerCommand ?? workerCommand;
  const move = options.rename ?? renameWithRetry;
  const slot = options.slot ?? createWorkerSlot();
  const iso = (): string => new Date(now()).toISOString();

  const nextQueued = db.prepare(
    "SELECT jobs.id AS id, jobs.book_id AS book_id, books.format AS format FROM jobs JOIN books ON books.id = jobs.book_id WHERE jobs.state = 'queued' ORDER BY jobs.created_at, jobs.rowid LIMIT 1",
  );
  const bookOf = db.prepare('SELECT id, content_hash, byte_size, format FROM books WHERE id = ?');
  const jobState = db.prepare('SELECT state FROM jobs WHERE id = ?');
  const startJob = db.prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'");
  const processingBook = db.prepare("UPDATE books SET state = 'processing' WHERE id = ? AND state = 'validating'");
  const readyBook = db.prepare(
    `UPDATE books SET state = 'ready', text_length = ?, error_code = NULL, source_title = COALESCE(?, source_title), source_author = ?, language = ?, has_cover = ?
      WHERE id = ? AND state = 'processing'`,
  );
  // The title and author the book now shows are searchable and sortable from the moment it is ready (DES-0004, Data ownership).
  const keyWriter = createKeyWriter(db);
  const insertResource = db.prepare('INSERT INTO book_resources (book_id, href, file_key, media_type, byte_size) VALUES (?, ?, ?, ?, ?)');
  const succeedJob = db.prepare("UPDATE jobs SET state = 'succeeded', finished_at = ? WHERE id = ? AND state = 'running'");
  const failBook = db.prepare("UPDATE books SET state = 'failed', error_code = ?, text_length = NULL WHERE id = ? AND state IN ('validating', 'processing')");
  const failJob = db.prepare("UPDATE jobs SET state = 'failed', error_code = ?, finished_at = ?, keeps_original = ? WHERE id = ? AND state IN ('queued', 'running')");
  const controlRow = db.prepare(
    'SELECT jobs.id AS id, jobs.book_id AS book_id, jobs.state AS state, jobs.keeps_original AS keeps_original, books.profile_id AS profile_id FROM jobs JOIN books ON books.id = jobs.book_id WHERE jobs.id = ?',
  );
  const cancelJob = db.prepare("UPDATE jobs SET state = 'canceled', keeps_original = 0, finished_at = ? WHERE id = ?");
  const cancelBook = db.prepare("UPDATE books SET state = 'canceled' WHERE id = ? AND state IN ('validating', 'processing', 'failed')");
  const requeueJob = db.prepare(
    "UPDATE jobs SET state = 'queued', attempts = 0, error_code = NULL, keeps_original = 0, started_at = NULL, finished_at = NULL WHERE id = ? AND state = 'failed' AND keeps_original = 1",
  );
  const requeueBook = db.prepare("UPDATE books SET state = 'validating', error_code = NULL WHERE id = ? AND state = 'failed'");

  let stopping = false;
  // `active` is true from wake() until drain() has seen an empty queue, with no await between that check and clearing it, so
  // a wake() that is ignored because the loop is active is always followed by one more look at the queue.
  let active = false;
  let loop: Promise<void> = Promise.resolve();
  let current: { jobId: string; controller: AbortController } | null = null;

  async function readRejection(work: string): Promise<ErrorCode> {
    const file = path.join(work, 'error.json');
    if (!(await regularFile(file, MAX_REJECTION_BYTES))) return 'processing_failed';
    try {
      return rejectionFor((JSON.parse(await readFile(file, 'utf8')) as { code?: unknown } | null)?.code) ?? 'processing_failed';
    } catch {
      return 'processing_failed';
    }
  }

  /** The ready commit: the book, its metadata and resources, and the job, in one transaction (I1, I7). */
  function commitReady(job: JobRow, book: BookRow, fields: { textLength: number | null; title: string | null; author: string | null; language: string | null; hasCover: boolean }, resources: EpubManifestV1['resources'] = []): void {
    inTransaction(db, () => {
      const changed = readyBook.run(fields.textLength, fields.title, fields.author, fields.language, fields.hasCover ? 1 : 0, book.id).changes;
      if (Number(changed) !== 1) throw new Error('the book is no longer being processed');
      keyWriter.refresh(book.id);
      for (const resource of resources) insertResource.run(book.id, resource.href, resource.file_key, resource.media_type, resource.byte_size);
      succeedJob.run(iso(), job.id);
    });
  }

  /** Moves the validated output into books/<id>/ and publishes the book. */
  async function publish(job: JobRow, book: BookRow, work: string): Promise<Attempt> {
    const target = bookDir(dataRoot, book.id);
    const prepared = preparedDir(dataRoot, book.id);
    const record = await validatePreparedOutput(work, book);
    await removeTree(target); // what an interrupted earlier attempt left
    await mkdir(target);
    await move(stagedOriginal(dataRoot, job.id), bookOriginal(dataRoot, book.id));
    await movePreparedOutput(book.format, work, prepared, move);
    // I1 across a power cut: the files the ready row will promise are on disk before it commits.
    for (const file of [bookOriginal(dataRoot, book.id), ...(await filesUnder(prepared))]) await flush(file);
    commitReady(job, book, record, record.resources);
    return { kind: 'published' };
  }

  async function attempt(job: JobRow, book: BookRow, signal: AbortSignal): Promise<Attempt> {
    const original = stagedOriginal(dataRoot, job.id);
    const work = workDir(dataRoot, job.id);
    if (!(await regularFile(original, Number.MAX_SAFE_INTEGER))) return failed('processing_failed');
    await removeTree(work);
    await mkdir(work);
    // A restore being prepared may hold the worker slot: the import waits its turn (DES-0005).
    const outcome = await slot.run(() => (signal.aborted ? Promise.resolve<WorkerOutcome>({ kind: 'aborted' }) : run({ command: commandFor({ format: book.format, original, workDir: work }), signal })));
    switch (outcome.kind) {
      case 'aborted':
        return { kind: 'interrupted' };
      case 'timeout':
        return failed('processing_timeout');
      case 'output_cap':
      case 'spawn_failed':
        return failed('processing_failed');
      case 'exited':
        if (outcome.code === WORKER_EXIT_REJECTED) return failed(await readRejection(work));
        if (outcome.code !== 0) return failed('processing_failed');
        return publish(job, book, work);
    }
  }

  /**
   * Records the failure. A rejection of the file deletes this job's staging and work folders and any half-moved books/<id>/ (I2,
   * I9); a retryable failure keeps staging/<job_id>/original for Retry or Discard (DES-0002, Failure). A job cancelled meanwhile
   * is left canceled and cleaned up whole.
   */
  async function recordFailure(job: JobRow, code: ErrorCode): Promise<void> {
    // A retryable failure after the original was moved into books/<id>/ (a later move, a flush or the commit failed) moves it back,
    // so Retry and Discard can work on it (R1-F3 of T-0010's review). If that fails too, the import keeps nothing.
    if (isRetryableFailure(code) && !existsSync(stagedOriginal(dataRoot, job.id)) && existsSync(bookOriginal(dataRoot, job.book_id))) {
      try {
        await mkdir(stagingDir(dataRoot, job.id), { recursive: true });
        await move(bookOriginal(dataRoot, job.book_id), stagedOriginal(dataRoot, job.id));
      } catch (error) {
        log(`Readnest import ${job.id} could not keep its original for Retry (${errnoOf(error)})`);
      }
    }
    const keep = isRetryableFailure(code) && existsSync(stagedOriginal(dataRoot, job.id));
    const recorded = inTransaction(db, () => {
      failBook.run(code, job.book_id);
      return Number(failJob.run(code, iso(), keep ? 1 : 0, job.id).changes) === 1;
    });
    log(`Readnest import ${job.id} failed: ${code}`);
    await cleanUp(job, { staging: !(recorded && keep) });
  }

  async function cleanUp(job: { id: string; book_id: string }, { books = true, staging = true } = {}): Promise<void> {
    const targets = [workDir(dataRoot, job.id), ...(staging ? [stagingDir(dataRoot, job.id)] : []), ...(books ? [bookDir(dataRoot, job.book_id)] : [])];
    // A folder that cannot be deleted now (a Windows file lock) is deleted by the next start's reconcile.
    await Promise.all(targets.map((target) => removeTree(target).catch(() => undefined)));
  }

  async function runJob(job: JobRow): Promise<void> {
    const book = bookOf.get(job.book_id) as BookRow | undefined;
    if (!book) return;
    const started = inTransaction(db, () => {
      if (Number(startJob.run(iso(), job.id).changes) !== 1) return false;
      processingBook.run(job.book_id);
      return true;
    });
    if (!started) return;

    const controller = new AbortController();
    current = { jobId: job.id, controller };
    let result: Attempt;
    try {
      result = await attempt(job, book, controller.signal);
    } catch (error) {
      if ((jobState.get(job.id) as { state: string } | undefined)?.state === 'canceled') {
        result = { kind: 'interrupted' };
      } else {
        log(`Readnest import ${job.id} could not be completed (${error instanceof PreparedOutputError ? 'unusable output' : errnoOf(error)})`);
        result = failed(isDiskFull(error) ? 'disk_full' : 'processing_failed');
      }
    } finally {
      current = null;
    }

    if (result.kind === 'interrupted') {
      // Cancelled: the job discards its output (DES-0002, Failure). Stopped: the job stays `running` and the next start requeues it.
      if ((jobState.get(job.id) as { state: string } | undefined)?.state === 'canceled') await cleanUp(job);
      return;
    }
    if (result.kind === 'failed') await recordFailure(job, result.code);
    else await cleanUp(job, { books: false });
  }

  async function drain(): Promise<void> {
    try {
      while (!stopping) {
        const job = nextQueued.get() as JobRow | undefined;
        if (!job) return;
        try {
          await runJob(job);
        } catch (error) {
          // The failure could not even be recorded (the database refused a write). Leave the job for the next start.
          log(`Readnest import ${job.id} stopped the runner (${errnoOf(error)})`);
          return;
        }
      }
    } finally {
      active = false;
    }
  }

  function wake(): void {
    if (active || stopping) return;
    active = true;
    loop = drain();
  }

  return {
    wake,
    async cancel(jobId) {
      // Decided inside one transaction (BEGIN IMMEDIATE): whichever of the cancel and the job's own end commits first wins.
      const outcome = inTransaction(db, (): CancelOutcome | 'discarded' => {
        const row = controlRow.get(jobId) as { id: string; book_id: string; state: string; keeps_original: number } | undefined;
        if (!row) return 'not_found';
        const discard = row.state === 'failed' && row.keeps_original === 1;
        if (!['queued', 'running'].includes(row.state) && !discard) return 'not_cancelable';
        cancelJob.run(iso(), jobId);
        cancelBook.run(row.book_id);
        return discard ? 'discarded' : 'canceled';
      });
      if (outcome === 'not_found' || outcome === 'not_cancelable') return outcome;
      if (current?.jobId === jobId) current.controller.abort(); // the running job sees it canceled and cleans up after itself
      else {
        const row = controlRow.get(jobId) as { book_id: string } | undefined;
        if (row) await cleanUp({ id: jobId, book_id: row.book_id });
      }
      log(`Readnest import ${jobId} ${outcome === 'discarded' ? 'discarded' : 'canceled'}`);
      return 'canceled';
    },
    async retry(jobId) {
      const row = controlRow.get(jobId) as { book_id: string; state: string; keeps_original: number } | undefined;
      if (!row) return 'not_found';
      if (!existsSync(stagedOriginal(dataRoot, jobId))) return 'not_retryable';
      const requeued = inTransaction(db, () => {
        if (Number(requeueJob.run(jobId).changes) !== 1) return false;
        requeueBook.run(row.book_id);
        return true;
      });
      if (!requeued) return 'not_retryable';
      log(`Readnest import ${jobId} retried`);
      wake();
      return 'queued';
    },
    async idle() {
      while (active) await loop;
    },
    async stop() {
      stopping = true;
      current?.controller.abort();
      while (active) await loop;
    },
  };
}

export type ReconcileReport = { requeued: number; failed: number; foldersRemoved: number };

/**
 * Start-up reconcile, before serving (DES-0001, DES-0002). Jobs left `running` go back to `queued` with attempts + 1, and at
 * MAX_ATTEMPTS they become `failed` with `processing_failed`, a retryable failure that keeps its staged original (DES-0002 overrides
 * DES-0001 I2 for that folder). A book still in flight with no job to finish it is failed.
 * Staging folders with no queued job and no kept original, and every work folder, are deleted, and so is every books/<id>/ whose book is not `ready`. Only
 * folders named by one of Readnest's own IDs (what it makes) are ever deleted; any other entry in those folders is not
 * Readnest's and is left alone (R-0001/F1). Each folder removed is reported to `log`. A storage folder that is a link or a file
 * is refused (DataFolderError) before anything is changed (R-0001's review of T-0007, F2).
 */
export async function reconcile({ db, dataRoot, now = Date.now, log = () => undefined }: { db: DatabaseSync; dataRoot: string; now?: () => number; log?: (line: string) => void }): Promise<ReconcileReport> {
  // A link in place of staging/, work/ or books/ would take the deletes below outside the data folder.
  assertPlainStorageFolders(dataRoot);
  const at = new Date(now()).toISOString();
  const report: ReconcileReport = { requeued: 0, failed: 0, foldersRemoved: 0 };

  inTransaction(db, () => {
    const interrupted = db.prepare("SELECT id, book_id, attempts FROM jobs WHERE state = 'running'").all() as { id: string; book_id: string; attempts: number }[];
    for (const job of interrupted) {
      const attempts = job.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        const keep = existsSync(stagedOriginal(dataRoot, job.id)) ? 1 : 0;
        db.prepare("UPDATE jobs SET state = 'failed', attempts = ?, error_code = 'processing_failed', finished_at = ?, keeps_original = ? WHERE id = ?").run(attempts, at, keep, job.id);
        db.prepare("UPDATE books SET state = 'failed', error_code = 'processing_failed', text_length = NULL WHERE id = ? AND state IN ('validating', 'processing')").run(job.book_id);
        report.failed += 1;
      } else {
        db.prepare("UPDATE jobs SET state = 'queued', attempts = ?, started_at = NULL WHERE id = ?").run(attempts, job.id);
        db.prepare("UPDATE books SET state = 'validating' WHERE id = ? AND state = 'processing'").run(job.book_id);
        report.requeued += 1;
      }
    }
    const orphans = db
      .prepare(
        `UPDATE books SET state = 'failed', error_code = 'processing_failed'
          WHERE state IN ('importing', 'validating', 'processing')
            AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.book_id = books.id AND jobs.state IN ('queued', 'running'))`,
      )
      .run();
    report.failed += Number(orphans.changes);
  });

  const queued = new Set((db.prepare("SELECT id FROM jobs WHERE state = 'queued' OR keeps_original = 1").all() as { id: string }[]).map((row) => row.id));
  // The folder of a book being deleted is the cleanup's to remove, files first and rows last, with its failure recorded (DES-0004, I24).
  const wanted = new Set((db.prepare("SELECT id FROM books WHERE state IN ('ready', 'deleting')").all() as { id: string }[]).map((row) => row.id));

  const sweep = async (folder: 'staging' | 'work' | 'books', keep: (id: string) => boolean): Promise<void> => {
    const base = storagePath(dataRoot, folder);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      // Only a folder named by one of Readnest's IDs is Readnest's. A file, a link, or any other name was put there by someone
      // else and stays: the data folder may be shared with other things.
      if (!entry.isDirectory() || parseId(entry.name) !== entry.name || keep(entry.name)) continue;
      try {
        await removeTree(path.join(base, entry.name));
        report.foldersRemoved += 1;
        log(`Readnest removed ${folder}/${entry.name}, left over from an import that did not finish.`);
      } catch (error) {
        log(`Readnest start-up could not remove a leftover in ${folder}/ (${errnoOf(error)})`);
      }
    }
  };
  await sweep('staging', (id) => queued.has(id));
  // No worker is running before the runner starts, so nothing in work/ is wanted; a requeued job starts from an empty folder.
  await sweep('work', () => false);
  await sweep('books', (id) => wanted.has(id));
  // A kept original that is gone (removed by hand, say) cannot be retried: the job stops reserving space for it.
  const kept = db.prepare("SELECT id FROM jobs WHERE keeps_original = 1").all() as { id: string }[];
  for (const row of kept) {
    if (!existsSync(stagedOriginal(dataRoot, row.id))) db.prepare("UPDATE jobs SET keeps_original = 0 WHERE id = ?").run(row.id);
  }
  return report;
}

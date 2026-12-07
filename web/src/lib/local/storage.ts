// Where books live on disk (DES-0001, "Data ownership", Files):
//   <root>/staging/<job_id>/original      the upload, streamed, size-capped and fsynced before its job row commits
//   <root>/work/<job_id>/                 the worker's only writable folder
//   <root>/books/<book_id>/original       moved into place before the ready commit
//   <root>/books/<book_id>/prepared/      TXT: text.txt and manifest.json; EPUB: r/<file_key>, publication.json, cover and
//                                         manifest.json; PDF: manifest.json (DES-0002)
//   <root>/archives/<job_id>/             a backup or restore job's files (DES-0005): backup.tar.part, then backup.tar; or
//                                         upload.tar, books/<book_id>/ (staged as books/<id>/ is) and staged.json
// Every path is built from a parsed internal UUID through storagePath(), which re-checks that it stays inside the root. No
// client-supplied name, path or ID selects a location (D-025); a caller holding a client's ID parses it with parseId() first.
import { lstatSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { parseId } from './ids.ts';
import { DataFolderError, storagePath } from './paths.ts';

function internalId(id: string): string {
  const parsed = parseId(id);
  if (parsed === null || parsed !== id) throw new Error('A storage location needs an internal ID (a lower-case UUID)');
  return parsed;
}

export const stagingDir = (root: string, jobId: string): string => storagePath(root, 'staging', internalId(jobId));
export const stagedOriginal = (root: string, jobId: string): string => storagePath(root, 'staging', internalId(jobId), 'original');
export const workDir = (root: string, jobId: string): string => storagePath(root, 'work', internalId(jobId));
export const bookDir = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId));
export const bookOriginal = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'original');
export const preparedDir = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'prepared');
export const preparedText = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'prepared', 'text.txt');
export const preparedManifest = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'prepared', 'manifest.json');
/** An EPUB's Readium manifest: its reading order and contents (DES-0002, Data ownership). */
export const preparedPublication = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'prepared', 'publication.json');
/** An EPUB's cover image, when its package declares a usable one (DES-0002, Data ownership). */
export const preparedCover = (root: string, bookId: string): string => storagePath(root, 'books', internalId(bookId), 'prepared', 'cover');

/** A backup or restore job's folder (DES-0005, Data ownership). */
export const archiveDir = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId));
/** A backup being written; renamed to backup.tar once it is complete and flushed. */
export const backupPart = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId), 'backup.tar.part');
export const backupFile = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId), 'backup.tar');
/** A restore's uploaded archive, kept until every book is staged (DES-0005, restore lifecycle). */
export const restoreUpload = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId), 'upload.tar');
/** A restore's staged books, each laid out as books/<id>/ is: original and prepared/. */
export const stagedBooksDir = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId), 'books');
export const stagedBookDir = (root: string, jobId: string, bookId: string): string => storagePath(root, 'archives', internalId(jobId), 'books', internalId(bookId));
export const stagedBookOriginal = (root: string, jobId: string, bookId: string): string => storagePath(root, 'archives', internalId(jobId), 'books', internalId(bookId), 'original');
export const stagedPrepared = (root: string, jobId: string, bookId: string): string => storagePath(root, 'archives', internalId(jobId), 'books', internalId(bookId), 'prepared');
/** What a staged restore will write: the library's records under their new IDs, checked against the staged books. */
export const stagedPlan = (root: string, jobId: string): string => storagePath(root, 'archives', internalId(jobId), 'staged.json');

/** The folders every start-up makes sure exist. */
export const STORAGE_FOLDERS = ['staging', 'work', 'books', 'archives'] as const;

/**
 * Throws a DataFolderError unless `root`/staging, /work, /books, /archives and /migration-copies are each missing or a plain folder. A link or junction there
 * would send what Readnest deletes in them (start-up reconcile, failed imports) to wherever it points, outside the data folder
 * (R-0001's review of T-0007, F2); a file there would stop every import. It only reads.
 */
export function assertPlainStorageFolders(root: string): void {
  // migration-copies/ too: start-up deletes old copies in it (migration-copies.ts). It is made only when a copy is.
  for (const folder of [...STORAGE_FOLDERS, 'migration-copies']) {
    const where = storagePath(root, folder);
    const refuse = (why: string): DataFolderError =>
      new DataFolderError(`The folder "${where}" in the data folder ${why}`, 'Move it out of the data folder, or use a new empty folder for Readnest by setting READNEST_DATA_DIR.');
    let stat;
    try {
      stat = lstatSync(where);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      throw refuse(`cannot be inspected (${code ?? 'unknown error'})`);
    }
    if (stat.isSymbolicLink()) throw refuse('is a symbolic link or junction, and Readnest never deletes through a link');
    if (!stat.isDirectory()) throw refuse('is a file, not a folder');
  }
}

export function ensureStorageFolders(root: string): void {
  for (const folder of STORAGE_FOLDERS) mkdirSync(storagePath(root, folder), { recursive: true });
}

/** Deletes a file or folder tree (links are removed, never followed). A missing path is fine. Windows may briefly hold files, so it retries. */
export async function removeTree(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

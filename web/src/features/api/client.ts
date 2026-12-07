// The browser's side of the local API (DES-0001, Interfaces). Every failure is reduced to one ApiFailure with a kind the
// screens can tell apart: a session that ended (401), a runtime that is not running (the request itself failed), a revision
// conflict, and any other refusal. No Node imports: this file runs in the browser.
import type {
  Annotation,
  ApiError,
  Bookmark,
  CreateAnnotationRequest,
  UpdateAnnotationRequest,
  CreateBookmarkRequest,
  DeleteRecordRequest,
  RecordTombstone,
  UpdateBookmarkRequest,
  ApiSuccess,
  BookDeleting,
  BookDetail,
  BookListMeta,
  BookProgress,
  BookSummary,
  BookFormat,
  Collection,
  CollectionDeleted,
  CollectionMembership,
  CollectionMembershipRequest,
  CreateCollectionRequest,
  DeleteBookRequest,
  DeleteCollectionRequest,
  DeletionEntry,
  DeletionRetried,
  DirectionRecord,
  ErrorCode,
  ImportAccepted,
  ImportCanceled,
  ImportDuplicate,
  ImportRequeued,
  ImportStatus,
  LibrarySort,
  OpenedBook,
  PreferencesRecord,
  ProgressRecord,
  ProgressSaved,
  ProgressSaveRecord,
  ReadingLocator,
  ReadingStatus,
  RenameCollectionRequest,
  RetryDeletionRequest,
  SaveDirectionRequest,
  SavePreferencesRequest,
  SaveProgressRequest,
  UpdateBookRequest,
  ArchiveJob,
  ArchiveJobRequest,
  CurrentArchiveJobs,
} from '../../lib/contracts.ts';
import { bookOfPath, isBookGone, reportNotFound } from './gone-books.ts';

/**
 * What a 409 revision_conflict reports as current: the saved position of a progress save, the preferences record of a
 * preferences save, the direction record of a direction save (DES-0002, Interfaces), the collection of a rename or a delete,
 * the book of a change to its title, author, status or favourite (DES-0004, Interfaces). Each carries its revision.
 */
export type ConflictCurrent = ProgressSaveRecord<ReadingLocator> | PreferencesRecord | DirectionRecord | Bookmark | Annotation | Collection | BookDetail<BookProgress>;

export type FailureKind =
  /** 401: the session cookie is missing, expired or revoked (the user needs `npm run open`). */
  | 'session_expired'
  /** The request never got an answer: the local runtime is not running. */
  | 'runtime_stopped'
  /** 409 revision_conflict: `current` is the position saved meanwhile. */
  | 'conflict'
  /** 409 record_deleted: the bookmark or highlight was deleted, possibly in another tab; `tombstone` is what is left of it. */
  | 'deleted'
  /** 409 operation_id_reused. */
  | 'operation_reused'
  /** Any other refusal or error answer. */
  | 'http';

export class ApiFailure extends Error {
  kind: FailureKind;
  status: number;
  code: ErrorCode | null;
  current: ConflictCurrent | null;
  /** Of a `deleted` failure: the record's tombstone. */
  tombstone: RecordTombstone | null;

  constructor(kind: FailureKind, status: number, code: ErrorCode | null, current: ConflictCurrent | null = null, tombstone: RecordTombstone | null = null) {
    super(`${kind}${code === null ? '' : `: ${code}`}`);
    this.name = 'ApiFailure';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.current = current;
    this.tombstone = tombstone;
  }
}

export const isApiFailure = (value: unknown): value is ApiFailure => value instanceof ApiFailure;

/** Anything thrown while talking to the API, as an ApiFailure (an unknown error is treated as the runtime not answering). */
export function toFailure(error: unknown): ApiFailure {
  return isApiFailure(error) ? error : new ApiFailure('runtime_stopped', 0, null);
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function readJson(response: Response): Promise<unknown> {
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('json')) return null;
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function errorCodeOf(body: unknown): ErrorCode | null {
  const code = (body as Partial<ApiError> | null)?.error?.code;
  return typeof code === 'string' ? code : null;
}

/** The failure for a non-2xx answer. `body` is its parsed JSON, or null when it had none. */
export function failureFor(status: number, body: unknown): ApiFailure {
  const code = errorCodeOf(body);
  if (status === 401) return new ApiFailure('session_expired', status, code ?? 'session_expired');
  if (status === 409 && code === 'revision_conflict') {
    const current = (body as { data?: { current?: ConflictCurrent } } | null)?.data?.current;
    if (current !== undefined && current !== null && typeof current.revision === 'number') return new ApiFailure('conflict', status, code, current);
  }
  if (status === 409 && code === 'record_deleted') {
    const current = (body as { data?: { current?: Partial<RecordTombstone> } } | null)?.data?.current;
    if (current && typeof current.id === 'string' && typeof current.revision === 'number' && typeof current.deleted_at === 'string') {
      return new ApiFailure('deleted', status, code, null, { id: current.id, revision: current.revision, deleted_at: current.deleted_at });
    }
  }
  if (status === 409 && code === 'operation_id_reused') return new ApiFailure('operation_reused', status, code);
  return new ApiFailure('http', status, code);
}

/** The query of GET /api/books (DES-0004, Interfaces): what is left out is the server's default (All Books, newest added first). */
export type BookListQuery = {
  view?: 'all' | 'continue' | 'favorites';
  collection?: string;
  q?: string;
  format?: BookFormat;
  status?: ReadingStatus;
  sort?: LibrarySort;
  limit?: number;
};

/** The path of one page of the library list; an empty search is left out, and every value is percent-encoded. */
export function bookListPath(cursor: string | null, query: BookListQuery = {}): string {
  const parts: string[] = [];
  const add = (name: string, value: string | number | undefined): void => {
    if (value !== undefined && value !== '') parts.push(`${name}=${encodeURIComponent(String(value))}`);
  };
  add('view', query.view);
  add('collection', query.collection);
  add('q', query.q);
  add('format', query.format);
  add('status', query.status);
  add('sort', query.sort);
  add('limit', query.limit);
  add('cursor', cursor ?? undefined);
  return parts.length === 0 ? '/api/books' : `/api/books?${parts.join('&')}`;
}

/**
 * The file name of a `Content-Disposition: attachment` answer: its `filename*=UTF-8''…` when it has one, else its quoted `filename`;
 * null when it has neither. The name is only offered to the browser's download, which makes it safe for the PC again.
 */
export function attachmentName(header: string | null): string | null {
  if (header === null) return null;
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (extended !== null) {
    try {
      return decodeURIComponent(extended[1].trim());
    } catch {
      // A broken encoding: the plain name below is used.
    }
  }
  const plain = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header) ?? /filename\s*=\s*([^;\s]+)/i.exec(header);
  return plain === null ? null : plain[1].replace(/\\(.)/g, '$1');
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(fetchImpl: FetchLike = (input, init) => fetch(input, init)) {
  async function call(path: string, init?: RequestInit): Promise<Response> {
    // A book this tab knows was deleted is not asked about again (DES-0004, Behaviour 8): the answer is the runtime's own, without the request.
    const about = bookOfPath(path);
    if (about !== null && isBookGone(about)) throw new ApiFailure('http', 404, 'not_found');
    let response: Response;
    try {
      response = await fetchImpl(path, { credentials: 'same-origin', cache: 'no-store', ...init });
    } catch {
      throw new ApiFailure('runtime_stopped', 0, null);
    }
    if (!response.ok) {
      const failure = failureFor(response.status, await readJson(response));
      if (response.status === 404) reportNotFound(path);
      throw failure;
    }
    return response;
  }

  async function data<T>(path: string, init?: RequestInit): Promise<ApiSuccess<T, Partial<BookListMeta>>> {
    const response = await call(path, init);
    const body = (await readJson(response)) as ApiSuccess<T, Partial<BookListMeta>> | null;
    if (body === null || typeof body !== 'object' || !('data' in body)) throw new ApiFailure('http', response.status, null);
    return body;
  }

  return {
    /** Every format's entries: `progress` has the shape of the entry's format (DES-0002, Interfaces). */
    async listBooks(cursor: string | null, query: BookListQuery = {}): Promise<{ books: BookSummary<BookProgress>[]; nextCursor: string | null }> {
      const body = await data<BookSummary<BookProgress>[]>(bookListPath(cursor, query));
      return { books: body.data, nextCursor: body.meta.next_cursor ?? null };
    },

    /** The collections by name, each with the count of its ready books (DES-0004, Interfaces). */
    async listCollections(): Promise<Collection[]> {
      return (await data<Collection[]>('/api/collections')).data;
    },

    /** 409 `name_taken` and 422 `limit_reached` or `invalid_text` reject with an `http` ApiFailure carrying the code. */
    async createCollection(request: CreateCollectionRequest): Promise<Collection> {
      const body = await data<Collection>('/api/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the collection as it is now. */
    async renameCollection(id: string, request: RenameCollectionRequest): Promise<Collection> {
      const body = await data<Collection>(`/api/collections/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** Its books stay in the library. A stale revision rejects with a `conflict` ApiFailure whose `current` is the collection. */
    async deleteCollection(id: string, request: DeleteCollectionRequest): Promise<CollectionDeleted> {
      const body = await data<CollectionDeleted>(`/api/collections/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the book as it is now; 404 for a book that is not ready. */
    async updateBook(id: string, request: UpdateBookRequest): Promise<BookDetail<BookProgress>> {
      const body = await data<BookDetail<BookProgress>>(`/api/books/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /**
     * Hides the book and starts removing it (DES-0004, Behaviour 7; 202). The same `operation_id` on a retry gets the same answer, also
     * once the book's rows are gone. 409 `book_busy` for a book whose import is not finished; 404 for a book that is not ready.
     */
    async deleteBook(id: string, request: DeleteBookRequest): Promise<BookDeleting> {
      const body = await data<BookDeleting>(`/api/books/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** The deletions still pending or failed, in the order they were asked for (DES-0004, Behaviour 9; Interfaces). A finished one is not listed. */
    async listDeletions(): Promise<DeletionEntry[]> {
      return (await data<DeletionEntry[]>('/api/deletions')).data;
    },

    /**
     * Tries a failed deletion again (202; the same answer for the same `operation_id`). 404 for a deletion that is gone (it finished), 409
     * `not_retryable` for one that is not failed (another tab or the next start already tried it again).
     */
    async retryDeletion(bookId: string, request: RetryDeletionRequest): Promise<DeletionRetried> {
      const body = await data<DeletionRetried>(`/api/deletions/${encodeURIComponent(bookId)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** Adds the book to the collection (idempotent: a book already in it stays, and the answer says `member: true`). */
    async addToCollection(collectionId: string, bookId: string, request: CollectionMembershipRequest): Promise<CollectionMembership> {
      const body = await data<CollectionMembership>(`/api/collections/${encodeURIComponent(collectionId)}/books/${encodeURIComponent(bookId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** Takes the book out of the collection (idempotent: a book that is not in it succeeds and changes nothing). */
    async removeFromCollection(collectionId: string, bookId: string, request: CollectionMembershipRequest): Promise<CollectionMembership> {
      const body = await data<CollectionMembership>(`/api/collections/${encodeURIComponent(collectionId)}/books/${encodeURIComponent(bookId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    async getBook(id: string): Promise<BookDetail<BookProgress>> {
      return (await data<BookDetail<BookProgress>>(`/api/books/${encodeURIComponent(id)}`)).data;
    },

    /** The normalised text (txt-norm-v1), which the offsets of a locator index. */
    async getText(id: string): Promise<string> {
      const response = await call(`/api/books/${encodeURIComponent(id)}/text`);
      try {
        return await response.text();
      } catch {
        throw new ApiFailure('runtime_stopped', 0, null);
      }
    },

    /** The saved position, in the book's own format (a TXT reader checks the format before it uses it). */
    async getProgress(id: string): Promise<ProgressRecord<ReadingLocator>> {
      return (await data<ProgressRecord<ReadingLocator>>(`/api/books/${encodeURIComponent(id)}/progress`)).data;
    },

    /**
     * A progress save: JSON with Content-Type application/json, well under the server's 16 KiB cap. `keepalive` lets the
     * request outlive a page that is being hidden or closed (the browser sends Origin on its own for a same-origin PUT).
     */
    async putProgress(id: string, request: SaveProgressRequest<ReadingLocator>, options: { keepalive?: boolean } = {}): Promise<ProgressSaved> {
      const body = await data<ProgressSaved>(`/api/books/${encodeURIComponent(id)}/progress`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        keepalive: options.keepalive === true,
      });
      return body.data;
    },

    /** One page of a book's live bookmarks in reading order (DES-0003, Interfaces); `limit` is at most 100. */
    async listBookmarks(bookId: string, cursor: string | null): Promise<{ bookmarks: Bookmark[]; nextCursor: string | null }> {
      const query = `?limit=100${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const body = await data<Bookmark[]>(`/api/books/${encodeURIComponent(bookId)}/bookmarks${query}`);
      return { bookmarks: body.data, nextCursor: body.meta.next_cursor ?? null };
    },

    /** The bookmark id comes from the `operation_id`: a replay answers with the same record. */
    async createBookmark(bookId: string, request: CreateBookmarkRequest): Promise<Bookmark> {
      const body = await data<Bookmark>(`/api/books/${encodeURIComponent(bookId)}/bookmarks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the bookmark; a deleted one with `deleted`. */
    async updateBookmark(id: string, request: UpdateBookmarkRequest): Promise<Bookmark> {
      const body = await data<Bookmark>(`/api/bookmarks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    async deleteBookmark(id: string, request: DeleteRecordRequest): Promise<RecordTombstone> {
      const body = await data<RecordTombstone>(`/api/bookmarks/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** One page of a book's live highlights in reading order (DES-0003, Interfaces); `limit` is at most 100. */
    async listAnnotations(bookId: string, cursor: string | null): Promise<{ annotations: Annotation[]; nextCursor: string | null }> {
      const query = `?limit=100${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const body = await data<Annotation[]>(`/api/books/${encodeURIComponent(bookId)}/annotations${query}`);
      return { annotations: body.data, nextCursor: body.meta.next_cursor ?? null };
    },

    /** The highlight's id comes from the `operation_id`: a replay answers with the same record. */
    async createAnnotation(bookId: string, request: CreateAnnotationRequest): Promise<Annotation> {
      const body = await data<Annotation>(`/api/books/${encodeURIComponent(bookId)}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the highlight; a deleted one with `deleted`. */
    async updateAnnotation(id: string, request: UpdateAnnotationRequest): Promise<Annotation> {
      const body = await data<Annotation>(`/api/annotations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    async deleteAnnotation(id: string, request: DeleteRecordRequest): Promise<RecordTombstone> {
      const body = await data<RecordTombstone>(`/api/annotations/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A read grant for an EPUB or PDF and the frame that shows it (DES-0002, rule 3). Marks an unread book Reading. */
    async openBook(id: string): Promise<OpenedBook> {
      return (await data<OpenedBook>(`/api/books/${encodeURIComponent(id)}/open`, { method: 'POST' })).data;
    },

    /** Ends a read grant; sent with keepalive when the reader closes (204, also for a grant already gone). */
    async closeGrant(grant: string, options: { keepalive?: boolean } = {}): Promise<void> {
      await call(`/api/grants/${encodeURIComponent(grant)}`, { method: 'DELETE', keepalive: options.keepalive === true });
    },

    async getPreferences(): Promise<PreferencesRecord> {
      return (await data<PreferencesRecord>('/api/preferences')).data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the preferences record saved meanwhile. */
    async putPreferences(request: SavePreferencesRequest): Promise<PreferencesRecord> {
      const body = await data<PreferencesRecord>('/api/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** A stale revision rejects with a `conflict` ApiFailure whose `current` is the book's direction record. */
    async putDirection(id: string, request: SaveDirectionRequest): Promise<DirectionRecord> {
      const body = await data<DirectionRecord>(`/api/books/${encodeURIComponent(id)}/direction`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /**
     * One file, one request: a raw body with the percent-encoded name (DES-0001, Behaviour 4). `signal` stops the upload; an
     * aborted request rejects like any request that got no answer, so the caller checks its own signal to tell a cancel from a
     * stopped runtime. The library's Cancel does not abort (use-imports.ts): the runtime may already have the whole file.
     */
    async postImport(file: File, options: { signal?: AbortSignal } = {}): Promise<ImportAccepted | ImportDuplicate> {
      const body = await data<ImportAccepted | ImportDuplicate>('/api/imports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Readnest-Filename': encodeURIComponent(file.name) },
        body: file,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      return body.data;
    },

    async getImportStatus(importId: string): Promise<ImportStatus> {
      return (await data<ImportStatus>(`/api/imports/${encodeURIComponent(importId)}`)).data;
    },

    /** Cancel a queued or running import, or Discard a retryable failure (409 `not_cancelable` once it has finished). */
    async cancelImport(importId: string): Promise<ImportCanceled> {
      return (await data<ImportCanceled>(`/api/imports/${encodeURIComponent(importId)}/cancel`, { method: 'POST' })).data;
    },

    /** Retry a retryable failure with its kept original (409 `not_retryable` for anything else). */
    async retryImport(importId: string): Promise<ImportRequeued> {
      return (await data<ImportRequeued>(`/api/imports/${encodeURIComponent(importId)}/retry`, { method: 'POST' })).data;
    },

    /**
     * A download the runtime answers as an attachment (DES-0005, Interfaces): the original file or a note export. The bytes are read
     * whole (a book is at most 100 MiB), so a refusal or a broken send is a failure the page shows with Retry, not a broken file in
     * the browser's downloads. `name` is the file name the runtime offers (its `filename*`, else its `filename`).
     */
    async download(path: string): Promise<{ blob: Blob; name: string | null }> {
      const response = await call(path);
      let blob: Blob;
      try {
        blob = await response.blob();
      } catch {
        throw new ApiFailure('runtime_stopped', 0, null);
      }
      return { blob, name: attachmentName(response.headers.get('content-disposition')) };
    },

    /** The latest backup and restore, so the Backup and restore page finds its jobs after a reload (DES-0005, Interfaces). */
    async currentArchiveJobs(): Promise<CurrentArchiveJobs> {
      return (await data<CurrentArchiveJobs>('/api/archive-jobs/current')).data;
    },

    /** Starts a backup (202). 409 `job_busy` while another backup or a restore is going; 507 `disk_full`. */
    async postBackup(request: ArchiveJobRequest): Promise<ArchiveJob> {
      const body = await data<ArchiveJob>('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** Cancels a backup before it is downloaded, or a restore before it replaces the library; its files are deleted. */
    async cancelArchiveJob(id: string, request: ArchiveJobRequest): Promise<ArchiveJob> {
      const body = await data<ArchiveJob>(`/api/archive-jobs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** Replaces the library with a staged restore (200, the job `done`). 409 `restore_busy` while an import is going; 409 `not_staged`. */
    async confirmRestore(id: string, request: ArchiveJobRequest): Promise<ArchiveJob> {
      const body = await data<ArchiveJob>(`/api/restores/${encodeURIComponent(id)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      return body.data;
    },

    /** The address of a ready backup's file: the browser downloads it itself, since a backup can be larger than a page could hold. */
    backupFileUrl(id: string): string {
      return `/api/backups/${encodeURIComponent(id)}/file`;
    },

    /** The URL of a book's cover image (only for a book whose `has_cover` is true; 404 otherwise). */
    coverUrl(id: string): string {
      return `/api/books/${encodeURIComponent(id)}/cover`;
    },
  };
}

/** The client the screens use. */
export const api: ApiClient = createApiClient();

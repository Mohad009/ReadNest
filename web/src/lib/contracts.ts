// Contracts shared by the browser code and the local runtime (DES-0001, "Interfaces, shared contracts").
// Types and constants only: this file must not import Node modules or anything under src/lib/local/.

/** The name of the session cookie the launch link exchanges for (DES-0001, Behaviour 2). */
export const SESSION_COOKIE_NAME = 'readnest_session';

/** Error codes (DES-0001, DES-0002). `control_refused` is the refusal of POST /__control/launch-link (CLI only). */
export type ErrorCode =
  | 'host_refused'
  | 'origin_refused'
  | 'demo_read_only'
  | 'session_expired'
  | 'control_refused'
  | 'not_found'
  | 'invalid_request'
  | 'file_too_large'
  | 'unsupported_format'
  | 'not_utf8'
  | 'binary_content'
  | 'empty_file'
  | 'processing_timeout'
  | 'processing_failed'
  | 'disk_full'
  | 'content_mismatch'
  | 'revision_conflict'
  | 'operation_id_reused'
  | 'invalid_locator'
  | 'drm_protected'
  | 'encrypted_pdf'
  | 'corrupt_pdf'
  | 'invalid_archive'
  | 'unsupported_layout'
  | 'archive_too_large'
  | 'not_cancelable'
  | 'not_retryable'
  | 'record_deleted'
  | 'unsupported_annotation'
  | 'limit_reached'
  | 'invalid_text'
  | 'name_taken'
  | 'invalid_cursor'
  | 'book_busy'
  | 'cleanup_failed'
  | 'job_busy'
  | 'backup_failed'
  | 'restore_busy'
  | 'not_staged'
  | 'restore_invalid'
  | 'restore_incompatible'
  | 'restore_too_large'
  | 'restore_failed'
  | 'restore_interrupted';

/** `{data, meta:{request_id}}` for a success. */
export type ApiSuccess<T, M extends object = object> = { data: T; meta: { request_id: string } & M };

/** `{error:{code,message}, request_id}` for a failure. Messages carry no paths, file names or book text. */
export type ApiError = { error: { code: ErrorCode; message: string }; request_id: string };

/**
 * A 409 `revision_conflict` carries the current record next to the error (DES-0001, Interfaces): the saved position of a
 * progress save, the preferences record of a preferences save, the direction record of a direction save (DES-0002, Interfaces).
 */
export type RevisionConflict<Current = ProgressRecord> = ApiError & { data: { current: Current } };

/** What POST /__control/launch-link returns. */
export type LaunchLinkData = { launch_link: string };

/** The TXT reading position (txt-norm-v1 text; offsets are UTF-16 code units). */
export type TxtLocatorV1 = {
  format: 'txt';
  schema_version: 1;
  content_version: string; // books.content_hash
  position: { text_offset: number };
  quote?: string; // at most 200 characters of text at the offset, for re-anchoring
};

/** The EPUB reading position (DES-0002, Data ownership: Locators). `href` is as `publication.json` writes it (percent-encoded per path segment). */
export type EpubLocatorV1 = {
  format: 'epub';
  schema_version: 1;
  content_version: string; // books.content_hash
  position: { href: string; progression: number }; // href in the reading order; 0 <= progression <= 1 within it
  total_progression?: number; // 0..1, display only
  quote?: string; // at most 200 characters, for re-anchoring
};

/** The PDF reading position (DES-0002, Data ownership: Locators). */
export type PdfLocatorV1 = {
  format: 'pdf';
  schema_version: 1;
  content_version: string;
  position: { page: number; offset_y: number }; // 1 <= page <= page_count; 0 <= offset_y <= 1 down the page
};

/** A reading position in any format; a stored one matches its book's format and content hash (DES-0002, I12). */
export type ReadingLocator = TxtLocatorV1 | EpubLocatorV1 | PdfLocatorV1;

/** A state-changing request: `operation_id` is 8 to 64 characters of [A-Za-z0-9_-]; `expected_revision` is 0 when none is saved yet. */
export type Mutation<T> = { operation_id: string; expected_revision: number } & T;

/** The body of PUT /api/books/:id/progress. The locator type defaults to the TXT one the DES-0001 reader saves. */
export type SaveProgressRequest<Locator extends ReadingLocator = TxtLocatorV1> = Mutation<{ reading_locator: Locator }>;

/** The acknowledgement of a save (200): the new revision, which exists only after a durable commit (DES-0001, I4). */
export type ProgressSaved = { revision: number; saved_at: string };

/** A stored reading position: the data of GET /api/books/:id/progress, and `data.current` of a 409 `revision_conflict`. */
export type ProgressSaveRecord<Locator extends ReadingLocator = TxtLocatorV1> = { revision: number; locator: Locator; saved_at: string };

/** What GET /api/books/:id/progress returns: the saved position, or revision 0 and no locator when nothing is saved. */
export type ProgressRecord<Locator extends ReadingLocator = TxtLocatorV1> = ProgressSaveRecord<Locator> | { revision: 0; locator: null };

/** The longest `quote` a TXT locator may carry, in characters. */
export const LOCATOR_QUOTE_MAX = 200;

/** 8 to 64 characters of [A-Za-z0-9_-] (DES-0001, Interfaces). */
export const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** A tab's ID (DES-0003, Interfaces): 8 to 64 characters of [A-Za-z0-9_-]. It tells this tab from another one and is not a credential. */
export const TAB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** The normalisation every stored TXT book's text went through; it is recorded in the prepared manifest and never changes for a stored book. */
export const TXT_NORMALISATION = 'txt-norm-v1';

/** The largest TXT file Readnest imports (DES-0001, Interfaces): larger bodies are refused while streaming with 413 `file_too_large`. */
export const TXT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * txt-norm-v1, applied to text that was decoded as UTF-8 with `fatal: true`: a leading BOM removed, `\r\n` and `\r` turned
 * into `\n`, then Unicode NFC. Offsets in a TxtLocatorV1 index this text. The worker (web/worker/txt.ts) keeps its own copy,
 * since it imports nothing outside web/worker/; web/test/worker-txt.test.ts holds the two together.
 */
export function normaliseTxtV1(decoded: string): string {
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return withoutBom.replace(/\r\n?/g, '\n').normalize('NFC');
}

export type BookFormat = 'txt' | 'epub' | 'pdf';

/** The largest EPUB or PDF Readnest imports (DES-0002, Behaviour 1). */
export const EPUB_MAX_BYTES = 100 * 1024 * 1024;
export const PDF_MAX_BYTES = 100 * 1024 * 1024;

/** The upload limit of each format; a larger body is refused while streaming with 413 `file_too_large`. */
export const MAX_BYTES: Record<BookFormat, number> = { txt: TXT_MAX_BYTES, epub: EPUB_MAX_BYTES, pdf: PDF_MAX_BYTES };

/** EPUB archive limits (DES-0002, Untrusted input; SECURITY.md's proposed ceilings). */
export const EPUB_LIMITS = { entries: 10_000, expandedBytes: 512 * 1024 * 1024, entryBytes: 64 * 1024 * 1024, ratio: 100, ratioFromBytes: 1024 * 1024 } as const;

/** Failures that are not a verdict on the file: the import keeps its original and offers Retry and Discard (DES-0002, Failure). */
export const RETRYABLE_FAILURES = ['processing_timeout', 'processing_failed', 'disk_full'] as const;

export function isRetryableFailure(code: string | null): boolean {
  return code !== null && (RETRYABLE_FAILURES as readonly string[]).includes(code);
}

/** `books.state` (UPL-05). */
export type BookState = 'importing' | 'validating' | 'processing' | 'ready' | 'failed' | 'canceled' | 'deleting';

export type ReadingStatus = 'to_read' | 'reading' | 'finished';

/** The three reading statuses (LIB-02), in the order the library lists them. */
export const READING_STATUSES: readonly ReadingStatus[] = ['to_read', 'reading', 'finished'];

/** The longest title and author the reader may give a book, in characters (DES-0004, Behaviour 6). */
export const BOOK_TITLE_MAX = 500;
export const BOOK_AUTHOR_MAX = 500;

/** The progress of a TXT book: the saved offset and the normalised text length (DES-0001). */
export type TxtProgress = { text_offset: number; text_length: number };

/**
 * The progress a library entry reports, by the book's format (DES-0002, Interfaces): the overall progression of an EPUB (null
 * when the saved locator carries none) and the page and page count of a PDF; a TXT book reports `TxtProgress`.
 */
export type BookProgress = TxtProgress | { total_progression: number | null } | { page: number; page_count: number };

/**
 * One entry of GET /api/books. `progress` is null until a position is saved. `Progress` is what a reader of the entry expects
 * of it: the default is the TXT-only shape the DES-0001 library screens read; the service and a reader of EPUB or PDF
 * entries use `BookSummary<BookProgress>`, which the API returns for every format.
 */
export type BookSummary<Progress extends BookProgress = TxtProgress> = {
  id: string;
  title: string;
  /** The author shown: the edited one when the reader gave one (null when they cleared it), else the package's or document's, or null when it names none (DES-0002, Behaviour 1; DES-0004, Behaviour 6). */
  author: string | null;
  language: string | null;
  has_cover: boolean;
  direction_override: 'ltr' | 'rtl' | null;
  format: BookFormat;
  state: BookState;
  reading_status: ReadingStatus;
  /** The favourite mark (DES-0004, Behaviour 4). */
  favorite: boolean;
  /** The revision of the user-owned fields (`title`, `author`, `reading_status`, `favorite`): a change names it, and every change adds 1 (DES-0004, I23). */
  revision: number;
  /** The collections the book is in, by ID in a fixed order (DES-0004, Interfaces). Adding to or removing from a collection does not change `revision`. */
  collection_ids: string[];
  content_hash: string;
  added_at: string;
  last_opened_at: string | null;
  progress: Progress | null;
};

/**
 * GET /api/books/:id. `capabilities` is what a ready TXT book's reader supports (DES-0003, Interfaces): a TXT reader learns its
 * controls here, as an EPUB or PDF reader does from POST /api/books/:id/open, so it is null for those formats and for a book that
 * is not ready.
 */
export type BookDetail<Progress extends BookProgress = TxtProgress> = BookSummary<Progress> & {
  error_code: ErrorCode | null;
  capabilities: ReaderCapability[] | null;
  /** What the file says; never changed after import (DES-0004, I25). `title` and `author` show the edited values when there are some. */
  source_title: string;
  source_author: string | null;
  /** What the reader typed, or null while the source value shows. An author the reader cleared is the empty string. */
  edited_title: string | null;
  edited_author: string | null;
  byte_size: number;
};

/**
 * PATCH /api/books/:id (DES-0004, Interfaces): at least one of the four. `title: null` or `author: null` puts back the source
 * value; an empty `author` clears it. The answer is the book as `BookDetail`; a stale `expected_revision` is a 409 whose `data.current` is the current book.
 */
export type UpdateBookRequest = Mutation<{ title?: string | null; author?: string | null; reading_status?: ReadingStatus; favorite?: boolean }>;

/** The most collections a profile may have, and the longest name of one, in characters (DES-0004, Data ownership). */
export const COLLECTIONS_MAX = 200;
export const COLLECTION_NAME_MAX = 100;

/**
 * One collection, as GET /api/collections lists it (by name), as POST and PATCH answer, and as `data.current` of a 409 on a rename
 * or a delete (DES-0004, Interfaces). `book_count` counts the collection's ready books. `revision` is the revision of the name: adding
 * or removing a book does not change it.
 */
export type Collection = { id: string; name: string; revision: number; book_count: number };

/** POST /api/collections: a name of 1 to 100 characters after trimming, unique ignoring case. 201 with the `Collection`. */
export type CreateCollectionRequest = { operation_id: string; name: string };

/** PATCH /api/collections/:id: 200 with the `Collection`, or 409 `revision_conflict` with the current one in `data.current`. */
export type RenameCollectionRequest = Mutation<{ name: string }>;

/** DELETE /api/collections/:id: the body names the revision and nothing else; 200 with `CollectionDeleted`. Its books are not touched. */
export type DeleteCollectionRequest = Mutation<Record<never, never>>;
export type CollectionDeleted = { id: string };

/** PUT or DELETE /api/collections/:id/books/:book_id: the body is the operation ID alone. Both are idempotent; `member` says whether the book is in the collection now. */
export type CollectionMembershipRequest = { operation_id: string };
export type CollectionMembership = { collection_id: string; book_id: string; member: boolean };

/**
 * DELETE /api/books/:id (DES-0004, Interfaces): the body is the operation ID alone. 202 with `BookDeleting` once the book is hidden
 * and its deletion record is written, in one transaction; a replay gets the same answer. 409 `book_busy` for a book whose import is
 * not finished; 404 `not_found` for a book that is not ready.
 */
export type DeleteBookRequest = { operation_id: string };
export type BookDeleting = { id: string; state: 'deleting' };

/** `deletion_records.state` (DES-0004, Data): a deletion in progress is `pending`; one whose files could not be removed is `failed`. */
export type DeletionState = 'pending' | 'failed';

/** One entry of GET /api/deletions, the pending and failed deletions in the order they were asked for. `title` is the title the book showed. */
export type DeletionEntry = { book_id: string; title: string; state: DeletionState; error_code: ErrorCode | null; attempts: number };

/** POST /api/deletions/:book_id/retry: the body is the operation ID alone; 202 with `DeletionRetried` for a failed deletion, which is pending again. */
export type RetryDeletionRequest = { operation_id: string };
export type DeletionRetried = { book_id: string; state: 'pending' };

/** `archive_jobs.kind` (DES-0005, Data): a full backup, or a restore from one. */
export type ArchiveJobKind = 'backup' | 'restore';

/**
 * `archive_jobs.state` (DES-0005, Data). A backup: queued, running, ready (24 h), then downloaded or expired; or failed, canceled.
 * A restore: validating, preparing, staged (24 h), replacing, done; or failed, canceled, expired.
 */
export type ArchiveJobState =
  | 'queued'
  | 'running'
  | 'ready'
  | 'downloaded'
  | 'expired'
  | 'validating'
  | 'preparing'
  | 'staged'
  | 'replacing'
  | 'done'
  | 'failed'
  | 'canceled';

/**
 * A backup or restore job as the API reports it (DES-0005, Interfaces). `byte_size` is the archive's size once it is ready; `summary`
 * is a restore's counts (null for a backup); `error_detail` is a safe short text, such as a book's title, shown as text, never a path.
 */
export type ArchiveJob = {
  id: string;
  kind: ArchiveJobKind;
  state: ArchiveJobState;
  progress: { done: number; total: number };
  byte_size: number | null;
  summary: unknown;
  error_code: ErrorCode | null;
  error_detail: string | null;
  created_at: string;
  expires_at: string | null;
};

/** What a library holds, as a restore's summary counts it: ready books, and their live highlights and bookmarks; collections. */
export type RestoreCounts = { books: number; highlights: number; bookmarks: number; collections: number };

/**
 * A restore's `summary` (DES-0005, Behaviour 5): when the backup was made and what it holds, once the archive has been read; and what
 * the library holds, once the restore is staged (null until then). The page shows the two side by side before Replace library….
 */
export type RestoreSummary = { created_at: string; backup: RestoreCounts; library: RestoreCounts | null };

/** GET /api/archive-jobs/current: the latest backup and restore not finished more than 24 hours ago, so the page finds its job after a reload. */
export type CurrentArchiveJobs = { backup: ArchiveJob | null; restore: ArchiveJob | null };

/** POST /api/backups, POST /api/restores/:id/confirm and POST /api/archive-jobs/:id/cancel: the body is the operation ID alone. */
export type ArchiveJobRequest = { operation_id: string };

/** The data of GET /api/books: the page's `meta.next_cursor` is the cursor of the next page, or null on the last one. */
export type BookListMeta = { next_cursor: string | null };

/** The views of GET /api/books?view= (DES-0004, Behaviour 1 and Interfaces); a collection is `collection=<id>` and combines with them. */
export const LIBRARY_VIEWS = ['all', 'continue', 'favorites'] as const;
export type LibraryView = (typeof LIBRARY_VIEWS)[number];

/** The most characters of GET /api/books?q= (DES-0004, Interfaces). */
export const LIBRARY_SEARCH_MAX = 200;

/** 202 from POST /api/imports. `import_id` is the job's ID. */
export type ImportAccepted = { import_id: string; book_id: string; state: BookState };

/** 200 from POST /api/imports when the same bytes are already in the library. */
export type ImportDuplicate = { duplicate_of: string };

/** GET /api/imports/:id. */
export type ImportStatus = { import_id: string; book_id: string; state: BookState; error_code: ErrorCode | null };

/** 200 from POST /api/imports/:id/cancel: a queued or running import stopped, or a retryable failure discarded (DES-0002). */
export type ImportCanceled = { import_id: string; state: 'canceled' };

/** 202 from POST /api/imports/:id/retry: a retryable failure requeued with its kept original (DES-0002). */
export type ImportRequeued = { import_id: string; state: 'queued' };

/** `manifest.json` in a prepared TXT book (DES-0001, Worker). */
export type TxtManifestV1 = {
  format: 'txt';
  schema_version: 1;
  normalisation: typeof TXT_NORMALISATION;
  content_version: string; // the SHA-256 hex of the original bytes
  text_length: number; // UTF-16 code units of the normalised text
  title_guess: null;
};

/** `manifest.json` in a prepared EPUB: what the worker found, for the runner to check and record (DES-0002, Data ownership). */
export type EpubManifestV1 = {
  format: 'epub';
  schema_version: 1;
  content_version: string;
  title_guess: string | null;
  author_guess: string | null;
  language: string | null;
  direction: 'ltr' | 'rtl' | null;
  /** The file_key of the cover image among `resources`, or null. */
  cover: string | null;
  /** Every resource the frame may load, by its publication-relative href. */
  resources: { href: string; file_key: string; media_type: string; byte_size: number }[];
  /** The hrefs of the reading order, each one in `resources`. */
  reading_order: string[];
};

/** One entry of a PDF's outline: its title and 1-based page, or null when the destination cannot be resolved. */
export type PdfOutlineEntry = { title: string; page: number | null; children: PdfOutlineEntry[] };

/** `manifest.json` in a prepared PDF (DES-0002, Data ownership). */
export type PdfManifestV1 = {
  format: 'pdf';
  schema_version: 1;
  content_version: string;
  page_count: number;
  has_text: boolean;
  title_guess: string | null;
  author_guess: string | null;
  outline: PdfOutlineEntry[];
};

/** The codes a worker may reject a file with (it writes `error.json` and exits 3). */
export const WORKER_REJECTIONS = [
  'empty_file',
  'binary_content',
  'not_utf8',
  'unsupported_format',
  'drm_protected',
  'encrypted_pdf',
  'corrupt_pdf',
  'invalid_archive',
  'unsupported_layout',
  'archive_too_large',
] as const;
export type WorkerRejection = (typeof WORKER_REJECTIONS)[number];

/** `value` as a worker rejection code, or null when it is anything else (the runner never trusts a worker's `error.json`). */
export function rejectionFor(value: unknown): WorkerRejection | null {
  return typeof value === 'string' && (WORKER_REJECTIONS as readonly string[]).includes(value) ? (value as WorkerRejection) : null;
}

/** The controls a reader adapter supports, which the app shows or hides (DES-0002, Interfaces: POST /api/books/:id/open). */
export type ReaderCapability = 'toc' | 'text_settings' | 'zoom' | 'page_entry' | 'outline' | 'text_layer' | 'search' | 'highlights';

/** A book's reading direction setting: the package's own (`book`) or an override (DES-0002, Behaviour 4). */
export type DirectionSetting = 'book' | 'ltr' | 'rtl';

/** Idle time after which a read grant ends, and the most grants alive at once (DES-0002, rule 3). */
export const GRANT_IDLE_MS = 8 * 60 * 60 * 1000;
export const GRANT_MAX_LIVE = 32;

/**
 * The data of POST /api/books/:id/open (DES-0002, Interfaces): a read grant for an EPUB or PDF. `frame_url` is the frame's
 * document on the content origin (`http://localhost:<port>/r/<grant>/`); `grant` is the secret in it, which the reader sends
 * back to DELETE /api/grants/:grant when it closes. `direction` is the per-book setting, not the effective direction.
 */
export type OpenedBook = {
  grant: string;
  frame_url: string;
  format: 'epub' | 'pdf';
  capabilities: ReaderCapability[];
  direction: DirectionSetting;
};

/** Reader preferences (DES-0002, Behaviour 6): the values the Appearance panel offers, shared by every book. */
export const THEME_PREFERENCES = ['follow', 'light', 'sepia', 'dark'] as const;
export const FONT_FAMILY_PREFERENCES = ['original', 'serif', 'sans'] as const;
export const PAGE_WIDTH_PREFERENCES = ['narrow', 'comfortable', 'wide'] as const;
/** Text size in px and line spacing, both inclusive. */
export const FONT_SIZE_RANGE = { min: 16, max: 36 } as const;
export const LINE_HEIGHT_RANGE = { min: 1.3, max: 2.0 } as const;

export type ReaderPreferences = {
  theme: (typeof THEME_PREFERENCES)[number];
  font_size: number;
  font_family: (typeof FONT_FAMILY_PREFERENCES)[number];
  line_height: number;
  page_width: (typeof PAGE_WIDTH_PREFERENCES)[number];
};

/** What stands until preferences are first saved (DES-0002, Behaviour 6: text size 22, line spacing 1.65). */
export const DEFAULT_PREFERENCES: ReaderPreferences = { theme: 'follow', font_size: 22, font_family: 'original', line_height: 1.65, page_width: 'comfortable' };

/** The shelf layouts and the sorts of the library (DES-0004, Behaviour 2 and 3; Data ownership `preferences`). */
export const LIBRARY_LAYOUTS = ['grid', 'list'] as const;
export const LIBRARY_SORTS = ['title', 'author', 'last_opened', 'added'] as const;
export type LibraryLayout = (typeof LIBRARY_LAYOUTS)[number];
export type LibrarySort = (typeof LIBRARY_SORTS)[number];

/** The library's own preferences, kept with the reader's (DES-0004, Interfaces): the shelf layout and the sort, saved to this PC. */
export type LibraryPreferences = { library_view: LibraryLayout; library_sort: LibrarySort };

/** What stands until the library preferences are first saved: the grid, newest added first. */
export const DEFAULT_LIBRARY_PREFERENCES: LibraryPreferences = { library_view: 'grid', library_sort: 'added' };

/** The data of GET /api/preferences, of a saved PUT, and `data.current` of its 409; revision 0 is the defaults, none saved yet. */
export type PreferencesRecord = { revision: number } & ReaderPreferences & LibraryPreferences;

/**
 * The body of PUT /api/preferences, on the revision the tab last saw: the five reader preferences together (the Appearance panel
 * sends all five), the two library preferences, or both. What is not sent keeps its saved value (DES-0004, Interfaces).
 */
export type SavePreferencesRequest = Mutation<ReaderPreferences | Partial<LibraryPreferences> | (ReaderPreferences & Partial<LibraryPreferences>)>;

/** The data of a saved PUT /api/books/:id/direction, and `data.current` of its 409. `direction` is the setting, not the effective direction. */
export type DirectionRecord = { revision: number; direction: DirectionSetting };

/** The body of PUT /api/books/:id/direction. */
export type SaveDirectionRequest = Mutation<{ direction: DirectionSetting }>;

/*
 * Messages between the app and the reader frame (DES-0002, rule 7). Each is a `{type, ...}` object whose type is on one of the
 * two fixed lists below; anything else is ignored. The app accepts a message only from the frame's window on the content origin
 * `http://localhost:<port>`, the frame only from `window.parent` on the app origin `http://127.0.0.1:<port>`. Nothing the app sends
 * carries a session, a token, a file path or book text (rule 8): a position travels as its href and progression, or its page
 * and offset, only.
 */

/** One entry of a book's contents, flattened in reading order: `id` is the adapter's own key for it, `depth` 0 at the top. */
export type ReaderContentsEntry = { id: string; title: string; depth: number };

/** Where the reader is, as the frame reports it: the EPUB locator's position, the overall progression, and a short quote. */
export type FramePosition = {
  href: string;
  progression: number;
  total_progression: number;
  /** Which resource of the reading order this is (0-based), and how many there are: for Previous and Next chapter. */
  chapter_index: number;
  chapter_count: number;
  quote?: string;
  /** The contents title of the chapter the reader is in (for a bookmark's label), when the contents list has one. */
  chapter_title?: string;
};

/** A place to open at: the href and progression of a saved locator (DES-0002, Locators), never its quote. */
export type FrameStart = { href: string; progression: number };

/** A place in a PDF (DES-0002, Locators): the 1-based page and how far down it the top of the view is (0 to 1). */
export type PdfPlace = { page: number; offset_y: number };

/** Where the PDF reader is, as the frame reports it: the place, the document's page count and the zoom in percent. */
export type PdfFramePosition = PdfPlace & { page_count: number; zoom: number };

/** The PDF reader's zoom controls (DES-0002, Behaviour 5): a step in or out, or a fit to the frame. */
export const PDF_ZOOM_ACTIONS = ['in', 'out', 'fit-width', 'fit-page'] as const;
export type PdfZoomAction = (typeof PDF_ZOOM_ACTIONS)[number];

/** Zoom In and Zoom Out stay within 50-400 % (DES-0002, Behaviour 5); a fit to a narrow frame may go below. */
export const PDF_ZOOM_RANGE = { min: 50, max: 400 } as const;

/** The most pages a PDF the reader opens may have, for checking messages (PDF.js reads far fewer in a 100 MiB file). */
export const PDF_PAGES_MAX = 1_000_000;

/** The page colours of a reading theme (DESIGN.md, Reading themes), resolved by the app: the frame never sees "follow". */
export type FrameColours = { canvas: string; text: string; link: string };

/** What the Appearance panel sets, as the frame applies it (DES-0002, Behaviour 6). */
export type FrameAppearance = {
  font_size: number;
  font_family: ReaderPreferences['font_family'];
  line_height: number;
  page_width: ReaderPreferences['page_width'];
  colours: FrameColours;
};

/** Why the frame could not show the book: `unavailable` means its grant no longer serves (a 404), `failed` anything else. */
export type FrameFailure = 'unavailable' | 'failed';

export const FRAME_TO_APP_TYPES = ['frame-ready', 'opened', 'position', 'pdf-position', 'failed', 'external-link', 'selection', 'highlight-activated', 'decorations-status', 'search-progress', 'search-done', 'footnote', 'internal-link'] as const;
export type FrameToAppMessage =
  /** The frame listens: the app may send `open`. */
  | { type: 'frame-ready' }
  /** The book is on screen. `book_direction` is the package's own direction. */
  | { type: 'opened'; contents: ReaderContentsEntry[]; book_direction: 'ltr' | 'rtl' }
  /** The reader moved. `moved` is false when the change came from a layout change, not the reader (I13: nothing to save). */
  | { type: 'position'; position: FramePosition; moved: boolean }
  /** The PDF reader moved or zoomed. `moved` is false for a zoom, a fit or a restore, which save nothing. */
  | { type: 'pdf-position'; position: PdfFramePosition; moved: boolean }
  | { type: 'failed'; reason: FrameFailure }
  /** The publication activated a link to another site; the frame does not follow it (rule 7). */
  | { type: 'external-link'; url: string }
  /** The reader's selection in the book (DES-0003, Behaviour 2): an EPUB range and its quote, or null when it was cleared. */
  | { type: 'selection'; selection: FrameSelection | null }
  /** A drawn highlight was activated by a click: the id the app sent in `decorations`. */
  | { type: 'highlight-activated'; id: string }
  /**
   * The highlights last sent in `decorations` that the frame could not anchor in the book (re-anchoring step 3, I19): they are
   * drawn nowhere and listed as not found. An id it could not check (a chapter that did not load) is not in the list.
   */
  | { type: 'decorations-status'; unresolved: string[] }
  /** In-book search (DES-0003, Behaviour 6): the matches found since the last report, with how many there are so far. */
  | ({ type: 'search-progress' } & SearchProgress)
  /** The search ended: the last matches and the total; "failed" is set when a resource or page could not be read (the results found before stay). */
  | ({ type: 'search-done' } & SearchDone)
  /** A note reference was activated (DES-0003, Behaviour 7): the note's plain text, 1 to FOOTNOTE_MAX characters, which the app shows as text. The reader does not move. */
  | { type: 'footnote'; text: string }
  /** The frame is about to follow a link to another place in the book (Behaviour 8): `from` is the place the reader is leaving, for Back. */
  | { type: 'internal-link'; from: FrameStart };

/** The longest note the frame sends for a footnote, in characters (DES-0003, Business rules); a longer note is cut. */
export const FOOTNOTE_MAX = 4_000;

/** How many places Back to where you were keeps for one open of a book (DES-0003, Behaviour 8); the oldest is dropped. */
export const BACK_PLACES_MAX = 20;

export const APP_TO_FRAME_TYPES = ['open', 'open-pdf', 'go-contents', 'go-chapter', 'go-page', 'go-start', 'go-place', 'zoom', 'appearance', 'direction', 'decorations', 'go-range', 'clear-selection', 'search', 'search-cancel', 'search-mark', 'restore-focus'] as const;
export type AppToFrameMessage =
  | { type: 'open'; start: FrameStart | null; appearance: FrameAppearance; direction: DirectionSetting }
  /** Open the frame's book as a PDF (DES-0002, Behaviour 5): it keeps its own page colours, so no appearance travels. */
  | { type: 'open-pdf'; start: PdfPlace | null }
  | { type: 'go-contents'; id: string }
  | { type: 'go-chapter'; step: 1 | -1 }
  /** PDF: go to the top of a page (1-based). */
  | { type: 'go-page'; page: number }
  /** EPUB: go to a saved place (a bookmark's href and progression). */
  | { type: 'go-start'; start: FrameStart }
  /** PDF: go to a saved place (a bookmark's page and offset down it). */
  | { type: 'go-place'; place: PdfPlace }
  | { type: 'zoom'; action: PdfZoomAction }
  | { type: 'appearance'; appearance: FrameAppearance }
  | { type: 'direction'; direction: DirectionSetting }
  /** EPUB: the book's highlights to draw (id, range and colour; never a note), replacing the last list. */
  | { type: 'decorations'; highlights: FrameHighlight[] }
  /** EPUB: show a highlight's passage and outline it briefly. */
  | { type: 'go-range'; target: FrameHighlightRange }
  /** EPUB: clear the selection in the book (Cancel, Escape, or the highlight was saved). */
  | { type: 'clear-selection' }
  /** Search the book for the query (1 to 200 characters, trimmed): the reader typed it for this book. A new search ends the one running. */
  | { type: 'search'; id: number; query: string }
  /** End search id: it reports nothing more, its mark is taken off and its results are forgotten. */
  | { type: 'search-cancel'; id: number }
  /** Show result index (0-based, in the order reported) of search id: move there, not as the reader's own move, and mark it. */
  | { type: 'search-mark'; id: number; index: number }
  /** EPUB: the footnote dialog closed; give focus back to the note reference that opened it (the app cannot reach into the frame). */
  | { type: 'restore-focus' };

/*
 * Bookmarks (DES-0003, Data ownership and Interfaces). A bookmark's `id` is derived from the `operation_id` of the request that made
 * it, so a replayed create finds the same record. Every change names the revision it was made on; one on another revision is a
 * 409 `revision_conflict` with the current record, and one on a deleted bookmark is a 409 `record_deleted` with its tombstone.
 */

/** The longest bookmark label, in characters, and the most live bookmarks one book holds (one more is 422 `limit_reached`). */
export const BOOKMARK_LABEL_MAX = 200;
export const BOOKMARKS_PER_BOOK_MAX = 5_000;

/** A bookmark as the API lists and returns it. `updated_in` is the tab ID of its last change. */
export type Bookmark = {
  id: string;
  locator: ReadingLocator;
  label: string;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_in: string;
};

/** What stays of a deleted bookmark or highlight: the answer of a delete, and `data.current` of a 409 `record_deleted`. */
export type RecordTombstone = { id: string; revision: number; deleted_at: string };

/** The body of POST /api/books/:id/bookmarks (201, or 200 for a replay). */
export type CreateBookmarkRequest = { operation_id: string; tab_id: string; locator: ReadingLocator; label: string };

/** The body of PATCH /api/bookmarks/:id: a new label on the revision the tab last saw. */
export type UpdateBookmarkRequest = Mutation<{ tab_id: string; label: string }>;

/** The body of DELETE /api/bookmarks/:id (and of DELETE /api/annotations/:id): the revision the tab last saw. */
export type DeleteRecordRequest = Mutation<{ tab_id: string }>;

/** 409 `record_deleted`: the record was deleted, possibly in another tab; `data.current` is what is left of it. */
export type RecordDeleted = ApiError & { data: { current: RecordTombstone } };

/*
 * Highlights with notes (DES-0003, Data ownership and Interfaces): TXT and EPUB only (invariant I18: a PDF book has none). An
 * annotation's `id` is derived from the `operation_id` of the request that made it, and every change names the revision it was made
 * on, as for a bookmark. A range is where the passage is, by text position and quote and never by screen position, so a highlight
 * stays on its passage after a font change, a resize, a reload or a restart (the reader re-anchors it, DES-0003).
 */

/** The most characters a note, a highlighted passage and the context kept on each side of it hold; the most live highlights one book holds. */
export const ANNOTATION_NOTE_MAX = 10_000;
export const ANNOTATION_RANGE_MAX = 4_000;
export const QUOTE_CONTEXT_MAX = 64;
export const ANNOTATIONS_PER_BOOK_MAX = 5_000;

/** The colours a highlight takes (DESIGN.md, Reading themes). */
export const ANNOTATION_COLORS = ['yellow', 'green', 'blue'] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

/** The passage of a range and the text around it: `exact` is 1 to 4,000 characters, `prefix` and `suffix` 0 to 64 each. */
export type TextQuote = { exact: string; prefix: string; suffix: string };

/** A passage of a TXT book: `range` holds txt-norm-v1 offsets, 0 <= start < end <= text_length, end - start <= 4,000. */
export type TxtRangeV1 = {
  format: 'txt';
  schema_version: 1;
  content_version: string;
  range: { start: number; end: number };
  quote: TextQuote;
};

/**
 * A passage of an EPUB resource: `href` is in the reading order as publication.json writes it; `progression` (0..1) is where within
 * the resource the range starts, for Go to; `range` holds offsets in UTF-16 code units into the `textContent` of the resource's
 * prepared `body`, in document order, end - start <= 4,000.
 */
export type EpubRangeV1 = {
  format: 'epub';
  schema_version: 1;
  content_version: string;
  href: string;
  progression: number;
  range: { start: number; end: number };
  quote: TextQuote;
};

export type TextRange = TxtRangeV1 | EpubRangeV1;

/** Where an EPUB passage is, without the book's content version (which the app adds): what travels between the app and the frame. */
export type FrameHighlightRange = { href: string; progression: number; range: { start: number; end: number }; quote: TextQuote };
/** The frame's selection: a range of one resource and its quote (`exact` is the text, `prefix` and `suffix` the text around it). */
export type FrameSelection = FrameHighlightRange;
/** A highlight as the frame draws it: its id, colour and place. No note text ever travels to the frame (DES-0003). */
export type FrameHighlight = FrameHighlightRange & { id: string; color: AnnotationColor };
/** The most highlights one `decorations` message carries. */
export const FRAME_HIGHLIGHTS_MAX = ANNOTATIONS_PER_BOOK_MAX;

/** A highlight as the API lists and returns it. `note` is plain text, empty when there is none. */
export type Annotation = {
  id: string;
  kind: 'highlight';
  range: TextRange;
  color: AnnotationColor;
  note: string;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_in: string;
};

/** The body of POST /api/books/:id/annotations (201, or 200 for a replay). `note` may be left out: it is then empty. */
export type CreateAnnotationRequest = { operation_id: string; tab_id: string; range: TextRange; color: AnnotationColor; note?: string };

/** The body of PATCH /api/annotations/:id: a new colour or note, or both (at least one), on the revision the tab last saw. */
export type UpdateAnnotationRequest = Mutation<{ tab_id: string; color?: AnnotationColor; note?: string }>;

/*
 * In-book search (DES-0003, Behaviour 6 and Business rules: frame messages). A search is told apart by its id, a whole number from 1 that
 * the app counts up; a message about any other id than the latest is ignored. The matches come in batches (results is what was found since the
 * last report, count the total so far), at most 1,000 in all; capped says there are more, which shows as "1,000+ matches". A result is
 * the match with up to 60 characters either side as plain text, a label (a chapter title or "Page N", at most 200 characters, empty for TXT),
 * and a place: an EPUB resource and how far into it the match is, or a PDF page and how far down it.
 */
export const SEARCH_QUERY_MAX = 200;
export const SEARCH_RESULTS_MAX = 1000;
export const SEARCH_CONTEXT_MAX = 60;
export const SEARCH_MATCH_MAX = 400;
export const SEARCH_LABEL_MAX = 200;

/** What a result list shows for one match: the passage as the book writes it, with its surroundings. */
export type SearchEntry = { before: string; match: string; after: string; label: string };

/** A result from the frame: its entry and where it is (an EPUB place as in FrameStart, or a PDF page and the fraction down it). */
export type FrameSearchResult = SearchEntry & { place: FrameStart | PdfPlace };

export type SearchProgress = { id: number; count: number; capped: boolean; results: FrameSearchResult[] };
export type SearchDone = SearchProgress & { failed: boolean };

// What a restore reads from a backup archive, checked as untrusted input (DES-0005: Archive format, version 1; Compatibility; Business
// rules "A backup archive is untrusted input"; SECURITY.md). Nothing here touches the disk or the database: restores.ts reads the
// entries and hands their bytes here.
//
// manifest.json: `format` must be Readnest's, else the file is not a backup; a `format_version`, `schema_version`, `processing_version`
// or locator schema version newer than this release's is `restore_incompatible`; past a bound (10,000 books, an original over its
// format's import limit, library.json over 256 MiB) it is `restore_too_large`; any other difference is a damaged backup.
//
// library.json: exactly the keys `takeSnapshot` writes, every text as the API would store it, every reference to a book or a collection
// inside the file, the books in the manifest's order with its hashes, sizes and formats, and no more bookmarks, highlights or
// collections than the API allows. Archive IDs only link records to each other; the restore gives every record a new ID. Locators and
// ranges are checked here for their shape only, and against the prepared book once it has been prepared again (restores.ts).
import {
  ANNOTATION_COLORS,
  ANNOTATION_NOTE_MAX,
  ANNOTATIONS_PER_BOOK_MAX,
  BOOK_AUTHOR_MAX,
  BOOK_TITLE_MAX,
  BOOKMARK_LABEL_MAX,
  BOOKMARKS_PER_BOOK_MAX,
  COLLECTION_NAME_MAX,
  COLLECTIONS_MAX,
  MAX_BYTES,
  READING_STATUSES,
  type AnnotationColor,
  type BookFormat,
  type ErrorCode,
  type LibraryPreferences,
  type ReaderPreferences,
  type ReadingStatus,
  type TextRange,
} from '../contracts.ts';
import { normalisedRange } from './annotations.ts';
import {
  ARCHIVE_FORMAT,
  ARCHIVE_FORMAT_VERSION,
  LIBRARY_ENTRY,
  LOCATOR_SCHEMA_VERSIONS,
  MAX_ARCHIVE_BOOKS,
  MAX_LIBRARY_JSON_BYTES,
  PROCESSING_VERSION,
  type ManifestV1,
} from './backups.ts';
import { nameKeyOf } from './collections.ts';
import { titleFromFilename } from './imports.ts';
import { isObject } from './operations.ts';
import { plainLine, plainText } from './records.ts';
import { checkedPreferences } from './settings.ts';

/** Why an archive is refused: the job fails with `code`, and `detail` (a safe short text: a reason or a book's title, never a path). */
export class RestoreError extends Error {
  readonly code: ErrorCode;
  readonly detail: string | null;
  constructor(code: ErrorCode, detail: string | null = null) {
    super(`${code}${detail === null ? '' : `: ${detail}`}`);
    this.code = code;
    this.detail = detail === null ? null : detail.slice(0, 300);
  }
}

/** Not a Readnest backup at all: `restore_invalid` with no detail. */
export const notABackup = (): RestoreError => new RestoreError('restore_invalid');
/** A Readnest backup that is damaged: `restore_invalid` with what is wrong, as the page shows it ("This backup is damaged: {detail}."). */
export const damaged = (detail: string): RestoreError => new RestoreError('restore_invalid', detail);

/** What this release reads (DES-0005, Compatibility). */
export type ReleaseVersions = { schemaVersion: number };

const HEX64 = /^[0-9a-f]{64}$/;
/** A time as Readnest writes it (Date#toISOString). */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ARCHIVE_ID_MAX = 64;
const APP_VERSION_MAX = 100;
const FILENAME_MAX = 255;
const FORMATS: readonly BookFormat[] = ['txt', 'epub', 'pdf'];

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTime = (value: unknown): value is string => typeof value === 'string' && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));
const isFormat = (value: unknown): value is BookFormat => typeof value === 'string' && (FORMATS as readonly string[]).includes(value);

/**
 * The manifest, checked: the compatibility of its versions first (a newer format may differ in every other key), then its bounds,
 * then its exact shape.
 */
export function checkManifest(value: unknown, release: ReleaseVersions): ManifestV1 {
  if (!isObject(value) || value.format !== ARCHIVE_FORMAT) throw notABackup();
  const version = value.format_version;
  if (!Number.isSafeInteger(version) || (version as number) < 1) throw damaged('its manifest is not readable');
  if ((version as number) > ARCHIVE_FORMAT_VERSION) throw new RestoreError('restore_incompatible');
  const keys = ['format', 'format_version', 'created_at', 'app_version', 'schema_version', 'processing_version', 'locator_schema_versions', 'book_count', 'library', 'originals'];
  if (!exactKeys(value, keys)) throw damaged('its manifest is not readable');
  const { schema_version: schema, processing_version: processing, locator_schema_versions: locators } = value;
  if (!isCount(schema) || !isCount(processing) || !isObject(locators) || !exactKeys(locators, FORMATS) || !FORMATS.every((format) => isCount(locators[format]))) {
    throw damaged('its manifest is not readable');
  }
  if (schema > release.schemaVersion || processing > PROCESSING_VERSION || FORMATS.some((format) => (locators[format] as number) > LOCATOR_SCHEMA_VERSIONS[format])) {
    throw new RestoreError('restore_incompatible');
  }
  const { book_count: bookCount, library, originals } = value;
  if (!isCount(bookCount) || !Array.isArray(originals) || !isObject(library)) throw damaged('its manifest is not readable');
  if (bookCount > MAX_ARCHIVE_BOOKS || originals.length > MAX_ARCHIVE_BOOKS) throw new RestoreError('restore_too_large', `more than ${MAX_ARCHIVE_BOOKS.toLocaleString('en')} books`);
  if (!exactKeys(library, ['path', 'byte_size', 'sha256']) || library.path !== LIBRARY_ENTRY || !isCount(library.byte_size) || typeof library.sha256 !== 'string' || !HEX64.test(library.sha256)) {
    throw damaged('its manifest is not readable');
  }
  if (library.byte_size > MAX_LIBRARY_JSON_BYTES) throw new RestoreError('restore_too_large', 'more than 256 MiB of library records');
  if (!isTime(value.created_at) || typeof value.app_version !== 'string' || value.app_version.length > APP_VERSION_MAX) throw damaged('its manifest is not readable');
  if (originals.length !== bookCount) throw damaged('its manifest does not count its books right');
  const hashes = new Set<string>();
  for (const original of originals as unknown[]) {
    if (!isObject(original) || !exactKeys(original, ['sha256', 'byte_size', 'format'])) throw damaged('its manifest is not readable');
    const { sha256, byte_size: size, format } = original;
    if (typeof sha256 !== 'string' || !HEX64.test(sha256) || !isCount(size) || !isFormat(format)) throw damaged('its manifest is not readable');
    if (hashes.has(sha256)) throw damaged('it lists the same book twice');
    if (size > MAX_BYTES[format]) throw new RestoreError('restore_too_large', 'a book larger than Readnest imports');
    hashes.add(sha256);
  }
  return value as unknown as ManifestV1;
}

/** One book as the restore will add it (its new ID is given later). */
export type PlanBook = {
  archiveId: string;
  format: BookFormat;
  contentHash: string;
  byteSize: number;
  sourceFilename: string;
  editedTitle: string | null;
  editedAuthor: string | null;
  readingStatus: ReadingStatus;
  favorite: boolean;
  directionOverride: 'ltr' | 'rtl' | null;
  addedAt: string;
  lastOpenedAt: string | null;
  /** The title the book shows until it is prepared again (an edited title, or the file name's): a failure's detail. */
  title: string;
};

/** library.json, checked: its records, still under archive IDs, with locators and ranges checked for their shape only. */
export type LibraryPlan = {
  books: PlanBook[];
  readingState: { book: string; locator: unknown; savedAt: string }[];
  bookmarks: { book: string; locator: unknown; label: string; createdAt: string; updatedAt: string }[];
  annotations: { book: string; range: TextRange; color: AnnotationColor; note: string; createdAt: string; updatedAt: string }[];
  collections: { archiveId: string; name: string; nameKey: string; createdAt: string }[];
  members: { collection: string; book: string; addedAt: string }[];
  preferences: (ReaderPreferences & LibraryPreferences) | null;
};

const PREFERENCE_KEYS = ['theme', 'font_size', 'font_family', 'line_height', 'page_width', 'library_view', 'library_sort'];

/** A source file name as an import keeps it: NFC, one line, no folder part, 1 to 255 characters. */
function fileNameOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.isWellFormed()) return null;
  const name = value.normalize('NFC');
  if (name.length === 0 || name.length > FILENAME_MAX || /[\u0000-\u001f\u007f/\\]/.test(name)) return null;
  return name;
}

const archiveIdOf = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= ARCHIVE_ID_MAX ? value : null);

/** `value` as an array of objects with exactly `keys`, else the damage. */
function recordsOf(value: unknown, keys: readonly string[], what: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every((entry) => isObject(entry) && exactKeys(entry, keys))) throw damaged(`its ${what} are not readable`);
  return value as Record<string, unknown>[];
}

/** library.json checked against the manifest it came with. */
export function checkLibrary(value: unknown, manifest: ManifestV1): LibraryPlan {
  if (!isObject(value) || !exactKeys(value, ['books', 'reading_state', 'bookmarks', 'annotations', 'collections', 'collection_books', 'preferences'])) {
    throw damaged('its library records are not readable');
  }
  const bookKeys = ['id', 'format', 'content_hash', 'byte_size', 'source_filename', 'edited_title', 'edited_author', 'reading_status', 'favorite', 'direction_override', 'added_at', 'last_opened_at'];
  const rawBooks = recordsOf(value.books, bookKeys, 'books');
  if (rawBooks.length !== manifest.originals.length) throw damaged('its library records and manifest list different books');
  const books: PlanBook[] = [];
  const bookIds = new Set<string>();
  rawBooks.forEach((book, index) => {
    const original = manifest.originals[index];
    const id = archiveIdOf(book.id);
    const sourceFilename = fileNameOf(book.source_filename);
    if (id === null || bookIds.has(id) || sourceFilename === null) throw damaged('its books are not readable');
    if (book.content_hash !== original.sha256 || book.byte_size !== original.byte_size || book.format !== original.format) {
      throw damaged('its library records and manifest list different books');
    }
    const editedTitle = book.edited_title === null ? null : plainLine(book.edited_title, 1, BOOK_TITLE_MAX);
    const editedAuthor = book.edited_author === null ? null : plainLine(book.edited_author, 0, BOOK_AUTHOR_MAX);
    const status = book.reading_status;
    const direction = book.direction_override;
    if (
      (book.edited_title !== null && editedTitle === null) ||
      (book.edited_author !== null && editedAuthor === null) ||
      typeof status !== 'string' ||
      !(READING_STATUSES as readonly string[]).includes(status) ||
      typeof book.favorite !== 'boolean' ||
      (direction !== null && direction !== 'ltr' && direction !== 'rtl') ||
      !isTime(book.added_at) ||
      (book.last_opened_at !== null && !isTime(book.last_opened_at))
    ) {
      throw damaged('its books are not readable');
    }
    bookIds.add(id);
    books.push({
      archiveId: id,
      format: original.format,
      contentHash: original.sha256,
      byteSize: original.byte_size,
      sourceFilename,
      editedTitle,
      editedAuthor,
      readingStatus: status as ReadingStatus,
      favorite: book.favorite,
      directionOverride: direction as 'ltr' | 'rtl' | null,
      addedAt: book.added_at as string,
      lastOpenedAt: book.last_opened_at as string | null,
      title: editedTitle ?? titleFromFilename(sourceFilename),
    });
  });
  const bookOf = (ref: unknown, what: string): string => {
    if (typeof ref !== 'string' || !bookIds.has(ref)) throw damaged(`its ${what} name a book it does not hold`);
    return ref;
  };

  const positioned = new Set<string>();
  const readingState = recordsOf(value.reading_state, ['book', 'locator', 'saved_at'], 'reading positions').map((row) => {
    const book = bookOf(row.book, 'reading positions');
    if (positioned.has(book) || !isObject(row.locator) || !isTime(row.saved_at)) throw damaged('its reading positions are not readable');
    positioned.add(book);
    return { book, locator: row.locator as unknown, savedAt: row.saved_at };
  });

  const perBook = (counts: Map<string, number>, book: string, max: number, what: string): void => {
    const next = (counts.get(book) ?? 0) + 1;
    if (next > max) throw damaged(`a book has more ${what} than Readnest keeps`);
    counts.set(book, next);
  };
  const bookmarkCounts = new Map<string, number>();
  const bookmarks = recordsOf(value.bookmarks, ['book', 'locator', 'label', 'created_at', 'updated_at'], 'bookmarks').map((row) => {
    const book = bookOf(row.book, 'bookmarks');
    const label = plainText(row.label, BOOKMARK_LABEL_MAX);
    if (label === null || !isObject(row.locator) || !isTime(row.created_at) || !isTime(row.updated_at)) throw damaged('its bookmarks are not readable');
    perBook(bookmarkCounts, book, BOOKMARKS_PER_BOOK_MAX, 'bookmarks');
    return { book, locator: row.locator as unknown, label, createdAt: row.created_at, updatedAt: row.updated_at };
  });

  const highlightCounts = new Map<string, number>();
  const annotations = recordsOf(value.annotations, ['book', 'kind', 'range', 'color', 'note', 'created_at', 'updated_at'], 'highlights').map((row) => {
    const book = bookOf(row.book, 'highlights');
    const range = normalisedRange(row.range);
    const note = plainText(row.note, ANNOTATION_NOTE_MAX);
    const color = row.color;
    if (
      row.kind !== 'highlight' ||
      range === null ||
      note === null ||
      typeof color !== 'string' ||
      !(ANNOTATION_COLORS as readonly string[]).includes(color) ||
      !isTime(row.created_at) ||
      !isTime(row.updated_at)
    ) {
      throw damaged('its highlights are not readable');
    }
    perBook(highlightCounts, book, ANNOTATIONS_PER_BOOK_MAX, 'highlights');
    return { book, range, color: color as AnnotationColor, note, createdAt: row.created_at, updatedAt: row.updated_at };
  });

  const rawCollections = recordsOf(value.collections, ['id', 'name', 'created_at'], 'collections');
  if (rawCollections.length > COLLECTIONS_MAX) throw damaged('it has more collections than Readnest keeps');
  const collectionIds = new Set<string>();
  const nameKeys = new Set<string>();
  const collections = rawCollections.map((row) => {
    const id = archiveIdOf(row.id);
    const name = plainLine(row.name, 1, COLLECTION_NAME_MAX);
    if (id === null || collectionIds.has(id) || name === null || !isTime(row.created_at)) throw damaged('its collections are not readable');
    const nameKey = nameKeyOf(name);
    if (nameKeys.has(nameKey)) throw damaged('it has two collections with the same name');
    collectionIds.add(id);
    nameKeys.add(nameKey);
    return { archiveId: id, name, nameKey, createdAt: row.created_at };
  });

  const pairs = new Set<string>();
  const members = recordsOf(value.collection_books, ['collection', 'book', 'added_at'], 'collections').map((row) => {
    const book = bookOf(row.book, 'collections');
    const collection = row.collection;
    if (typeof collection !== 'string' || !collectionIds.has(collection) || !isTime(row.added_at)) throw damaged('its collections are not readable');
    const pair = JSON.stringify([collection, book]);
    if (pairs.has(pair)) throw damaged('its collections are not readable');
    pairs.add(pair);
    return { collection, book, addedAt: row.added_at };
  });

  let preferences: LibraryPlan['preferences'] = null;
  if (value.preferences !== null) {
    const checked = isObject(value.preferences) && exactKeys(value.preferences, PREFERENCE_KEYS) ? checkedPreferences(value.preferences) : null;
    if (checked === null) throw damaged('its settings are not readable');
    preferences = checked as ReaderPreferences & LibraryPreferences;
  }

  return { books, readingState, bookmarks, annotations, collections, members, preferences };
}

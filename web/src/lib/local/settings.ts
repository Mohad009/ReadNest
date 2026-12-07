// Reader preferences and the per-book direction (DES-0002: Behaviour 4 and 6; Data ownership `preferences` and
// `books.direction_override`; Interfaces GET/PUT /api/preferences and PUT /api/books/:id/direction), and the library's shelf layout and
// sort kept with them (DES-0004: Data ownership `preferences`; Interfaces: "carry `library_view` and `library_sort` with their existing
// revision rule"). A PUT names the five reader preferences together, the two library ones (either or both), or both groups; what it
// leaves out keeps its saved value, so the Appearance panel and the library each save their own without knowing the other's.
//
// Both are saved as progress is (DES-0001): one BEGIN IMMEDIATE transaction that finds an earlier answer under the
// `operation_id` (the same request gets it again, another request under the same ID is `operation_id_reused`), matches
// `expected_revision` against the stored revision (0 when nothing is saved) and writes the next one together with the answer
// stored under the `operation_id`. A stale revision is a conflict that carries the current record, and writes nothing. Appearance
// settings never touch a reading position (DES-0002, I13): nothing here reads or writes `reading_state`.
import {
  DEFAULT_LIBRARY_PREFERENCES,
  DEFAULT_PREFERENCES,
  FONT_FAMILY_PREFERENCES,
  FONT_SIZE_RANGE,
  LIBRARY_LAYOUTS,
  LIBRARY_SORTS,
  LINE_HEIGHT_RANGE,
  PAGE_WIDTH_PREFERENCES,
  THEME_PREFERENCES,
  type DirectionRecord,
  type DirectionSetting,
  type ErrorCode,
  type LibraryPreferences,
  type PreferencesRecord,
  type ReaderPreferences,
} from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import { createOperations, hasOnly, hashOf, isObject, mutationOf } from './operations.ts';

export type MutationOutcome<Record> =
  | { kind: 'saved'; data: Record }
  | { kind: 'replayed'; data: Record }
  | { kind: 'conflict'; current: Record }
  | { kind: 'refused'; status: 400 | 404 | 409; code: ErrorCode };

export type PreferencesService = {
  /** The saved preferences, or the defaults at revision 0 when none are saved. */
  get(): PreferencesRecord;
  /** Saves `body` (the parsed JSON of the request, untrusted) as the profile's preferences. */
  save(body: unknown): MutationOutcome<PreferencesRecord>;
};

export type DirectionService = {
  /** Saves `body` (the parsed JSON of the request, untrusted) as the direction setting of a ready book. `bookId` is a UUID already parsed. */
  save(bookId: string, body: unknown): MutationOutcome<DirectionRecord>;
};

type PreferencesRow = ReaderPreferences & LibraryPreferences & { revision: number };

const PREFERENCE_KEYS = ['theme', 'font_size', 'font_family', 'line_height', 'page_width'] as const;
const LIBRARY_KEYS = ['library_view', 'library_sort'] as const;
const DIRECTIONS: readonly DirectionSetting[] = ['book', 'ltr', 'rtl'];

const oneOf = <T extends string>(allowed: readonly T[], value: unknown): value is T => typeof value === 'string' && (allowed as readonly string[]).includes(value);

/** What a PUT sets: the five reader preferences, the library's, or both, each group whole or absent (library keys can come one at a time). */
type PreferenceChanges = Partial<ReaderPreferences> & Partial<LibraryPreferences>;

/** The preferences in `body`, in a fixed key order, or null when a group is partial, a value is unknown or out of range, a key is not one of these, or nothing is named. */
export function checkedPreferences(body: Record<string, unknown>): PreferenceChanges | null {
  if (!hasOnly(body, ['operation_id', 'expected_revision', ...PREFERENCE_KEYS, ...LIBRARY_KEYS])) return null;
  const changes: PreferenceChanges = {};
  const readerKeys = PREFERENCE_KEYS.filter((key) => key in body);
  if (readerKeys.length > 0) {
    if (readerKeys.length !== PREFERENCE_KEYS.length) return null;
    const { theme, font_size: size, font_family: family, line_height: spacing, page_width: width } = body;
    if (!oneOf(THEME_PREFERENCES, theme) || !oneOf(FONT_FAMILY_PREFERENCES, family) || !oneOf(PAGE_WIDTH_PREFERENCES, width)) return null;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < FONT_SIZE_RANGE.min || size > FONT_SIZE_RANGE.max) return null;
    if (typeof spacing !== 'number' || !Number.isFinite(spacing) || spacing < LINE_HEIGHT_RANGE.min || spacing > LINE_HEIGHT_RANGE.max) return null;
    Object.assign(changes, { theme, font_size: size, font_family: family, line_height: spacing, page_width: width });
  }
  if ('library_view' in body) {
    if (!oneOf(LIBRARY_LAYOUTS, body.library_view)) return null;
    changes.library_view = body.library_view;
  }
  if ('library_sort' in body) {
    if (!oneOf(LIBRARY_SORTS, body.library_sort)) return null;
    changes.library_sort = body.library_sort;
  }
  return Object.keys(changes).length === 0 ? null : changes;
}

export function createPreferencesService({ db, profileId, now = Date.now }: { db: DatabaseSync; profileId: string; now?: () => number }): PreferencesService {
  // One row per profile, once saved.
  const stored = db.prepare('SELECT theme, font_size, font_family, line_height, page_width, library_view, library_sort, revision FROM preferences WHERE profile_id = ?');
  const insert = db.prepare(
    'INSERT INTO preferences (theme, font_size, font_family, line_height, page_width, library_view, library_sort, updated_at, profile_id, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
  );
  const update = db.prepare(
    'UPDATE preferences SET theme = ?, font_size = ?, font_family = ?, line_height = ?, page_width = ?, library_view = ?, library_sort = ?, updated_at = ?, revision = revision + 1 WHERE profile_id = ? AND revision = ?',
  );
  const operations = createOperations(db);

  const recordOf = (): PreferencesRecord => {
    const row = stored.get(profileId) as PreferencesRow | undefined;
    return row
      ? {
          revision: row.revision,
          theme: row.theme,
          font_size: row.font_size,
          font_family: row.font_family,
          line_height: row.line_height,
          page_width: row.page_width,
          library_view: row.library_view,
          library_sort: row.library_sort,
        }
      : { revision: 0, ...DEFAULT_PREFERENCES, ...DEFAULT_LIBRARY_PREFERENCES };
  };

  return {
    get: recordOf,

    save(body) {
      if (!isObject(body)) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const changes = checkedPreferences(body);
      if (mutation === null || changes === null) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operationId, expectedRevision } = mutation;
      // The request as it was sent: a replay is the same request, whatever has been saved since.
      const hash = hashOf({ expected_revision: expectedRevision, preferences: changes });

      return inTransaction<MutationOutcome<PreferencesRecord>>(db, () => {
        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === 'preferences' && earlier.request_hash === hash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as PreferencesRecord }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        const current = recordOf();
        if (current.revision !== expectedRevision) return { kind: 'conflict', current };

        const savedAt = new Date(now()).toISOString();
        const preferences: ReaderPreferences & LibraryPreferences = { ...current, ...changes };
        const values = [
          preferences.theme,
          preferences.font_size,
          preferences.font_family,
          preferences.line_height,
          preferences.page_width,
          preferences.library_view,
          preferences.library_sort,
          savedAt,
        ] as const;
        if (current.revision === 0) {
          insert.run(...values, profileId);
        } else if (Number(update.run(...values, profileId, expectedRevision).changes) !== 1) {
          // Unreachable inside BEGIN IMMEDIATE, but a write that matched nothing must never be acknowledged.
          throw new Error('the preferences changed during their own transaction');
        }
        const data: PreferencesRecord = { ...preferences, revision: current.revision + 1 };
        operations.record(operationId, 'preferences', hash, data, savedAt);
        return { kind: 'saved', data };
      });
    },
  };
}

type DirectionRow = { direction_override: 'ltr' | 'rtl' | null; direction_revision: number };

export function createDirectionService({ db, profileId, now = Date.now }: { db: DatabaseSync; profileId: string; now?: () => number }): DirectionService {
  const readyBook = db.prepare("SELECT direction_override, direction_revision FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const update = db.prepare("UPDATE books SET direction_override = ?, direction_revision = direction_revision + 1 WHERE profile_id = ? AND id = ? AND state = 'ready' AND direction_revision = ?");
  const operations = createOperations(db);

  const recordOf = (row: DirectionRow): DirectionRecord => ({ revision: row.direction_revision, direction: row.direction_override ?? 'book' });

  return {
    save(bookId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id', 'expected_revision', 'direction'])) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const mutation = mutationOf(body);
      const direction = body.direction;
      if (mutation === null || !oneOf(DIRECTIONS, direction)) return { kind: 'refused', status: 400, code: 'invalid_request' };
      const { operationId, expectedRevision } = mutation;
      const scope = `direction:${bookId}`;
      const hash = hashOf({ expected_revision: expectedRevision, direction });

      return inTransaction<MutationOutcome<DirectionRecord>>(db, () => {
        const row = readyBook.get(profileId, bookId) as DirectionRow | undefined;
        if (!row) return { kind: 'refused', status: 404, code: 'not_found' };
        const earlier = operations.find(operationId);
        if (earlier) {
          return earlier.scope === scope && earlier.request_hash === hash
            ? { kind: 'replayed', data: JSON.parse(earlier.response) as DirectionRecord }
            : { kind: 'refused', status: 409, code: 'operation_id_reused' };
        }
        if (row.direction_revision !== expectedRevision) return { kind: 'conflict', current: recordOf(row) };

        // "Book" clears the override: the package's own direction applies again.
        if (Number(update.run(direction === 'book' ? null : direction, profileId, bookId, expectedRevision).changes) !== 1) {
          // Unreachable inside BEGIN IMMEDIATE, but a write that matched nothing must never be acknowledged.
          throw new Error('the book changed during its own transaction');
        }
        const data: DirectionRecord = { revision: row.direction_revision + 1, direction };
        operations.record(operationId, scope, hash, data, new Date(now()).toISOString());
        return { kind: 'saved', data };
      });
    },
  };
}

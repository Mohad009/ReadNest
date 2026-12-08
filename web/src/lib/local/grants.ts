// Read grants (DES-0002, "Two hosts on one port" rules 3 and 4; D-029). Opening an EPUB or PDF creates a grant: 32 random
// bytes as base64url, kept only in this process's memory under its SHA-256 with the book, the session, the creation time and
// the last use. It lasts until the reader closes it, until 8 hours pass without a request, until its session is revoked or
// expires, or until the runtime stops; at most 32 live at once, the least recently used dropped first (the hosted demo sets
// its own limits: `demo` below).
//
// Every use rechecks, in this order: the grant exists and has not gone idle; its session is still valid; its book still
// exists and is ready. They are read from SQLite at the request, so a revoked session or a deleted book ends a grant at once
// (a book being deleted is no longer ready, I21); deleting a book also drops its grants from memory (revokeBook).
import { readFile } from 'node:fs/promises';
import {
  GRANT_IDLE_MS,
  GRANT_MAX_LIVE,
  type BookFormat,
  type DirectionSetting,
  type EpubManifestV1,
  type ErrorCode,
  type OpenedBook,
  type PdfManifestV1,
  type ReaderCapability,
} from '../contracts.ts';
import { hashToken, isTokenShape, newToken } from './auth.ts';
import type { DatabaseSync } from './database.ts';
import { sessionCookieValues } from './gate.ts';
import { preparedManifest } from './storage.ts';

type Grant = { bookId: string; sessionId: string; createdAt: number; lastUsedAt: number };

/** What a live grant opens: its book and that book's format. */
export type GrantTarget = { bookId: string; format: 'epub' | 'pdf' };

export type OpenOutcome = { kind: 'opened'; data: OpenedBook } | { kind: 'refused'; status: number; code: ErrorCode };

export type ReadGrants = {
  /**
   * Opens a ready EPUB or PDF for the caller: checks its prepared manifest against the book, sets `last_opened_at` and moves
   * an unread book to Reading (as TXT does; neither in demo mode, T-0077), and creates the grant. `cookieHeader` is the request's Cookie header; the gate has
   * already required a valid session, which is looked up again here to bind the grant to it. `id` is a UUID already parsed.
   */
  open(id: string, cookieHeader: string | null): Promise<OpenOutcome>;
  /** Ends a grant. An unknown or malformed one is not an error. */
  close(grant: string): void;
  /** The book a grant opens after the rechecks of rule 4, or null (the caller answers 404 and nothing more). It counts as a use. */
  resolve(grant: string): GrantTarget | null;
  /**
   * Drops every grant of a book from memory, as its deletion does (DES-0004, Risks), so a grant that can no longer be used does not
   * keep one of the 32 slots. The state check of `resolve` already refuses them; this frees them. Returns how many were dropped.
   */
  revokeBook(bookId: string): number;
  /** How many grants are alive (for tests). */
  size(): number;
};

type ReadGrantsOptions = {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  /** The content origin, `http://localhost:<port>`; asked when a grant is opened, since the port is known only once listening. */
  contentOrigin: () => string;
  now?: () => number;
  /**
   * Demo mode only (T-0076): no grant is ever closed there (the gate refuses `DELETE /api/grants/:g`) and many visitors share the
   * runtime, so the limits differ: `maxLive` in all (instead of 32), at most `maxPerSession` for one session (its least recently
   * used dropped first), and `onUse` told the grant's session at every use so the session slides while its visitor reads.
   */
  demo?: { maxLive: number; maxPerSession: number; onUse: (sessionId: string) => void };
  /** The session cookie's name (default `readnest_session`; `__Host-readnest_session` in a demo on https, T-0099). */
  cookieName?: string;
};

const iso = (ms: number): string => new Date(ms).toISOString();

type BookRow = { format: BookFormat; content_hash: string; direction_override: 'ltr' | 'rtl' | null };

export function createReadGrants({ db, dataRoot, profileId, contentOrigin, now = Date.now, demo, cookieName }: ReadGrantsOptions): ReadGrants {
  const maxLive = demo?.maxLive ?? GRANT_MAX_LIVE;
  // A Map keeps insertion order, and a use re-inserts, so the first key is always the least recently used grant.
  const live = new Map<string, Grant>();

  const sessionByToken = db.prepare('SELECT id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?');
  const sessionById = db.prepare('SELECT 1 AS ok FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?');
  const readyBook = db.prepare("SELECT format, content_hash, direction_override FROM books WHERE profile_id = ? AND id = ? AND state = 'ready'");
  const markOpened = db.prepare("UPDATE books SET last_opened_at = ?, revision = revision + CASE reading_status WHEN 'to_read' THEN 1 ELSE 0 END, reading_status = CASE reading_status WHEN 'to_read' THEN 'reading' ELSE reading_status END WHERE id = ? AND state = 'ready'");

  const sessionOf = (cookieHeader: string | null): string | null => {
    for (const value of sessionCookieValues(cookieHeader ?? undefined, cookieName)) {
      if (!isTokenShape(value)) continue;
      const row = sessionByToken.get(hashToken(value), iso(now())) as { id: string } | undefined;
      if (row) return row.id;
    }
    return null;
  };

  /** The prepared manifest of a book, if it is the one that was imported; null when it is not (a missing, unreadable or foreign file). */
  async function manifestOf(id: string, book: BookRow): Promise<EpubManifestV1 | PdfManifestV1 | null> {
    try {
      const manifest = JSON.parse(await readFile(preparedManifest(dataRoot, id), 'utf8')) as EpubManifestV1 | PdfManifestV1;
      return manifest.format === book.format && manifest.content_version === book.content_hash ? manifest : null;
    } catch {
      return null;
    }
  }

  function capabilitiesOf(manifest: EpubManifestV1 | PdfManifestV1): ReaderCapability[] {
    // Search and highlights are DES-0003's: an EPUB has both; a PDF with a text layer can be searched, and takes no highlight.
    if (manifest.format === 'epub') return ['toc', 'text_settings', 'search', 'highlights'];
    const capabilities: ReaderCapability[] = ['zoom', 'page_entry'];
    if (Array.isArray(manifest.outline) && manifest.outline.length > 0) capabilities.push('outline');
    if (manifest.has_text) capabilities.push('text_layer', 'search');
    return capabilities;
  }

  return {
    async open(id, cookieHeader) {
      const refused = (status: number, code: ErrorCode): OpenOutcome => ({ kind: 'refused', status, code });
      const before = readyBook.get(profileId, id) as BookRow | undefined;
      // A TXT book renders in the app document and has no grant (DES-0001), so it is not found here either.
      if (!before || before.format === 'txt') return refused(404, 'not_found');
      const manifest = await manifestOf(id, before);
      if (manifest === null) return refused(409, 'content_mismatch');

      // After the file read: the session and the book are looked up again, and the grant made, with nothing awaited between.
      const sessionId = sessionOf(cookieHeader);
      if (sessionId === null) return refused(401, 'session_expired');
      const book = readyBook.get(profileId, id) as BookRow | undefined;
      if (!book || book.format === 'txt' || book.content_hash !== before.content_hash) return refused(404, 'not_found');

      const at = now();
      // The hosted demo is read-only: opening a book there changes nothing in the shared library (T-0077).
      if (!demo) markOpened.run(iso(at), id);
      const grant = newToken();
      if (demo) {
        // The session's own grants, least recently used first (the Map's order); the oldest go until one more fits.
        const own = [...live].filter(([, held]) => held.sessionId === sessionId).map(([key]) => key);
        for (const key of own.slice(0, Math.max(0, own.length - demo.maxPerSession + 1))) live.delete(key);
      }
      if (live.size >= maxLive) {
        const oldest = live.keys().next();
        if (!oldest.done) live.delete(oldest.value);
      }
      live.set(hashToken(grant), { bookId: id, sessionId, createdAt: at, lastUsedAt: at });
      const direction: DirectionSetting = book.direction_override ?? 'book';
      return {
        kind: 'opened',
        data: { grant, frame_url: `${contentOrigin()}/r/${grant}/`, format: book.format, capabilities: capabilitiesOf(manifest), direction },
      };
    },

    close(grant) {
      if (isTokenShape(grant)) live.delete(hashToken(grant));
    },

    resolve(grant) {
      if (!isTokenShape(grant)) return null;
      const key = hashToken(grant);
      const found = live.get(key);
      if (!found) return null;
      const at = now();
      // 1. Not expired. 2. Its session is still valid. 3. Its book still exists and is ready. A failure ends the grant for good.
      const book =
        at - found.lastUsedAt < GRANT_IDLE_MS && sessionById.get(found.sessionId, iso(at)) !== undefined
          ? (readyBook.get(profileId, found.bookId) as BookRow | undefined)
          : undefined;
      if (!book || book.format === 'txt') {
        live.delete(key);
        return null;
      }
      found.lastUsedAt = at;
      demo?.onUse(found.sessionId);
      live.delete(key);
      live.set(key, found);
      return { bookId: found.bookId, format: book.format };
    },

    revokeBook(bookId) {
      let dropped = 0;
      for (const [key, grant] of live) {
        if (grant.bookId === bookId) {
          live.delete(key);
          dropped += 1;
        }
      }
      return dropped;
    },

    size() {
      return live.size;
    },
  };
}

// Launch tokens, sessions and the control secret (DES-0001, "Gate" rules 3 to 5; D-025, D-031).
//
// Launch and session tokens are 32 random bytes, base64url. Only their SHA-256 is stored. A launch token expires
// after 10 minutes and is marked used in the same transaction that creates the session, so it works once.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { inTransaction, type DatabaseSync } from './database.ts';

export const LAUNCH_TOKEN_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** 32 random bytes as base64url (43 characters). */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Whether a string can be a token at all. Anything else is refused without a database lookup. */
export function isTokenShape(value: string): boolean {
  return TOKEN_SHAPE.test(value);
}

/** The stored form of a token: SHA-256 as 64 lower-case hex characters. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Compares two secrets without leaking where they differ. */
export function secretsMatch(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** A demo session's expiry is moved on at most once per this interval (T-0076). */
export const DEMO_SLIDE_STEP_MS = 60 * 1000;
/** However much it is used, a demo session ends this long after it was made (T-0076); the visitor's next page gets a new one. */
export const DEMO_SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;

export type AuthStore = {
  /** The one profile's ID, created at the first start. */
  profileId: string;
  /** A new launch token for the one profile. Print or return it once; only its hash is kept. */
  issueLaunchToken(): string;
  /** Spends a launch token and opens a session. Returns the session token, or null for an unknown, used or expired token. */
  exchangeLaunchToken(token: string): string | null;
  isSessionValid(token: string): boolean;
  /**
   * Demo mode only: opens a session for a visitor with no launch link, valid for `ttlMs`. Expired sessions are deleted first; if
   * `maxActive` unexpired ones remain, the least recently used (the soonest to expire, since demo sessions slide) are deleted
   * too, so the table cannot grow without limit.
   */
  issueDemoSession(ttlMs: number, maxActive: number): string;
  /**
   * Demo mode only: like `isSessionValid`, and a valid session's expiry moves to `ttlMs` from now (T-0076), so a visitor who is
   * reading is not cut off mid-book, up to `DEMO_SESSION_MAX_AGE_MS` after it was made. The write is skipped while less than
   * `DEMO_SLIDE_STEP_MS` has passed since the last move.
   */
  useDemoSession(token: string, ttlMs: number): boolean;
  /** Demo mode only: the same slide for a session known by its ID, as a read grant's use does (grants.ts). */
  slideDemoSession(sessionId: string, ttlMs: number): void;
  /** Deletes expired launch tokens and expired sessions. */
  purgeExpired(): void;
};

export function createAuthStore(db: DatabaseSync, now: () => number = Date.now): AuthStore {
  const existing = db.prepare('SELECT id FROM profiles ORDER BY created_at LIMIT 1').get() as { id: string } | undefined;
  let profileId = existing?.id;
  if (!profileId) {
    profileId = randomUUID();
    db.prepare('INSERT INTO profiles (id, created_at) VALUES (?, ?)').run(profileId, iso(now()));
  }
  const owner = profileId;

  const insertLaunch = db.prepare('INSERT INTO launch_tokens (token_hash, profile_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
  const spendLaunch = db.prepare('UPDATE launch_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?');
  const insertSession = db.prepare('INSERT INTO sessions (id, profile_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)');
  const findSession = db.prepare('SELECT 1 AS ok FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?');
  const purgeLaunch = db.prepare('DELETE FROM launch_tokens WHERE expires_at <= ?');
  const purgeSessions = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const countSessions = db.prepare('SELECT COUNT(*) AS n FROM sessions');
  const trimSessions = db.prepare('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions ORDER BY expires_at, id LIMIT ?)');
  // `expires_at <= ?` (the new expiry less one step) keeps a busy session from writing on every request; the new expiry never
  // passes `created_at` + DEMO_SESSION_MAX_AGE_MS (ISO text in the same form as `toISOString`, so text order is time order).
  const maxEnd = `strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+${DEMO_SESSION_MAX_AGE_MS / 1000} seconds')`;
  const slide = (key: 'token_hash' | 'id') =>
    db.prepare(`UPDATE sessions SET expires_at = min(?, ${maxEnd}) WHERE ${key} = ? AND revoked_at IS NULL AND expires_at > ? AND expires_at <= ? AND expires_at < ${maxEnd}`);
  const slideByHash = slide('token_hash');
  const slideById = slide('id');

  return {
    profileId: owner,
    issueLaunchToken() {
      const token = newToken();
      const at = now();
      insertLaunch.run(hashToken(token), owner, iso(at), iso(at + LAUNCH_TOKEN_TTL_MS));
      return token;
    },
    exchangeLaunchToken(token) {
      if (!isTokenShape(token)) return null;
      const at = now();
      return inTransaction(db, () => {
        const spent = spendLaunch.run(iso(at), hashToken(token), iso(at));
        if (Number(spent.changes) !== 1) return null;
        const sessionToken = newToken();
        insertSession.run(randomUUID(), owner, hashToken(sessionToken), iso(at), iso(at + SESSION_TTL_SECONDS * 1000));
        return sessionToken;
      });
    },
    isSessionValid(token) {
      if (!isTokenShape(token)) return false;
      return findSession.get(hashToken(token), iso(now())) !== undefined;
    },
    issueDemoSession(ttlMs, maxActive) {
      const at = now();
      const sessionToken = newToken();
      inTransaction(db, () => {
        purgeSessions.run(iso(at));
        const { n } = countSessions.get() as { n: number };
        if (n >= maxActive) trimSessions.run(n - maxActive + 1);
        insertSession.run(randomUUID(), owner, hashToken(sessionToken), iso(at), iso(at + ttlMs));
      });
      return sessionToken;
    },
    useDemoSession(token, ttlMs) {
      if (!isTokenShape(token)) return false;
      const at = now();
      const hash = hashToken(token);
      if (findSession.get(hash, iso(at)) === undefined) return false;
      slideByHash.run(iso(at + ttlMs), hash, iso(at), iso(at + ttlMs - DEMO_SLIDE_STEP_MS));
      return true;
    },
    slideDemoSession(sessionId, ttlMs) {
      const at = now();
      slideById.run(iso(at + ttlMs), sessionId, iso(at), iso(at + ttlMs - DEMO_SLIDE_STEP_MS));
    },
    purgeExpired() {
      const at = iso(now());
      purgeLaunch.run(at);
      purgeSessions.run(at);
    },
  };
}

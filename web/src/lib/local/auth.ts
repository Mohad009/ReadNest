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
   * `maxActive` unexpired ones remain, the oldest are deleted too, so the table cannot grow without limit.
   */
  issueDemoSession(ttlMs: number, maxActive: number): string;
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
  const trimSessions = db.prepare('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions ORDER BY created_at, id LIMIT ?)');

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
    purgeExpired() {
      const at = iso(now());
      purgeLaunch.run(at);
      purgeSessions.run(at);
    },
  };
}

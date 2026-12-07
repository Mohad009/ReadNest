import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  DEMO_SESSION_MAX_AGE_MS,
  DEMO_SLIDE_STEP_MS,
  LAUNCH_TOKEN_TTL_MS,
  SESSION_TTL_SECONDS,
  createAuthStore,
  hashToken,
  isTokenShape,
  newToken,
  secretsMatch,
} from '../src/lib/local/auth.ts';
import { openDatabase } from '../src/lib/local/database.ts';
import { migrate } from '../src/lib/local/migrations.ts';

function setup(start = Date.UTC(2026, 10, 16, 12, 0, 0)) {
  const clock = { now: start };
  const db = openDatabase(':memory:');
  migrate(db);
  const auth = createAuthStore(db, () => clock.now);
  return { db, auth, clock };
}

const rows = (db: ReturnType<typeof setup>['db'], table: string) => db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];

test('tokens: 32 random bytes as base64url, distinct each time', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i += 1) {
    const token = newToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(token, 'base64url').length, 32);
    assert.ok(isTokenShape(token));
    seen.add(token);
  }
  assert.equal(seen.size, 50);
});

test('tokens: the stored form is the SHA-256 hex and tokens of the wrong shape are not tokens', () => {
  const token = newToken();
  assert.equal(hashToken(token), createHash('sha256').update(token).digest('hex'));
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  for (const value of ['', 'not-a-token', 'A'.repeat(42), 'A'.repeat(44), 'A'.repeat(42) + '=', 'A'.repeat(42) + '/', ' ' + 'A'.repeat(42)]) {
    assert.equal(isTokenShape(value), false, JSON.stringify(value));
  }
});

test('tokens: secretsMatch compares exact values', () => {
  const secret = newToken();
  assert.equal(secretsMatch(secret, secret), true);
  assert.equal(secretsMatch(secret + 'x', secret), false);
  assert.equal(secretsMatch('', secret), false);
  assert.equal(secretsMatch(newToken(), secret), false);
});

test('launch token: only its hash is stored, and it expires after 10 minutes', () => {
  const { db, auth } = setup();
  const token = auth.issueLaunchToken();
  const [row] = rows(db, 'launch_tokens');
  assert.equal(row?.token_hash, hashToken(token));
  assert.equal(row?.used_at, null);
  assert.equal(Date.parse(String(row?.expires_at)) - Date.parse(String(row?.created_at)), LAUNCH_TOKEN_TTL_MS);
  assert.equal(LAUNCH_TOKEN_TTL_MS, 600_000);
  assert.ok(!JSON.stringify(rows(db, 'launch_tokens')).includes(token), 'the raw token is nowhere in the table');
});

test('launch token: exchanged once for a session, and never again', () => {
  const { db, auth } = setup();
  const token = auth.issueLaunchToken();
  const session = auth.exchangeLaunchToken(token);
  assert.ok(session && isTokenShape(session), 'a session token');
  assert.notEqual(session, token);
  assert.equal(auth.isSessionValid(session), true);
  assert.equal(rows(db, 'launch_tokens')[0]?.used_at !== null, true, 'marked used');
  assert.equal(auth.exchangeLaunchToken(token), null, 'second use');
  assert.equal(auth.exchangeLaunchToken(token), null, 'third use');
  assert.equal(rows(db, 'sessions').length, 1, 'no second session');
});

test('session: only its hash is stored and it lasts 30 days', () => {
  const { db, auth, clock } = setup();
  const session = auth.exchangeLaunchToken(auth.issueLaunchToken());
  assert.ok(session);
  const [row] = rows(db, 'sessions');
  assert.equal(row?.token_hash, hashToken(session));
  assert.ok(!JSON.stringify(rows(db, 'sessions')).includes(session), 'the raw session token is nowhere in the table');
  assert.equal(Date.parse(String(row?.expires_at)) - Date.parse(String(row?.created_at)), SESSION_TTL_SECONDS * 1000);
  assert.equal(SESSION_TTL_SECONDS, 2_592_000);

  clock.now += SESSION_TTL_SECONDS * 1000 - 1;
  assert.equal(auth.isSessionValid(session), true, 'one millisecond before expiry');
  clock.now += 1;
  assert.equal(auth.isSessionValid(session), false, 'at expiry');
});

test('launch token: an expired token is refused, and the boundary is the expiry instant', () => {
  const { auth, clock } = setup();
  const late = auth.issueLaunchToken();
  clock.now += LAUNCH_TOKEN_TTL_MS;
  assert.equal(auth.exchangeLaunchToken(late), null, 'at expiry');

  const justInTime = auth.issueLaunchToken();
  clock.now += LAUNCH_TOKEN_TTL_MS - 1;
  assert.ok(auth.exchangeLaunchToken(justInTime), 'one millisecond before expiry');
});

test('launch token: unknown, malformed and session tokens are refused', () => {
  const { auth } = setup();
  const launch = auth.issueLaunchToken();
  assert.equal(auth.exchangeLaunchToken(newToken()), null, 'unknown');
  assert.equal(auth.exchangeLaunchToken('A'.repeat(43)), null);
  assert.equal(auth.exchangeLaunchToken('not-a-token'), null);
  assert.equal(auth.exchangeLaunchToken(''), null);
  const session = auth.exchangeLaunchToken(launch);
  assert.ok(session);
  assert.equal(auth.exchangeLaunchToken(session), null, 'a session token is not a launch token');
  assert.equal(auth.isSessionValid(launch), false, 'a launch token is not a session token');
});

test('session: unknown, malformed, revoked and expired sessions are not valid', () => {
  const { db, auth, clock } = setup();
  const session = auth.exchangeLaunchToken(auth.issueLaunchToken());
  assert.ok(session);
  for (const value of ['', 'garbage', 'A'.repeat(43), newToken()]) assert.equal(auth.isSessionValid(value), false, value);
  assert.equal(auth.isSessionValid(session), true);

  db.prepare('UPDATE sessions SET revoked_at = ?').run(new Date(clock.now).toISOString());
  assert.equal(auth.isSessionValid(session), false, 'revoked');
});

test('exchange: the token is spent in the same transaction that creates the session', () => {
  const { db, auth } = setup();
  const token = auth.issueLaunchToken();
  db.exec('DROP TABLE sessions');
  assert.throws(() => auth.exchangeLaunchToken(token));
  assert.equal(rows(db, 'launch_tokens')[0]?.used_at, null, 'the failed exchange did not spend the token');
});

test('purgeExpired removes expired launch tokens and sessions and keeps the rest', () => {
  const { db, auth, clock } = setup();
  const keepSession = auth.exchangeLaunchToken(auth.issueLaunchToken());
  assert.ok(keepSession);
  auth.issueLaunchToken();
  clock.now += LAUNCH_TOKEN_TTL_MS + 1;
  const fresh = auth.issueLaunchToken();
  auth.purgeExpired();
  const remaining = rows(db, 'launch_tokens');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.token_hash, hashToken(fresh));
  assert.equal(auth.isSessionValid(keepSession), true);

  clock.now += SESSION_TTL_SECONDS * 1000;
  auth.purgeExpired();
  assert.equal(rows(db, 'sessions').length, 0);
});

test('profile: one row, created at the first start and reused afterwards', () => {
  const { db, auth, clock } = setup();
  assert.equal(rows(db, 'profiles').length, 1);
  assert.equal(rows(db, 'profiles')[0]?.id, auth.profileId);
  const again = createAuthStore(db, () => clock.now);
  assert.equal(again.profileId, auth.profileId);
  assert.equal(rows(db, 'profiles').length, 1);
});

test('demo sessions slide while used, at most one write a minute, and the cap drops the least recently used (T-0076)', () => {
  const { db, auth, clock } = setup();
  const ttl = 30 * 60 * 1000;
  const expiry = (token: string): number => Date.parse((db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(hashToken(token)) as { expires_at: string }).expires_at);
  const start = clock.now;
  const a = auth.issueDemoSession(ttl, 3);
  const b = auth.issueDemoSession(ttl, 3);
  assert.equal(expiry(a), start + ttl);

  clock.now += DEMO_SLIDE_STEP_MS - 1;
  assert.equal(auth.useDemoSession(a, ttl), true);
  assert.equal(expiry(a), start + ttl, 'within a minute of the last move: no write');
  clock.now += 1;
  assert.equal(auth.useDemoSession(a, ttl), true);
  assert.equal(expiry(a), clock.now + ttl, 'moved on');

  clock.now = start + ttl - 1000;
  assert.equal(auth.useDemoSession(a, ttl), true, 'a used session outlives the first half hour');
  clock.now = start + ttl + 1000;
  assert.equal(auth.useDemoSession(a, ttl), true);
  assert.equal(auth.useDemoSession(b, ttl), false, 'an unused one expires');
  assert.equal(auth.isSessionValid(b), false);
  assert.equal(auth.useDemoSession('not a token', ttl), false);

  // The cap: c and d are issued after a's last use, then a is used again; the next session drops c, the least recently used.
  const c = auth.issueDemoSession(ttl, 3);
  clock.now += DEMO_SLIDE_STEP_MS;
  const d = auth.issueDemoSession(ttl, 3);
  clock.now += DEMO_SLIDE_STEP_MS;
  assert.equal(auth.useDemoSession(a, ttl), true);
  auth.issueDemoSession(ttl, 3);
  assert.equal(auth.isSessionValid(a), true, 'the session in use stays');
  assert.equal(auth.isSessionValid(c), false, 'the least recently used went');
  assert.equal(auth.isSessionValid(d), true);

  // By ID, as a read grant's use does; a revoked or expired session is not brought back.
  const before = expiry(d);
  clock.now += DEMO_SLIDE_STEP_MS;
  const dId = (db.prepare('SELECT id FROM sessions WHERE token_hash = ?').get(hashToken(d)) as { id: string }).id;
  auth.slideDemoSession(dId, ttl);
  assert.equal(expiry(d), clock.now + ttl);
  assert.ok(expiry(d) > before);
  clock.now += 2 * ttl;
  auth.slideDemoSession(dId, ttl);
  assert.equal(auth.isSessionValid(d), false, 'an expired session is not revived');
});

test('a demo session in constant use still ends DEMO_SESSION_MAX_AGE_MS after it was made (T-0076)', () => {
  const { auth, clock } = setup();
  const ttl = 30 * 60 * 1000;
  const start = clock.now;
  const token = auth.issueDemoSession(ttl, 10);
  while (clock.now < start + DEMO_SESSION_MAX_AGE_MS - 1000) {
    clock.now += 10 * 60 * 1000;
    if (clock.now < start + DEMO_SESSION_MAX_AGE_MS) assert.equal(auth.useDemoSession(token, ttl), true, `used at ${clock.now - start}`);
  }
  clock.now = start + DEMO_SESSION_MAX_AGE_MS;
  assert.equal(auth.useDemoSession(token, ttl), false, 'ended at the cap, not slid past it');
});

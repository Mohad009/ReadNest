// New demo sessions per visitor address (owner, 7 December 2026; milestone review at e269d49, finding 4): a client past
// Cloudflare's challenge that drops its cookie must not be able to push every other visitor's session out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNewSessionLimiter, demoClientAddress, DEMO_NEW_SESSIONS_PER_ADDRESS } from '../src/lib/local/demo.ts';

test('demo limit: an IPv4 address counts as itself, an IPv6 address by its /64; anything else shares the "" bucket', () => {
  assert.equal(demoClientAddress('203.0.113.7'), '203.0.113.7');
  assert.equal(demoClientAddress(['198.51.100.2']), '198.51.100.2');
  // T-0091 (task review of eed99c8): one /64 is one visitor, however its addresses are written.
  assert.equal(demoClientAddress(' 2001:DB8::1 '), '2001:db8:0:0::/64');
  assert.equal(demoClientAddress('2001:db8:0:0:ffff:1:2:3'), '2001:db8:0:0::/64');
  assert.equal(demoClientAddress('2001:0db8:0000:0000:0000:0000:0000:0009'), '2001:db8:0:0::/64');
  assert.equal(demoClientAddress('2001:db8:0:1::9'), '2001:db8:0:1::/64', 'the next /64 is another visitor');
  assert.equal(demoClientAddress('::ffff:203.0.113.7'), '203.0.113.7', 'an IPv4-mapped address counts as its IPv4 address');
  assert.equal(demoClientAddress('64:ff9b::203.0.113.7'), '64:ff9b:0:0::/64');
  for (const odd of [undefined, '', '   ', '203.0.113.7, 198.51.100.2', 'evil.example', '1.2.3.4\u0000', 'a'.repeat(46), '::1 x', '256.1.1.1', '1.2.3', '1::2::3', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', '12345::1', ':::', 'g::1', '1.2.3.4::1', '1.2.3.4:1::']) {
    assert.equal(demoClientAddress(odd), '', JSON.stringify(odd));
  }
});

test('demo limit: an address gets its quota a minute, then is refused until the window ends; others are not affected', () => {
  let clock = 0;
  const limiter = createNewSessionLimiter({ perWindow: 3, windowMs: 60_000, now: () => clock });
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), false);
  assert.equal(limiter.allow('b'), true, 'another address has its own count');
  clock = 59_999;
  assert.equal(limiter.allow('a'), false, 'still the same minute');
  clock = 60_000;
  assert.equal(limiter.allow('a'), true, 'a new minute');
  assert.equal(DEMO_NEW_SESSIONS_PER_ADDRESS, 20);
});

test('demo limit: two addresses in one IPv6 /64 share a count', () => {
  const limiter = createNewSessionLimiter({ perWindow: 2, now: () => 0 });
  assert.equal(limiter.allow(demoClientAddress('2001:db8:1:2::a')), true);
  assert.equal(limiter.allow(demoClientAddress('2001:db8:1:2:dead:beef:0:1')), true);
  assert.equal(limiter.allow(demoClientAddress('2001:db8:1:2::ffff')), false, 'a third address in the same /64');
  assert.equal(limiter.allow(demoClientAddress('2001:db8:1:3::a')), true, 'another /64');
});

test('demo limit: a clock that steps back starts a new window, not a longer one (T-0092)', () => {
  let clock = 1_000_000;
  const limiter = createNewSessionLimiter({ perWindow: 1, windowMs: 60_000, now: () => clock });
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), false);
  clock -= 3_600_000; // an hour back
  assert.equal(limiter.allow('a'), true);
});

test('demo limit: requests without an address share one count (fail safe), never an unlimited one', () => {
  const limiter = createNewSessionLimiter({ perWindow: 2, now: () => 0 });
  assert.equal(limiter.allow(demoClientAddress(undefined)), true);
  assert.equal(limiter.allow(demoClientAddress('not an address')), true);
  assert.equal(limiter.allow(demoClientAddress('')), false);
});

test('demo limit: memory is bounded; expired windows go first, then the oldest', () => {
  let clock = 0;
  const limiter = createNewSessionLimiter({ perWindow: 1, windowMs: 1000, maxTracked: 3, now: () => clock });
  for (const a of ['a', 'b', 'c']) assert.equal(limiter.allow(a), true);
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.allow('d'), true);
  assert.equal(limiter.size(), 3, 'the oldest window (a) was forgotten');
  assert.equal(limiter.allow('a'), true, 'a starts again: it was forgotten');
  clock = 5000;
  for (let i = 0; i < 100; i += 1) limiter.allow(`x${i}`);
  assert.ok(limiter.size() <= 3);
});

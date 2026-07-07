import { describe, it, expect } from 'vitest';
import {
  RATE_LIMITS_PER_HOUR,
  limitForAuthType,
  sourceVerificationLimitForAuthType,
  checkRateLimit,
  recordUsage,
  checkSourceVerificationRateLimit,
  checkAndRecordAttempt,
} from '../rate-limit.js';
import { createFakeKV, createBarrier } from './fake-kv.js';

// A fixed instant so window keys are deterministic across a test.
const NOW = 1_700_000_000_000;
const WINDOW = Math.floor(NOW / 3_600_000);

/**
 * Pins the six hourly rate-limit thresholds directly. `handler.test.ts` fully
 * mocks '../rate-limit.js', so nothing else in the suite protects these
 * numbers — a value edit here should be the only thing that breaks this file.
 */
describe('rate-limit thresholds', () => {
  describe('limitForAuthType (generation)', () => {
    it('free: 1 request/hour', () => {
      expect(limitForAuthType('free')).toBe(1);
    });

    it('credits: 10 requests/hour', () => {
      expect(limitForAuthType('credits')).toBe(10);
    });

    it('byok: 30 requests/hour', () => {
      expect(limitForAuthType('byok')).toBe(30);
    });
  });

  describe('sourceVerificationLimitForAuthType', () => {
    it('free: 10 verifications/hour', () => {
      expect(sourceVerificationLimitForAuthType('free')).toBe(10);
    });

    it('credits: 60 verifications/hour', () => {
      expect(sourceVerificationLimitForAuthType('credits')).toBe(60);
    });

    it('byok: 120 verifications/hour', () => {
      expect(sourceVerificationLimitForAuthType('byok')).toBe(120);
    });
  });

  it('RATE_LIMITS_PER_HOUR matches the six pinned thresholds exactly', () => {
    expect(RATE_LIMITS_PER_HOUR).toEqual({
      generation: { free: 1, credits: 10, byok: 30 },
      sourceVerification: { free: 10, credits: 60, byok: 120 },
    });
  });
});

/**
 * These drive the REAL rate-limit.ts logic through a fake KVNamespace (see
 * ./fake-kv.ts). handler.test.ts mocks this module wholesale, so this is the
 * only place the get-then-put accounting and its accepted concurrency race are
 * exercised end to end.
 */
describe('KV-backed accounting (real logic, fake KV)', () => {
  it('checkRateLimit allows below the ceiling and blocks at it', async () => {
    const kv = createFakeKV();

    const first = await checkRateLimit('device-a', 'free', kv, undefined, NOW);
    expect(first.allowed).toBe(true);

    await recordUsage('device-a', 'free', kv, undefined, NOW);

    const second = await checkRateLimit('device-a', 'free', kv, undefined, NOW);
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('Free generation limit reached.');
    expect(second.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('recordUsage increments the per-window counter', async () => {
    const kv = createFakeKV();
    const key = `rl:byok:device-b:${WINDOW}`;

    await recordUsage('device-b', 'byok', kv, undefined, NOW);
    expect(kv.store.get(key)).toBe('1');

    await recordUsage('device-b', 'byok', kv, undefined, NOW);
    expect(kv.store.get(key)).toBe('2');
  });

  it('checkSourceVerificationRateLimit records and blocks on its own tier', async () => {
    const kv = createFakeKV();

    // free source-verification ceiling is 10 — the first call records, the
    // eleventh is rejected.
    for (let i = 0; i < 10; i += 1) {
      const result = await checkSourceVerificationRateLimit('device-c', 'free', kv, undefined, NOW);
      expect(result.allowed).toBe(true);
    }

    const blocked = await checkSourceVerificationRateLimit('device-c', 'free', kv, undefined, NOW);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('Source verification limit exceeded.');
  });

  it('checkAndRecordAttempt records the attempt and reports allowed below the ceiling', async () => {
    const kv = createFakeKV();
    const key = `rl:byok:device-e:${WINDOW}`;

    const result = await checkAndRecordAttempt('device-e', 'byok', kv, undefined, NOW);
    expect(result.allowed).toBe(true);
    // The attempt is recorded up front (not deferred to success).
    expect(kv.store.get(key)).toBe('1');
    expect(kv.putCount).toBe(1);
  });

  it('checkAndRecordAttempt throttles at the ceiling without over-recording', async () => {
    const kv = createFakeKV();

    // free generation ceiling is 1: first attempt allowed + recorded, second blocked.
    const first = await checkAndRecordAttempt('device-f', 'free', kv, undefined, NOW);
    expect(first.allowed).toBe(true);

    const second = await checkAndRecordAttempt('device-f', 'free', kv, undefined, NOW);
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('Free generation limit reached.');
    expect(second.retryAfterSeconds).toBeGreaterThan(0);

    // The blocked attempt did not bump the counter past the ceiling.
    expect(kv.store.get(`rl:free:device-f:${WINDOW}`)).toBe('1');
  });

  it('checkAndRecordAttempt shares the counter with checkRateLimit (a recorded attempt is later seen as blocked)', async () => {
    const kv = createFakeKV();

    await checkAndRecordAttempt('device-g', 'free', kv, undefined, NOW);
    // The early enforceRequestAccess check reads the same key and now blocks.
    const check = await checkRateLimit('device-g', 'free', kv, undefined, NOW);
    expect(check.allowed).toBe(false);
  });

  it('pins the ACCEPTED get-then-put race: concurrent records under-count', async () => {
    // Force both records to finish their `get` before either `put`s. This is the
    // best-effort behavior deliberately retained for the KV fallback;
    // the atomic replacement is DeviceGuardDO.
    const barrier = createBarrier(2);
    const kv = createFakeKV({ onGet: () => barrier.wait() });
    const key = `rl:byok:device-d:${WINDOW}`;

    await Promise.all([
      recordUsage('device-d', 'byok', kv, undefined, NOW),
      recordUsage('device-d', 'byok', kv, undefined, NOW),
    ]);

    // Two increments landed but the counter only advanced by one — the lost
    // write is the race. A strongly-consistent primitive would show '2'.
    expect(kv.store.get(key)).toBe('1');
  });
});

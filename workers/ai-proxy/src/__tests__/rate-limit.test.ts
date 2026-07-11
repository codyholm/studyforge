import { describe, it, expect } from 'vitest';
import {
  RATE_LIMITS_PER_HOUR,
  limitForAuthType,
  sourceVerificationLimitForAuthType,
  checkRateLimit,
  recordUsage,
  checkSourceVerificationRateLimit,
  beginRequest,
  completeRequest,
} from '../rate-limit.js';
import { createFakeDeviceGuard } from './fake-device-guard.js';

// A fixed instant so window keys are deterministic across a test.
const NOW = 1_700_000_000_000;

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
 * These drive rate-limit.ts's real wrapper functions with NO DEVICE_GUARD
 * binding — the in-memory fallback — proving the fallback threshold
 * math and window accounting are correct. The atomic DO-path's gate
 * ordering, quota atomicity, and idempotency are exercised in depth by
 * device-guard-do.test.ts (the fallback reuses the SAME core* functions, so
 * this file focuses on the wrapper contract, not re-deriving that coverage).
 */
describe('in-memory fallback accounting (no DEVICE_GUARD binding)', () => {
  it('checkRateLimit allows below the ceiling and blocks at it', async () => {
    const deviceId = `device-${Math.random()}`;

    const first = await checkRateLimit(deviceId, 'free', undefined, undefined, NOW);
    expect(first.allowed).toBe(true);

    await recordUsage(deviceId, 'free', undefined, undefined, NOW);

    const second = await checkRateLimit(deviceId, 'free', undefined, undefined, NOW);
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('Free generation limit reached.');
    expect(second.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('checkSourceVerificationRateLimit records and blocks on its own tier', async () => {
    const deviceId = `device-${Math.random()}`;

    for (let i = 0; i < 10; i += 1) {
      const result = await checkSourceVerificationRateLimit(deviceId, 'free', undefined, undefined, NOW);
      expect(result.allowed).toBe(true);
    }

    const blocked = await checkSourceVerificationRateLimit(deviceId, 'free', undefined, undefined, NOW);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('Source verification limit exceeded.');
  });

  it('beginRequest/completeRequest run the full atomic gate against the fallback storage', async () => {
    const deviceId = `device-${Math.random()}`;

    const first = await beginRequest(
      deviceId,
      { authType: 'byok', adminBypass: false, requestId: 'req-1', bodyHash: 'hash-1', now: NOW },
      undefined,
    );
    expect(first).toEqual({ kind: 'ok' });

    const busy = await beginRequest(
      deviceId,
      { authType: 'byok', adminBypass: false, requestId: 'req-2', bodyHash: 'hash-2', now: NOW },
      undefined,
    );
    expect(busy).toEqual({ kind: 'slot-busy' });

    await completeRequest(deviceId, { adminBypass: false, requestId: 'req-1' }, undefined);

    const afterRelease = await beginRequest(
      deviceId,
      { authType: 'byok', adminBypass: false, requestId: 'req-2', bodyHash: 'hash-2', now: NOW },
      undefined,
    );
    expect(afterRelease).toEqual({ kind: 'ok' });
  });
});

/**
 * These drive the SAME wrapper functions against a fake DEVICE_GUARD
 * namespace, proving the DO-path branch dispatches correctly (idFromName +
 * get + the right RPC method) rather than re-deriving the DO's own gate
 * logic, which device-guard-do.test.ts already covers directly.
 */
describe('DEVICE_GUARD-backed accounting (fake DO namespace)', () => {
  it('checkRateLimit / recordUsage share the same per-device counter through the DO', async () => {
    const guard = createFakeDeviceGuard();
    const deviceId = 'device-do-a';

    const first = await checkRateLimit(deviceId, 'free', guard, undefined, NOW);
    expect(first.allowed).toBe(true);

    await recordUsage(deviceId, 'free', guard, undefined, NOW);

    const second = await checkRateLimit(deviceId, 'free', guard, undefined, NOW);
    expect(second.allowed).toBe(false);
  });

  it('two different devices do not share a counter', async () => {
    const guard = createFakeDeviceGuard();

    await recordUsage('device-do-b1', 'free', guard, undefined, NOW);
    const other = await checkRateLimit('device-do-b2', 'free', guard, undefined, NOW);
    expect(other.allowed).toBe(true);
  });

  it('beginRequest/completeRequest round-trip through the DO stub', async () => {
    const guard = createFakeDeviceGuard();
    const deviceId = 'device-do-c';

    const begun = await beginRequest(
      deviceId,
      { authType: 'byok', adminBypass: false, requestId: 'req-c1', bodyHash: 'hash-c1', now: NOW },
      guard,
    );
    expect(begun).toEqual({ kind: 'ok' });

    const response = { content: 'hi', usage: { inputTokens: 1, outputTokens: 1 } };
    await completeRequest(deviceId, { adminBypass: false, requestId: 'req-c1', response }, guard);

    const replay = await beginRequest(
      deviceId,
      { authType: 'byok', adminBypass: false, requestId: 'req-c1', bodyHash: 'hash-c1', now: NOW },
      guard,
    );
    expect(replay).toEqual({ kind: 'replay-cached', response });
  });
});

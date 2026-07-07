import { describe, it, expect } from 'vitest';
import {
  RATE_LIMITS_PER_HOUR,
  limitForAuthType,
  sourceVerificationLimitForAuthType,
} from '../rate-limit.js';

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

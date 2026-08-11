import { describe, expect, it } from 'vitest';
import {
  ACTIVE_AI_STAGE_POLICY,
  ACTIVE_AI_STAGE_POLICY_REVISION,
  AI_COMPATIBILITY_THRESHOLDS,
  AI_INFRASTRUCTURE_LIMITS,
  AI_STAGE_POLICY_V1,
  AI_STAGE_POLICY_V2,
  resolveAIStagePolicyKey,
  resolveAIStagePolicyRevision,
  resolveBuiltInSyntheticReasoningEffort,
} from '../policy.js';

describe('generation policy', () => {
  it('keeps the revision-one contract resolvable while revision two is active', () => {
    expect(ACTIVE_AI_STAGE_POLICY_REVISION).toBe(2);
    expect(ACTIVE_AI_STAGE_POLICY).toBe(AI_STAGE_POLICY_V2);
    expect(resolveAIStagePolicyRevision(1)).toBe(AI_STAGE_POLICY_V1);
    expect(resolveAIStagePolicyRevision(2)).toBe(AI_STAGE_POLICY_V2);
    expect(resolveAIStagePolicyRevision(3)).toBeNull();
  });

  it('selects the policy role and reasoning effort from structured contract identity', () => {
    const analysis = { kind: 'analysis-plan-draft', version: 2 } as const;
    const flashcards = { kind: 'generation-flashcards-draft', version: 2 } as const;

    expect(resolveAIStagePolicyKey({ stage: 'analysis', contract: analysis })).toBe('analysis');
    expect(resolveAIStagePolicyKey({ stage: 'generation', contract: flashcards })).toBe('flashcards');
    expect(resolveBuiltInSyntheticReasoningEffort({ contract: analysis })).toBe('medium');
    expect(resolveBuiltInSyntheticReasoningEffort({
      contract: { kind: 'analysis-plan-draft', version: 1 },
    })).toBeUndefined();
  });

  it('keeps infrastructure ceilings outside model stage policy', () => {
    expect(AI_INFRASTRUCTURE_LIMITS.requestTimeoutMs).toBe(600_000);
    expect(AI_INFRASTRUCTURE_LIMITS.maxVerificationUrls).toBe(25);
    expect(AI_INFRASTRUCTURE_LIMITS).not.toHaveProperty('generationMaxTokens');
    expect(AI_COMPATIBILITY_THRESHOLDS.legacyLongInputWarningTokenEstimate).toBe(12_000);
  });
});

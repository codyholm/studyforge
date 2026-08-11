import type {
  GenerationOperationContext,
  MilestoneGenerationOperationContext,
  PlanningGenerationOperationContext,
} from './types.js';

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MANIFEST_HASH_PATTERN = /^[a-f0-9]{64}$/;

const PLANNING_REQUIRED_KEYS = [
  'phase',
  'generationId',
  'requestId',
  'planningOrdinal',
  'attempt',
  'maxAttempts',
] as const;

const MILESTONE_REQUIRED_KEYS = [
  'phase',
  'generationId',
  'requestId',
  'manifestHash',
  'milestoneId',
  'milestoneOrdinal',
  'milestoneCount',
  'attempt',
  'maxAttempts',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasStrictKeys(
  value: Record<string, unknown>,
  requiredKeys: readonly string[],
): boolean {
  const allowedKeys = [...requiredKeys, 'courseId'];
  return requiredKeys.every((key) => hasOwn(value, key))
    && Object.keys(value).every((key) => allowedKeys.includes(key));
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string'
    && value.length <= maxLength
    && IDENTIFIER_PATTERN.test(value);
}

function normalizeCourseId(value: Record<string, unknown>): string | undefined | null {
  if (!hasOwn(value, 'courseId')) {
    return undefined;
  }

  return isIdentifier(value.courseId, 128) ? value.courseId : null;
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= minimum
    && value <= maximum;
}

function normalizePlanningOperation(
  value: Record<string, unknown>,
): PlanningGenerationOperationContext | null {
  const courseId = normalizeCourseId(value);
  if (
    !hasStrictKeys(value, PLANNING_REQUIRED_KEYS)
    || !isIdentifier(value.generationId, 64)
    || !isIdentifier(value.requestId, 64)
    || !isIntegerInRange(value.planningOrdinal, 0, 7)
    || !isIntegerInRange(value.maxAttempts, 1, 3)
    || !isIntegerInRange(value.attempt, 0, value.maxAttempts - 1)
    || courseId === null
  ) {
    return null;
  }

  return {
    phase: 'planning',
    generationId: value.generationId,
    requestId: value.requestId,
    planningOrdinal: value.planningOrdinal,
    attempt: value.attempt,
    maxAttempts: value.maxAttempts,
    ...(courseId !== undefined ? { courseId } : {}),
  };
}

function normalizeMilestoneOperation(
  value: Record<string, unknown>,
): MilestoneGenerationOperationContext | null {
  const courseId = normalizeCourseId(value);
  if (
    !hasStrictKeys(value, MILESTONE_REQUIRED_KEYS)
    || !isIdentifier(value.generationId, 64)
    || !isIdentifier(value.requestId, 64)
    || typeof value.manifestHash !== 'string'
    || !MANIFEST_HASH_PATTERN.test(value.manifestHash)
    || !isIdentifier(value.milestoneId, 64)
    || !isIntegerInRange(value.milestoneCount, 3, 34)
    || !isIntegerInRange(value.milestoneOrdinal, 1, value.milestoneCount - 2)
    || !isIntegerInRange(value.maxAttempts, 1, 3)
    || !isIntegerInRange(value.attempt, 0, value.maxAttempts - 1)
    || courseId === null
  ) {
    return null;
  }

  return {
    phase: 'milestone',
    generationId: value.generationId,
    requestId: value.requestId,
    manifestHash: value.manifestHash,
    milestoneId: value.milestoneId,
    milestoneOrdinal: value.milestoneOrdinal,
    milestoneCount: value.milestoneCount,
    attempt: value.attempt,
    maxAttempts: value.maxAttempts,
    ...(courseId !== undefined ? { courseId } : {}),
  };
}

export function normalizeOperationContext(
  value: unknown,
): GenerationOperationContext | undefined | null {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    return null;
  }

  if (value.phase === 'planning') {
    return normalizePlanningOperation(value);
  }

  if (value.phase === 'milestone') {
    return normalizeMilestoneOperation(value);
  }

  return null;
}

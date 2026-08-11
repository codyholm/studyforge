import { describe, expect, it } from 'vitest';
import { normalizeOperationContext } from '../operation-context.js';

const planningOperation: Record<string, unknown> = {
  phase: 'planning',
  generationId: 'generation.1',
  requestId: 'request:planning-1',
  planningOrdinal: 0,
  attempt: 0,
  maxAttempts: 3,
  courseId: 'course_1',
};

const milestoneOperation: Record<string, unknown> = {
  phase: 'milestone',
  generationId: 'generation.1',
  requestId: 'request:milestone-1',
  manifestHash: 'a'.repeat(64),
  milestoneId: 'milestone:study-1',
  milestoneOrdinal: 2,
  milestoneCount: 5,
  attempt: 1,
  maxAttempts: 3,
  courseId: 'course_1',
};

function withField(
  operation: Record<string, unknown>,
  field: string,
  value: unknown,
): Record<string, unknown> {
  return { ...operation, [field]: value };
}

function withoutField(
  operation: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(operation).filter(([key]) => key !== field));
}

describe('normalizeOperationContext', () => {
  it('preserves the legacy path when operation context is omitted', () => {
    expect(normalizeOperationContext(undefined)).toBeUndefined();
  });

  it('normalizes a planning operation at every inclusive upper bound', () => {
    const operation = {
      ...planningOperation,
      generationId: `G${'a'.repeat(63)}`,
      requestId: `R${'b'.repeat(63)}`,
      planningOrdinal: 7,
      attempt: 2,
      maxAttempts: 3,
      courseId: `C${'c'.repeat(127)}`,
    };

    expect(normalizeOperationContext(operation)).toEqual(operation);
  });

  it('normalizes a sealed milestone operation at every inclusive upper bound', () => {
    const operation = {
      ...milestoneOperation,
      generationId: 'G',
      requestId: 'R',
      milestoneId: `M${'m'.repeat(63)}`,
      milestoneOrdinal: 32,
      milestoneCount: 34,
      attempt: 0,
      maxAttempts: 1,
    };

    expect(normalizeOperationContext(operation)).toEqual(operation);
  });

  it('normalizes a sealed milestone operation at its minimum manifest bounds', () => {
    const operation = {
      ...milestoneOperation,
      milestoneId: 'M',
      milestoneOrdinal: 1,
      milestoneCount: 3,
      attempt: 0,
      maxAttempts: 1,
    };

    expect(normalizeOperationContext(operation)).toEqual(operation);
  });

  it('accepts both arms without the optional courseId', () => {
    const planningWithoutCourse = withoutField(planningOperation, 'courseId');
    const milestoneWithoutCourse = withoutField(milestoneOperation, 'courseId');

    expect(normalizeOperationContext(planningWithoutCourse)).toEqual(planningWithoutCourse);
    expect(normalizeOperationContext(milestoneWithoutCourse)).toEqual(milestoneWithoutCourse);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['an unknown phase', { ...planningOperation, phase: 'generation' }],
  ])('rejects %s instead of silently treating it as legacy', (_label, operation) => {
    expect(normalizeOperationContext(operation)).toBeNull();
  });

  it.each([
    ['generationId', ''],
    ['generationId', '_starts-with-punctuation'],
    ['generationId', 'contains/slash'],
    ['generationId', `G${'a'.repeat(64)}`],
    ['requestId', ''],
    ['requestId', '-starts-with-punctuation'],
    ['requestId', 'contains space'],
    ['requestId', `R${'b'.repeat(64)}`],
  ])('rejects planning %s=%j outside the 1-64 character identifier contract', (field, value) => {
    expect(normalizeOperationContext(withField(planningOperation, field, value))).toBeNull();
  });

  it.each([
    ['generationId', ''],
    ['generationId', '.starts-with-punctuation'],
    ['requestId', 'contains/slash'],
    ['milestoneId', ''],
    ['milestoneId', ':starts-with-punctuation'],
    ['milestoneId', 'contains space'],
    ['milestoneId', `M${'m'.repeat(64)}`],
  ])('rejects milestone %s=%j outside the identifier contract', (field, value) => {
    expect(normalizeOperationContext(withField(milestoneOperation, field, value))).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['_starts-with-punctuation', 'invalid first character'],
    ['contains/slash', 'invalid alphabet'],
    [`C${'c'.repeat(128)}`, 'more than 128 characters'],
  ])('rejects a courseId with %s (%s)', (courseId) => {
    expect(normalizeOperationContext(withField(planningOperation, 'courseId', courseId))).toBeNull();
    expect(normalizeOperationContext(withField(milestoneOperation, 'courseId', courseId))).toBeNull();
  });

  it('rejects a non-string courseId', () => {
    expect(normalizeOperationContext(withField(planningOperation, 'courseId', 42))).toBeNull();
    expect(normalizeOperationContext(withField(milestoneOperation, 'courseId', 42))).toBeNull();
  });

  it.each([
    ['63 lowercase hexadecimal characters', 'a'.repeat(63)],
    ['65 lowercase hexadecimal characters', 'a'.repeat(65)],
    ['uppercase hexadecimal characters', 'A'.repeat(64)],
    ['non-hexadecimal characters', 'g'.repeat(64)],
  ])('rejects a manifest hash containing %s', (_label, manifestHash) => {
    expect(normalizeOperationContext(
      withField(milestoneOperation, 'manifestHash', manifestHash),
    )).toBeNull();
  });

  it.each([
    ['planningOrdinal', -1],
    ['planningOrdinal', 8],
    ['planningOrdinal', 0.5],
    ['maxAttempts', 0],
    ['maxAttempts', 4],
    ['maxAttempts', 1.5],
    ['attempt', -1],
    ['attempt', 0.5],
    ['attempt', '0'],
  ])('rejects planning %s=%s outside its integer bounds', (field, value) => {
    expect(normalizeOperationContext(withField(planningOperation, field, value))).toBeNull();
  });

  it('rejects a planning attempt that is not less than maxAttempts', () => {
    expect(normalizeOperationContext({
      ...planningOperation,
      attempt: 2,
      maxAttempts: 2,
    })).toBeNull();
  });

  it.each([
    ['milestoneCount', 2],
    ['milestoneCount', 35],
    ['milestoneCount', 3.5],
    ['milestoneOrdinal', 0],
    ['milestoneOrdinal', 1.5],
    ['maxAttempts', 0],
    ['maxAttempts', 4],
    ['attempt', -1],
    ['milestoneOrdinal', '2'],
  ])('rejects milestone %s=%s outside its integer bounds', (field, value) => {
    expect(normalizeOperationContext(withField(milestoneOperation, field, value))).toBeNull();
  });

  it('rejects local outline and finalize marker ordinals', () => {
    expect(normalizeOperationContext({
      ...milestoneOperation,
      milestoneOrdinal: 0,
      milestoneCount: 5,
    })).toBeNull();
    expect(normalizeOperationContext({
      ...milestoneOperation,
      milestoneOrdinal: 4,
      milestoneCount: 5,
    })).toBeNull();
  });

  it('rejects a milestone attempt that is not less than maxAttempts', () => {
    expect(normalizeOperationContext({
      ...milestoneOperation,
      attempt: 1,
      maxAttempts: 1,
    })).toBeNull();
  });

  it.each([
    'phase',
    'generationId',
    'requestId',
    'planningOrdinal',
    'attempt',
    'maxAttempts',
  ])('rejects a planning operation missing required field %s', (field) => {
    expect(normalizeOperationContext(withoutField(planningOperation, field))).toBeNull();
  });

  it.each([
    'phase',
    'generationId',
    'requestId',
    'manifestHash',
    'milestoneId',
    'milestoneOrdinal',
    'milestoneCount',
    'attempt',
    'maxAttempts',
  ])('rejects a milestone operation missing required field %s', (field) => {
    expect(normalizeOperationContext(withoutField(milestoneOperation, field))).toBeNull();
  });

  it('rejects unknown and contradictory planning fields', () => {
    expect(normalizeOperationContext({ ...planningOperation, unexpected: true })).toBeNull();
    expect(normalizeOperationContext({
      ...planningOperation,
      manifestHash: 'a'.repeat(64),
    })).toBeNull();
  });

  it('rejects unknown and contradictory milestone fields', () => {
    expect(normalizeOperationContext({ ...milestoneOperation, unexpected: true })).toBeNull();
    expect(normalizeOperationContext({ ...milestoneOperation, planningOrdinal: 0 })).toBeNull();
  });
});

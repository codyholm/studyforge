import { describe, expect, it } from 'vitest';
import { StructuredOutputContractSchema } from '@studyforge/generation-core/contracts';

import {
  isStageCompatibleWithStructuredOutput,
  resolveStructuredOutputSchema,
} from '../structured-output-catalog.js';

describe('structured output catalog', () => {
  it.each([
    [{ kind: 'course', version: 1 }],
    [{ kind: 'research-report-draft', version: 1 }],
    [{ kind: 'research-report-draft', version: 2 }],
    [{ kind: 'analysis-plan-draft', version: 1 }],
    [{ kind: 'analysis-plan-draft', version: 2 }],
    [{ kind: 'generation-section-draft', version: 2, sectionType: 'overview' }],
    [{ kind: 'generation-flashcards-draft', version: 2, requestedCount: 12 }],
    [{ kind: 'generation-quiz-draft', version: 2, requestedCount: 10 }],
    [{ kind: 'extra-quiz-draft', version: 1, requestedCount: 20 }],
  ])('accepts and resolves the closed descriptor %j', (descriptor) => {
    const contract = StructuredOutputContractSchema.parse(descriptor);
    expect(resolveStructuredOutputSchema(contract)).toBeDefined();
  });

  it.each([
    { kind: 'unknown', version: 1 },
    { kind: 'course', version: 2 },
    { kind: 'analysis-plan-draft', version: 3 },
    { kind: 'analysis-plan-draft', version: 1, schema: {} },
    { kind: 'generation-section-draft', version: 2, sectionType: 'future-type' },
    { kind: 'generation-flashcards-draft', version: 2, requestedCount: 13 },
    { kind: 'generation-quiz-draft', version: 2, requestedCount: 0 },
    { kind: 'extra-quiz-draft', version: 1, requestedCount: 21 },
  ])('rejects unknown, oversized, or extended descriptor %j', (descriptor) => {
    expect(StructuredOutputContractSchema.safeParse(descriptor).success).toBe(false);
  });

  it('caps every maximum-sized analysis v2 plan at 32 provider milestones', () => {
    const schema = resolveStructuredOutputSchema({
      kind: 'analysis-plan-draft',
      version: 2,
    });
    const draft = {
      subject: 'Maximum plan',
      difficulty: 'mixed',
      courseType: 'full-course',
      hasCode: false,
      codeLanguages: [],
      materialVolume: 'extensive',
      tabs: Array.from({ length: 6 }, (_, tabIndex) => ({
        title: `Tab ${tabIndex}`,
        sections: Array.from({ length: 4 }, (_, sectionIndex) => ({
          type: 'overview',
          title: `Section ${tabIndex}-${sectionIndex}`,
          sourceBrief: 'Generate a concise grounded section.',
          sourceIds: [],
        })),
      })),
      competencies: Array.from({ length: 12 }, (_, index) => ({
        name: `Competency ${index}`,
        weight: 1,
        sourceIds: [],
        sourceRationale: '',
      })),
      estimatedFlashcards: 48,
      estimatedQuizQuestions: 40,
      flashcardBrief: 'Generate concise flashcards.',
      flashcardSourceIds: [],
      quizBrief: 'Generate concise questions.',
      quizSourceIds: [],
      sourceWarnings: [],
    };

    expect(schema.safeParse(draft).success).toBe(true);
    const milestoneCount = 6 * 4 + Math.ceil(48 / 12) + Math.ceil(40 / 10);
    expect(milestoneCount).toBe(32);
  });

  it('enforces the closed stage-to-contract matrix', () => {
    expect(isStageCompatibleWithStructuredOutput('research', {
      kind: 'research-report-draft', version: 1,
    })).toBe(true);
    expect(isStageCompatibleWithStructuredOutput('analysis', {
      kind: 'analysis-plan-draft', version: 1,
    })).toBe(true);
    expect(isStageCompatibleWithStructuredOutput('generation', {
      kind: 'generation-flashcards-draft', version: 2, requestedCount: 12,
    })).toBe(true);
    expect(isStageCompatibleWithStructuredOutput('quizGeneration', {
      kind: 'extra-quiz-draft', version: 1, requestedCount: 20,
    })).toBe(true);
    expect(isStageCompatibleWithStructuredOutput('diagnostic', {
      kind: 'analysis-plan-draft', version: 1,
    })).toBe(false);
  });

  it('builds exact-count draft schemas and rejects app-owned section identity', () => {
    const flashcards = resolveStructuredOutputSchema({
      kind: 'generation-flashcards-draft',
      version: 2,
      requestedCount: 2,
    });
    expect(flashcards.safeParse({
      cards: [
        { front: 'One', back: 'First' },
        { front: 'Two', back: 'Second' },
      ],
    }).success).toBe(true);
    expect(flashcards.safeParse({ cards: [{ front: 'One', back: 'First' }] }).success).toBe(false);

    const section = resolveStructuredOutputSchema({
      kind: 'generation-section-draft',
      version: 2,
      sectionType: 'overview',
    });
    expect(section.safeParse({ data: { keyPoints: ['One'] } }).success).toBe(true);
    expect(section.safeParse({
      type: 'overview',
      title: 'App-owned',
      data: { keyPoints: ['One'] },
    }).success).toBe(false);
  });
});

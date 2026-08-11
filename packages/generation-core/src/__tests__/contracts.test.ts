import { describe, expect, it } from 'vitest';
import {
  StructuredOutputContractSchema,
  getExtraQuizDraftSchema,
  getGenerationFlashcardsDraftSchema,
  getGenerationQuizDraftSchema,
  getGenerationSectionDraftSchema,
} from '../contracts.js';

describe('structured generation contracts', () => {
  it.each([
    { kind: 'course', version: 1 },
    { kind: 'research-report-draft', version: 2 },
    { kind: 'analysis-plan-draft', version: 2 },
    { kind: 'generation-section-draft', version: 2, sectionType: 'overview' },
    { kind: 'generation-flashcards-draft', version: 2, requestedCount: 12 },
    { kind: 'generation-quiz-draft', version: 2, requestedCount: 10 },
    { kind: 'extra-quiz-draft', version: 1, requestedCount: 8 },
  ])('accepts the supported $kind discriminator', (contract) => {
    expect(StructuredOutputContractSchema.safeParse(contract).success).toBe(true);
  });

  it('rejects an unsupported discriminator revision and invalid request count', () => {
    expect(StructuredOutputContractSchema.safeParse({
      kind: 'research-report-draft',
      version: 3,
    }).success).toBe(false);
    expect(StructuredOutputContractSchema.safeParse({
      kind: 'generation-quiz-draft',
      version: 2,
      requestedCount: 0,
    }).success).toBe(false);
  });

  it('keeps each bounded generation draft schema available for live milestones', () => {
    expect(getGenerationSectionDraftSchema({
      kind: 'generation-section-draft',
      version: 2,
      sectionType: 'overview',
    })).toBeDefined();
    expect(getGenerationFlashcardsDraftSchema(12)).toBeDefined();
    expect(getGenerationQuizDraftSchema(10)).toBeDefined();
    expect(getExtraQuizDraftSchema(8)).toBeDefined();
  });
});

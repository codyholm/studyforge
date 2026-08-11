import { z } from 'zod';
import {
  AnalysisPlanDraftV1Schema,
  AnalysisPlanDraftV2Schema,
  GenerationCourseSchemaSchema,
  getExtraQuizDraftSchema,
  getGenerationFlashcardsDraftSchema,
  getGenerationQuizDraftSchema,
  getGenerationSectionDraftSchema,
  ResearchReportDraftSchema,
  StructuredOutputContractSchema,
} from '@studyforge/generation-core/contracts';
import type { KnownStage } from './types.js';

export type StructuredOutputContract = z.infer<typeof StructuredOutputContractSchema>;

export function isStageCompatibleWithStructuredOutput(
  stage: KnownStage | undefined,
  contract: StructuredOutputContract,
): boolean {
  switch (contract.kind) {
    case 'research-report-draft':
      return stage === 'research';
    case 'analysis-plan-draft':
      return stage === 'analysis';
    case 'course':
    case 'generation-section-draft':
    case 'generation-flashcards-draft':
    case 'generation-quiz-draft':
      return stage === 'generation';
    case 'extra-quiz-draft':
      return stage === 'quizGeneration';
  }
}

export function resolveStructuredOutputSchema(
  contract: StructuredOutputContract,
): z.ZodType {
  switch (contract.kind) {
    case 'course':
      return GenerationCourseSchemaSchema;
    case 'research-report-draft':
      return ResearchReportDraftSchema;
    case 'analysis-plan-draft':
      return contract.version === 2
        ? AnalysisPlanDraftV2Schema
        : AnalysisPlanDraftV1Schema;
    case 'generation-section-draft':
      return getGenerationSectionDraftSchema(contract);
    case 'generation-flashcards-draft':
      return getGenerationFlashcardsDraftSchema(contract.requestedCount);
    case 'generation-quiz-draft':
      return getGenerationQuizDraftSchema(contract.requestedCount);
    case 'extra-quiz-draft':
      return getExtraQuizDraftSchema(contract.requestedCount);
  }
}

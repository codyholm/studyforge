import { z } from 'zod';
import * as sharedAnalysisExports from '../../../data/schema/analysis-plan-draft.schema.js';
import * as sharedExtraQuizExports from '../../../data/schema/extra-quiz-draft.schema.js';
import * as sharedGenerationExports from '../../../data/schema/generation-draft.schema.js';
import * as sharedResearchExports from '../../../data/schema/research-report-draft.schema.js';
import * as sharedContractExports from '../../../data/schema/structured-output-contract.js';

import { GenerationCourseSchemaSchema } from './course-schema.js';
import type { KnownStage } from './types.js';

type ContractModule = typeof import('../../../data/schema/structured-output-contract.js');
type AnalysisModule = typeof import('../../../data/schema/analysis-plan-draft.schema.js');
type ResearchModule = typeof import('../../../data/schema/research-report-draft.schema.js');
type GenerationModule = typeof import('../../../data/schema/generation-draft.schema.js');
type ExtraQuizModule = typeof import('../../../data/schema/extra-quiz-draft.schema.js');

function resolveSharedModule<T extends object>(module: T | { default?: T }): T {
  return 'default' in module && module.default ? module.default : module as T;
}

const contractModule = resolveSharedModule(sharedContractExports as ContractModule & { default?: ContractModule });
const analysisModule = resolveSharedModule(sharedAnalysisExports as AnalysisModule & { default?: AnalysisModule });
const researchModule = resolveSharedModule(sharedResearchExports as ResearchModule & { default?: ResearchModule });
const generationModule = resolveSharedModule(sharedGenerationExports as GenerationModule & { default?: GenerationModule });
const extraQuizModule = resolveSharedModule(sharedExtraQuizExports as ExtraQuizModule & { default?: ExtraQuizModule });

export const StructuredOutputContractSchema = contractModule.StructuredOutputContractSchema;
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
      return researchModule.ResearchReportDraftSchema;
    case 'analysis-plan-draft':
      return contract.version === 2
        ? analysisModule.AnalysisPlanDraftV2Schema
        : analysisModule.AnalysisPlanDraftV1Schema;
    case 'generation-section-draft':
      return generationModule.getGenerationSectionDraftSchema(contract);
    case 'generation-flashcards-draft':
      return generationModule.getGenerationFlashcardsDraftSchema(contract.requestedCount);
    case 'generation-quiz-draft':
      return generationModule.getGenerationQuizDraftSchema(contract.requestedCount);
    case 'extra-quiz-draft':
      return extraQuizModule.getExtraQuizDraftSchema(contract.requestedCount);
  }
}

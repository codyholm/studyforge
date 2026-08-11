import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);
const uniqueSourceIds = z.array(nonEmpty.max(128)).max(8).refine(
  (values) => new Set(values).size === values.length,
  'Source IDs must be unique.',
);

function createAnalysisPlanDraftSchema(limits: {
  maxTabs: number;
  maxSectionsPerTab: number;
  maxCompetencies: number;
  maxFlashcards: number;
  maxQuizQuestions: number;
  maxSourceBrief: number;
  maxRationale: number;
  maxAssetBrief: number;
  maxWarnings: number;
  maxWarningLength: number;
}) {
  return z.object({
    subject: nonEmpty.max(200),
    difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'mixed']),
    courseType: z.enum(['full-course', 'assessment', 'certification', 'quick-reference', 'custom']),
    hasCode: z.boolean(),
    codeLanguages: z.array(nonEmpty.max(64)).max(8),
    materialVolume: z.enum(['minimal', 'moderate', 'extensive']),
    tabs: z.array(z.object({
      title: nonEmpty.max(200),
      sections: z.array(z.object({
        type: z.enum([
          'overview',
          'reference-cards',
          'reference-table',
          'glossary',
          'code-lab',
          'deep-dive',
          'checklist',
          'comparison',
        ]),
        title: nonEmpty.max(200),
        sourceBrief: nonEmpty.max(limits.maxSourceBrief),
        sourceIds: uniqueSourceIds,
      }).strict()).min(1).max(limits.maxSectionsPerTab),
    }).strict()).min(1).max(limits.maxTabs),
    competencies: z.array(z.object({
      name: nonEmpty.max(200),
      weight: z.number().min(0).max(100),
      sourceIds: uniqueSourceIds,
      sourceRationale: z.string().max(limits.maxRationale),
    }).strict()).min(1).max(limits.maxCompetencies),
    estimatedFlashcards: z.number().int().min(0).max(limits.maxFlashcards),
    estimatedQuizQuestions: z.union([
      z.literal(0),
      z.number().int().min(10).max(limits.maxQuizQuestions),
    ]),
    flashcardBrief: z.string().max(limits.maxAssetBrief),
    flashcardSourceIds: uniqueSourceIds,
    quizBrief: z.string().max(limits.maxAssetBrief),
    quizSourceIds: uniqueSourceIds,
    sourceWarnings: z.array(nonEmpty.max(limits.maxWarningLength)).max(limits.maxWarnings),
  }).strict().superRefine((draft, context) => {
    const requireBriefPair = (
      count: number,
      brief: string,
      sourceIds: string[],
      briefKey: 'flashcardBrief' | 'quizBrief',
      sourceIdsKey: 'flashcardSourceIds' | 'quizSourceIds',
    ) => {
      if (count > 0 && !brief.trim()) {
        context.addIssue({
          code: 'custom',
          message: 'A positive count requires a brief.',
          path: [briefKey],
        });
      }
      if (count === 0 && brief !== '') {
        context.addIssue({
          code: 'custom',
          message: 'A zero count requires an empty brief.',
          path: [briefKey],
        });
      }
      if (count === 0 && sourceIds.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'A zero count requires empty source IDs.',
          path: [sourceIdsKey],
        });
      }
    };

    requireBriefPair(
      draft.estimatedFlashcards,
      draft.flashcardBrief,
      draft.flashcardSourceIds,
      'flashcardBrief',
      'flashcardSourceIds',
    );
    requireBriefPair(
      draft.estimatedQuizQuestions,
      draft.quizBrief,
      draft.quizSourceIds,
      'quizBrief',
      'quizSourceIds',
    );
    draft.competencies.forEach((competency, index) => {
      const hasSources = competency.sourceIds.length > 0;
      const hasRationale = competency.sourceRationale.trim().length > 0;
      if (hasSources !== hasRationale) {
        context.addIssue({
          code: 'custom',
          message: 'Source rationale must be nonempty exactly when source IDs are present.',
          path: ['competencies', index, 'sourceRationale'],
        });
      }
    });
  });
}

export const AnalysisPlanDraftV1Schema = createAnalysisPlanDraftSchema({
  maxTabs: 12,
  maxSectionsPerTab: 12,
  maxCompetencies: 32,
  maxFlashcards: 240,
  maxQuizQuestions: 200,
  maxSourceBrief: 2_000,
  maxRationale: 500,
  maxAssetBrief: 2_000,
  maxWarnings: 20,
  maxWarningLength: 500,
});

export const AnalysisPlanDraftV2Schema = createAnalysisPlanDraftSchema({
  maxTabs: 6,
  maxSectionsPerTab: 4,
  maxCompetencies: 12,
  maxFlashcards: 48,
  maxQuizQuestions: 40,
  maxSourceBrief: 600,
  maxRationale: 240,
  maxAssetBrief: 800,
  maxWarnings: 8,
  maxWarningLength: 300,
});

export const AnalysisPlanDraftSchema = AnalysisPlanDraftV1Schema;

export type AnalysisPlanDraft = z.infer<typeof AnalysisPlanDraftSchema>;

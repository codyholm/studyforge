import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);
const uniqueSourceIds = z.array(nonEmpty.max(128)).max(8).refine(
  (values) => new Set(values).size === values.length,
  'Source IDs must be unique.',
);

export const AnalysisPlanDraftSchema = z.object({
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
      sourceBrief: nonEmpty.max(2_000),
      sourceIds: uniqueSourceIds,
    }).strict()).min(1).max(12),
  }).strict()).min(1).max(12),
  competencies: z.array(z.object({
    name: nonEmpty.max(200),
    weight: z.number().min(0).max(100),
    sourceIds: uniqueSourceIds,
    sourceRationale: z.string().max(500),
  }).strict()).min(1).max(32),
  estimatedFlashcards: z.number().int().min(0).max(240),
  estimatedQuizQuestions: z.union([
    z.literal(0),
    z.number().int().min(10).max(200),
  ]),
  flashcardBrief: z.string().max(2_000),
  flashcardSourceIds: uniqueSourceIds,
  quizBrief: z.string().max(2_000),
  quizSourceIds: uniqueSourceIds,
  sourceWarnings: z.array(nonEmpty.max(500)).max(20),
}).strict().superRefine((draft, context) => {
  const requireBriefPair = (
    count: number,
    brief: string,
    sourceIds: string[],
    briefKey: 'flashcardBrief' | 'quizBrief',
    sourceIdsKey: 'flashcardSourceIds' | 'quizSourceIds',
  ) => {
    if (count > 0 && !brief.trim()) {
      context.addIssue({ code: 'custom', message: 'A positive count requires a brief.', path: [briefKey] });
    }
    if (count === 0 && brief !== '') {
      context.addIssue({ code: 'custom', message: 'A zero count requires an empty brief.', path: [briefKey] });
    }
    if (count === 0 && sourceIds.length > 0) {
      context.addIssue({ code: 'custom', message: 'A zero count requires empty source IDs.', path: [sourceIdsKey] });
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

export type AnalysisPlanDraft = z.infer<typeof AnalysisPlanDraftSchema>;

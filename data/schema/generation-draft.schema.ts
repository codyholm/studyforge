import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);
const FlashcardConfigSchema = z.object({
  frontField: nonEmpty,
  backFields: z.array(nonEmpty).min(1),
  labelPrefix: nonEmpty,
}).strict();

const dataSchemas = {
  overview: z.object({
    keyPoints: z.array(nonEmpty),
    competencyBreakdown: z.array(z.object({
      competencyId: nonEmpty,
      description: nonEmpty,
    }).strict()).optional(),
    gotchas: z.array(z.object({ label: nonEmpty, detail: nonEmpty }).strict()).optional(),
  }).strict(),
  'reference-cards': z.object({
    cards: z.array(z.object({
      title: nonEmpty,
      subtitle: nonEmpty.optional(),
      color: nonEmpty.optional(),
      tags: z.array(nonEmpty).optional(),
      fields: z.array(z.object({ label: nonEmpty, value: nonEmpty }).strict()),
    }).strict()),
  }).strict(),
  'reference-table': z.object({
    columns: z.array(z.object({
      key: nonEmpty,
      label: nonEmpty,
      width: z.enum(['narrow', 'medium', 'wide']).optional(),
    }).strict()),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
    sortable: z.boolean().optional(),
    filterable: z.boolean().optional(),
    categoryField: nonEmpty.optional(),
  }).strict(),
  glossary: z.object({
    terms: z.array(z.object({
      term: nonEmpty,
      definition: nonEmpty,
      category: nonEmpty.optional(),
      related: z.array(nonEmpty).optional(),
    }).strict()),
  }).strict(),
  'code-lab': z.object({
    language: nonEmpty,
    labs: z.array(z.object({
      title: nonEmpty,
      scenario: nonEmpty,
      sampleIO: nonEmpty.optional(),
      keyCode: nonEmpty,
      gotchas: z.array(nonEmpty),
      hints: z.array(nonEmpty).optional(),
      fullSolution: nonEmpty,
      competency: nonEmpty.optional(),
    }).strict()),
  }).strict(),
  'deep-dive': z.object({
    items: z.array(z.object({
      title: nonEmpty,
      type: nonEmpty.optional(),
      skill: nonEmpty.optional(),
      summary: nonEmpty,
      correctAnswer: nonEmpty.optional(),
      responses: z.array(z.object({
        label: nonEmpty,
        verdict: z.enum(['correct', 'partially-correct', 'incorrect', 'best', 'acceptable', 'buggy']),
        explanation: nonEmpty,
        code: nonEmpty.optional(),
        issues: z.array(nonEmpty).optional(),
        lesson: nonEmpty.optional(),
      }).strict()),
    }).strict()),
  }).strict(),
  checklist: z.object({
    ordered: z.boolean(),
    items: z.array(z.object({
      text: nonEmpty,
      detail: nonEmpty.optional(),
      checked: z.boolean().optional(),
    }).strict()),
  }).strict(),
  comparison: z.object({
    subjects: z.array(nonEmpty).min(2),
    criteria: z.array(z.object({
      criterion: nonEmpty,
      values: z.array(nonEmpty),
      winner: z.number().int().nonnegative().optional(),
    }).strict()),
  }).strict(),
} as const;

export type GenerationSectionDraftType = keyof typeof dataSchemas;

export function getGenerationSectionDraftSchema(contract: {
  sectionType: GenerationSectionDraftType;
}) {
  return z.object({
    description: nonEmpty.optional(),
    data: dataSchemas[contract.sectionType],
    flashcardConfig: FlashcardConfigSchema.optional(),
  }).strict();
}

const SemanticFlashcardDraftSchema = z.object({
  front: nonEmpty,
  back: nonEmpty,
  sourceSectionTitle: nonEmpty.optional(),
}).strict();

const SemanticQuizQuestionDraftSchema = z.object({
  question: nonEmpty,
  options: z.array(nonEmpty).length(4),
  correctIndex: z.number().int().min(0).max(3),
  competency: nonEmpty,
  explanation: nonEmpty,
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
}).strict();

export function getGenerationFlashcardsDraftSchema(requestedCount: number) {
  return z.object({ cards: z.array(SemanticFlashcardDraftSchema).length(requestedCount) }).strict();
}

export function getGenerationQuizDraftSchema(requestedCount: number) {
  return z.object({ questions: z.array(SemanticQuizQuestionDraftSchema).length(requestedCount) }).strict();
}

export type GenerationSectionDraft = z.infer<ReturnType<typeof getGenerationSectionDraftSchema>>;
export type GenerationFlashcardsDraft = z.infer<ReturnType<typeof getGenerationFlashcardsDraftSchema>>;
export type GenerationQuizDraft = z.infer<ReturnType<typeof getGenerationQuizDraftSchema>>;

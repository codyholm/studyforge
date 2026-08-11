import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);

export const SemanticQuizQuestionDraftSchema = z.object({
  question: nonEmpty,
  options: z.array(nonEmpty).length(4),
  correctIndex: z.number().int().min(0).max(3),
  competency: nonEmpty,
  explanation: nonEmpty,
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
}).strict();

export function getExtraQuizDraftSchema(requestedCount: number) {
  return z.object({
    questions: z.array(SemanticQuizQuestionDraftSchema).length(requestedCount),
  }).strict();
}

export type SemanticQuizQuestionDraft = z.infer<typeof SemanticQuizQuestionDraftSchema>;

import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);

export const ResearchReportDraftSchema = z.object({
  overview: z.string().max(4_000),
  themes: z.array(z.object({
    title: nonEmpty.max(160),
    summary: nonEmpty.max(1_200),
  }).strict()).max(12),
  candidates: z.array(z.object({
    candidateId: nonEmpty.max(64),
    summary: nonEmpty.max(1_200),
    usefulFor: z.array(nonEmpty.max(240)).min(1).max(8),
    relevance: nonEmpty.max(600),
    sourceType: z.enum([
      'documentation',
      'article',
      'reference',
      'tutorial',
      'paper',
      'other',
    ]),
    relatedUserSourceId: nonEmpty.max(128).optional(),
    relationReason: nonEmpty.max(500).optional(),
  }).strict()).max(8),
}).strict().superRefine((draft, context) => {
  const seen = new Set<string>();
  draft.candidates.forEach((candidate, index) => {
    if (seen.has(candidate.candidateId)) {
      context.addIssue({
        code: 'custom',
        message: 'Candidate IDs must be unique.',
        path: ['candidates', index, 'candidateId'],
      });
    }
    seen.add(candidate.candidateId);
  });
});

export type ResearchReportDraft = z.infer<typeof ResearchReportDraftSchema>;

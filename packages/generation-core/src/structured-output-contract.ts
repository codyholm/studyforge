import { z } from 'zod';

const KnownSectionTypeSchema = z.enum([
  'overview',
  'reference-cards',
  'reference-table',
  'glossary',
  'code-lab',
  'deep-dive',
  'checklist',
  'comparison',
]);

export const StructuredOutputContractSchema = z.union([
  z.object({ kind: z.literal('course'), version: z.literal(1) }).strict(),
  z.object({ kind: z.literal('research-report-draft'), version: z.literal(1) }).strict(),
  z.object({ kind: z.literal('research-report-draft'), version: z.literal(2) }).strict(),
  z.object({ kind: z.literal('analysis-plan-draft'), version: z.literal(1) }).strict(),
  z.object({ kind: z.literal('analysis-plan-draft'), version: z.literal(2) }).strict(),
  z.object({
    kind: z.literal('generation-section-draft'),
    version: z.literal(2),
    sectionType: KnownSectionTypeSchema,
  }).strict(),
  z.object({
    kind: z.literal('generation-flashcards-draft'),
    version: z.literal(2),
    requestedCount: z.number().int().min(1).max(12),
  }).strict(),
  z.object({
    kind: z.literal('generation-quiz-draft'),
    version: z.literal(2),
    requestedCount: z.number().int().min(1).max(10),
  }).strict(),
  z.object({
    kind: z.literal('extra-quiz-draft'),
    version: z.literal(1),
    requestedCount: z.number().int().min(1).max(20),
  }).strict(),
]);

export type StructuredOutputContract = z.infer<typeof StructuredOutputContractSchema>;
export type GenerationSectionDraftContract = Extract<
  StructuredOutputContract,
  { kind: 'generation-section-draft' }
>;

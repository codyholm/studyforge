import { z } from 'zod';

import {
  FlashcardConfigSchema,
  KNOWN_SECTION_TYPES,
  KnownSectionSchema,
} from './course.schema.js';
import { SemanticQuizQuestionDraftSchema } from './extra-quiz-draft.schema.js';
import type { GenerationSectionDraftContract } from './structured-output-contract.js';

type KnownSectionType = (typeof KNOWN_SECTION_TYPES)[number];
type LooseObjectSchema = z.ZodObject<z.ZodRawShape>;

function sectionSchemaFor(sectionType: KnownSectionType): LooseObjectSchema {
  const schema = KnownSectionSchema.options.find(
    (candidate) => candidate.shape.type.value === sectionType,
  );
  if (!schema) {
    throw new Error(`Unknown section type: ${sectionType}`);
  }
  return schema as LooseObjectSchema;
}

function draftDataSchema(sectionType: KnownSectionType): z.ZodType {
  const sectionSchema = sectionSchemaFor(sectionType);
  const dataSchema = sectionSchema.shape.data as LooseObjectSchema;
  if (sectionType === 'code-lab') {
    const labsSchema = dataSchema.shape.labs as z.ZodArray<LooseObjectSchema>;
    return dataSchema.extend({
      labs: z.array(labsSchema.element.omit({ id: true }).strict()),
    }).strict();
  }
  if (sectionType === 'deep-dive') {
    const itemsSchema = dataSchema.shape.items as z.ZodArray<LooseObjectSchema>;
    return dataSchema.extend({
      items: z.array(itemsSchema.element.omit({ id: true }).strict()),
    }).strict();
  }
  return dataSchema.strict();
}

export function getGenerationSectionDraftSchema(
  contract: GenerationSectionDraftContract,
) {
  return z.object({
    description: z.string().trim().min(1).optional(),
    data: draftDataSchema(contract.sectionType),
    flashcardConfig: FlashcardConfigSchema.strict().optional(),
  }).strict();
}

const SemanticFlashcardDraftSchema = z.object({
  front: z.string().trim().min(1),
  back: z.string().trim().min(1),
  sourceSectionTitle: z.string().trim().min(1).optional(),
}).strict();

export function getGenerationFlashcardsDraftSchema(requestedCount: number) {
  return z.object({
    cards: z.array(SemanticFlashcardDraftSchema).length(requestedCount),
  }).strict();
}

export function getGenerationQuizDraftSchema(requestedCount: number) {
  return z.object({
    questions: z.array(SemanticQuizQuestionDraftSchema).length(requestedCount),
  }).strict();
}

export type GenerationSectionDraft = z.infer<
  ReturnType<typeof getGenerationSectionDraftSchema>
>;
export type GenerationFlashcardsDraft = z.infer<
  ReturnType<typeof getGenerationFlashcardsDraftSchema>
>;
export type GenerationQuizDraft = z.infer<
  ReturnType<typeof getGenerationQuizDraftSchema>
>;

import { z } from 'zod';

export const COURSE_TYPE_VALUES = [
  'full-course',
  'assessment',
  'certification',
  'quick-reference',
  'custom',
] as const;
export const DIFFICULTY_VALUES = ['beginner', 'intermediate', 'advanced', 'mixed'] as const;

const nonEmptyString = z.string().trim().min(1);

const CourseMetaSchema = z.object({
  id: nonEmptyString,
  title: nonEmptyString,
  subtitle: nonEmptyString.optional(),
  description: nonEmptyString,
  icon: nonEmptyString,
  courseType: z.enum(COURSE_TYPE_VALUES),
  difficulty: z.enum(DIFFICULTY_VALUES),
  tags: z.array(nonEmptyString),
  estimatedHours: z.number().positive().optional(),
  updatedAt: nonEmptyString.optional(),
  sourceDescription: nonEmptyString.optional(),
  generatedBy: nonEmptyString.optional(),
  createdAt: nonEmptyString,
  hidden: z.boolean().optional(),
});

const CompetencySchema = z.object({
  id: nonEmptyString,
  name: nonEmptyString,
  weight: z.number().nonnegative().optional(),
  color: nonEmptyString,
  topics: nonEmptyString.optional(),
});

export const FlashcardConfigSchema = z.object({
  frontField: nonEmptyString,
  backFields: z.array(nonEmptyString).min(1),
  labelPrefix: nonEmptyString,
});

const OverviewSectionSchema = z.object({
  type: z.literal('overview'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    keyPoints: z.array(nonEmptyString),
    competencyBreakdown: z.array(z.object({
      competencyId: nonEmptyString,
      description: nonEmptyString,
    })).optional(),
    gotchas: z.array(z.object({
      label: nonEmptyString,
      detail: nonEmptyString,
    })).optional(),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const ReferenceCardsSectionSchema = z.object({
  type: z.literal('reference-cards'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    cards: z.array(z.object({
      title: nonEmptyString,
      subtitle: nonEmptyString.optional(),
      color: nonEmptyString.optional(),
      tags: z.array(nonEmptyString).optional(),
      fields: z.array(z.object({
        label: nonEmptyString,
        value: nonEmptyString,
      })),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const ReferenceTableSectionSchema = z.object({
  type: z.literal('reference-table'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    columns: z.array(z.object({
      key: nonEmptyString,
      label: nonEmptyString,
      width: z.enum(['narrow', 'medium', 'wide']).optional(),
    })),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
    sortable: z.boolean().optional(),
    filterable: z.boolean().optional(),
    categoryField: nonEmptyString.optional(),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const GlossarySectionSchema = z.object({
  type: z.literal('glossary'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    terms: z.array(z.object({
      term: nonEmptyString,
      definition: nonEmptyString,
      category: nonEmptyString.optional(),
      related: z.array(nonEmptyString).optional(),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const CodeLabSectionSchema = z.object({
  type: z.literal('code-lab'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    language: nonEmptyString,
    labs: z.array(z.object({
      id: nonEmptyString,
      title: nonEmptyString,
      scenario: nonEmptyString,
      sampleIO: nonEmptyString.optional(),
      keyCode: nonEmptyString,
      gotchas: z.array(nonEmptyString),
      hints: z.array(nonEmptyString).optional(),
      fullSolution: nonEmptyString,
      competency: nonEmptyString.optional(),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const DeepDiveSectionSchema = z.object({
  type: z.literal('deep-dive'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    items: z.array(z.object({
      id: nonEmptyString,
      title: nonEmptyString,
      type: nonEmptyString.optional(),
      skill: nonEmptyString.optional(),
      summary: nonEmptyString,
      correctAnswer: nonEmptyString.optional(),
      responses: z.array(z.object({
        label: nonEmptyString,
        verdict: z.enum(['correct', 'partially-correct', 'incorrect', 'best', 'acceptable', 'buggy']),
        explanation: nonEmptyString,
        code: nonEmptyString.optional(),
        issues: z.array(nonEmptyString).optional(),
        lesson: nonEmptyString.optional(),
      })),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const ChecklistSectionSchema = z.object({
  type: z.literal('checklist'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    ordered: z.boolean(),
    items: z.array(z.object({
      text: nonEmptyString,
      detail: nonEmptyString.optional(),
      checked: z.boolean().optional(),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

const ComparisonSectionSchema = z.object({
  type: z.literal('comparison'),
  title: nonEmptyString,
  description: nonEmptyString.optional(),
  data: z.object({
    subjects: z.array(nonEmptyString).min(2),
    criteria: z.array(z.object({
      criterion: nonEmptyString,
      values: z.array(nonEmptyString),
      winner: z.number().int().nonnegative().optional(),
    })),
  }),
  flashcardConfig: FlashcardConfigSchema.optional(),
});

export const KnownSectionSchema = z.discriminatedUnion('type', [
  OverviewSectionSchema,
  ReferenceCardsSectionSchema,
  ReferenceTableSectionSchema,
  GlossarySectionSchema,
  CodeLabSectionSchema,
  DeepDiveSectionSchema,
  ChecklistSectionSchema,
  ComparisonSectionSchema,
]);

// The single source of truth for "known" section type strings, used both to
// exclude known types from the unknown-section fallback (below) and by
// consumers that need the list at runtime (e.g. tests). Must stay in sync
// with KnownSectionSchema's discriminant literals — the compile-time check
// immediately below fails `tsc` if the two ever drift.
export const KNOWN_SECTION_TYPES = [
  'overview',
  'reference-cards',
  'reference-table',
  'glossary',
  'code-lab',
  'deep-dive',
  'checklist',
  'comparison',
] as const;

type KnownSectionTypeFromList = (typeof KNOWN_SECTION_TYPES)[number];
type KnownSectionTypeFromSchema = z.infer<typeof KnownSectionSchema>['type'];
type AssertSameLiteralSet<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
// If KNOWN_SECTION_TYPES and KnownSectionSchema's discriminant literals ever
// diverge (a type added/removed from one but not the other), this line fails
// to typecheck: the RHS becomes `never` and cannot be assigned to `true`.
const _knownSectionTypesInSync: AssertSameLiteralSet<
  KnownSectionTypeFromList,
  KnownSectionTypeFromSchema
> = true;
void _knownSectionTypesInSync;

// Unknown section types pass through for forward compatibility — older apps
// render a fallback for newer schema section types. A `type` that matches one
// of the KNOWN_SECTION_TYPES is explicitly excluded here: it must satisfy the
// matching KnownSectionSchema branch instead, so a malformed known-type
// section (e.g. `overview` missing `data`) can't silently escape validation
// through this permissive fallback.
const UnknownSectionSchema = z.object({
  type: nonEmptyString.refine(
    (value) => !(KNOWN_SECTION_TYPES as readonly string[]).includes(value),
    {
      error: (issue) => `Known section type "${issue.input}" must match its schema shape.`,
    },
  ),
  title: nonEmptyString.optional(),
  description: nonEmptyString.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  flashcardConfig: FlashcardConfigSchema.optional(),
}).passthrough();

const SectionSchema = z.union([KnownSectionSchema, UnknownSectionSchema]);

const TabSchema = z.object({
  id: nonEmptyString,
  label: nonEmptyString,
  icon: nonEmptyString,
  sections: z.array(SectionSchema).min(1),
});

// Generation-time variant of TabSchema: sections must be KNOWN types only.
// The unknown-section tolerance exists for reading forward-compatible SAVED
// content and must stay there; generated courses must use known
// section types because the decoder-enforced `response_format: json_schema`
// path can't represent the Zod refine that excludes known types from the
// unknown arm of `z.union([Known, Unknown])` — leaving both arms in the
// generation schema lets a known type (e.g. `overview`) be routed through the
// permissive Unknown branch, then rejected by Zod with the unhelpful
// "must match its schema shape" message instead of decoder-enforced structure.
const GenerationTabSchema = z.object({
  id: nonEmptyString,
  label: nonEmptyString,
  icon: nonEmptyString,
  sections: z.array(KnownSectionSchema).min(1),
});

// Generation-time variant of CourseMetaSchema: `estimatedHours` becomes
// self-healing. Synthetic's constrained decoder does not enforce numeric
// ranges (probe-proven: models consistently emit `0` against
// `exclusiveMinimum: 0`), which then fails `.positive()`. `.catch(1)`
// fires on any inner-validation failure and materializes a valid value
// instead of failing the whole generation; the JSON Schema the SDK emits
// to the model keeps the inner constraint (`{type:'number',
// exclusiveMinimum:0}`) — a `default: 1` if the converter surfaces one
// is harmless. If a future SDK version fails to traverse `.catch()` and
// strips the inner constraint entirely, fall back to clamping
// `meta.estimatedHours <= 0 → 1` inside the transport's
// `experimental_repairText` parse path.
const GenerationCourseMetaSchema = CourseMetaSchema.extend({
  estimatedHours: z.number().positive().catch(1).optional(),
});

const QuizQuestionSchema = z.object({
  id: nonEmptyString.optional(),
  question: nonEmptyString,
  options: z.array(nonEmptyString).min(2).max(6),
  correctIndex: z.number().int().min(0),
  competency: nonEmptyString.optional(),
  explanation: nonEmptyString.optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
});

const QuizBankSchema = z.object({
  questions: z.array(QuizQuestionSchema),
  defaultTimeMinutes: z.number().int().positive().optional(),
  competencyFilters: z.array(nonEmptyString).optional(),
});

const FlashcardDeckSchema = z.object({
  groups: z.array(z.object({
    id: nonEmptyString,
    label: nonEmptyString,
    color: nonEmptyString.optional(),
    cards: z.array(z.object({
      front: nonEmptyString,
      back: nonEmptyString,
      sourceSectionTitle: nonEmptyString.optional(),
    })),
  })),
});

const SourceSchema = z.object({
  title: nonEmptyString,
  url: nonEmptyString.optional(),
  finalUrl: nonEmptyString.optional(),
  accessedAt: nonEmptyString.optional(),
  usedIn: z.array(nonEmptyString).optional(),
  reliability: z.enum(['primary', 'secondary', 'supplementary']).optional(),
});

const NavConfigSchema = z.object({
  defaultTab: nonEmptyString.optional(),
  hiddenTabs: z.array(nonEmptyString).optional(),
  tabOrder: z.array(nonEmptyString).optional(),
});

export const CourseSchemaSchema = z.object({
  schemaVersion: z.literal('1.0'),
  meta: CourseMetaSchema,
  competencies: z.array(CompetencySchema).min(1),
  tabs: z.array(TabSchema).min(1),
  flashcards: FlashcardDeckSchema,
  quiz: QuizBankSchema,
  sources: z.array(SourceSchema).optional(),
  navConfig: NavConfigSchema.optional(),
});

export const PreNormalizationCourseSchemaSchema = CourseSchemaSchema.extend({
  sources: z.unknown().optional(),
});

// Generation-time schema variant. Used on the proxy and the mobile generate
// stage — they MUST agree (mobile re-validates worker output). Intentionally
// stricter than CourseSchemaSchema/PreNormalizationCourseSchemaSchema:
//   - `tabs[].sections` only accepts KNOWN section types (no UnknownSectionSchema
//     arm) so the constrained decoder can hard-enforce structure. The unknown-
//     section tolerance remains in CourseSchemaSchema for reading forward-
//     compatible saved content.
//   - `meta.estimatedHours` is wrapped in `.catch(1)` because Synthetic's
//     decoder doesn't enforce numeric ranges — see GenerationCourseMetaSchema.
//   - `sources` is `unknown().optional()` (same as PreNormalization) because
//     the proxy emits sources on a separate code path and we don't want the
//     generation schema to second-guess that ordering.
export const GenerationCourseSchemaSchema = CourseSchemaSchema.extend({
  meta: GenerationCourseMetaSchema,
  tabs: z.array(GenerationTabSchema).min(1),
  sources: z.unknown().optional(),
});

import * as sharedCourseSchemaExports from '../../../data/schema/course.schema.js';

type PreNormalizationCourseSchema =
  typeof import('../../../data/schema/course.schema.js').PreNormalizationCourseSchemaSchema;

type SharedCourseSchemaModule = {
  PreNormalizationCourseSchemaSchema?: PreNormalizationCourseSchema;
  default?: {
    PreNormalizationCourseSchemaSchema?: PreNormalizationCourseSchema;
  };
};

const sharedCourseSchemaModule = sharedCourseSchemaExports as SharedCourseSchemaModule;
// Vitest and the wrangler/esbuild bundle see the shared schema as a named export;
// local tsx dev (root package is CommonJS, worker is ESM) wraps it under default.
// Mirror budgets.ts/llm-json.ts so the single shared schema works across all three.
const resolvedPreNormalizationCourseSchemaSchema =
  sharedCourseSchemaModule.PreNormalizationCourseSchemaSchema ??
  sharedCourseSchemaModule.default?.PreNormalizationCourseSchemaSchema;

if (!resolvedPreNormalizationCourseSchemaSchema) {
  throw new Error('Unable to load shared PreNormalizationCourseSchemaSchema.');
}

export const PreNormalizationCourseSchemaSchema = resolvedPreNormalizationCourseSchemaSchema;

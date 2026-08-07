import * as sharedCourseSchemaExports from '../../../data/schema/course.schema.js';

type GenerationCourseSchema =
  typeof import('../../../data/schema/course.schema.js').GenerationCourseSchemaSchema;

type CourseSchemaModuleShape = {
  GenerationCourseSchemaSchema?: GenerationCourseSchema;
  default?: {
    GenerationCourseSchemaSchema?: GenerationCourseSchema;
  };
};

// Vitest and the wrangler/esbuild bundle see the shared schema as a named
// export; local tsx dev (root package is CommonJS, worker is ESM) wraps it
// under default. Mirror shared-ai-config.ts/llm-json.ts so the single shared
// schema works across all three.
const sharedCourseSchemaModule = sharedCourseSchemaExports as CourseSchemaModuleShape;

const resolvedGenerationCourseSchemaSchema =
  sharedCourseSchemaModule.GenerationCourseSchemaSchema ??
  sharedCourseSchemaModule.default?.GenerationCourseSchemaSchema;

if (!resolvedGenerationCourseSchemaSchema) {
  throw new Error('Unable to load shared GenerationCourseSchemaSchema.');
}
export const GenerationCourseSchemaSchema = resolvedGenerationCourseSchemaSchema;

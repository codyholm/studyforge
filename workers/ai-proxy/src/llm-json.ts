import * as sharedLlmJsonExports from '../../../lib/ai/llm-json.js';

type ParseLlmJsonObject = typeof import('../../../lib/ai/llm-json.js').parseLlmJsonObject;
type SharedLlmJsonModule = {
  parseLlmJsonObject?: ParseLlmJsonObject;
  default?: {
    parseLlmJsonObject?: ParseLlmJsonObject;
  };
};

const sharedLlmJsonModule = sharedLlmJsonExports as SharedLlmJsonModule;
// Vitest and the wrangler/esbuild bundle see the shared parser as a named export;
// local tsx dev (root package is CommonJS, worker is ESM) wraps it under default.
// Mirror shared-ai-config.ts so the single shared parseLlmJsonObject works
// across all three.
const resolvedParseLlmJsonObject =
  sharedLlmJsonModule.parseLlmJsonObject ?? sharedLlmJsonModule.default?.parseLlmJsonObject;

if (!resolvedParseLlmJsonObject) {
  throw new Error('Unable to load shared parseLlmJsonObject.');
}

export const parseLlmJsonObject = resolvedParseLlmJsonObject;

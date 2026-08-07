import * as sharedUrlSafetyExports from '../../../lib/ai/source-url-safety.js';

type ClassifyUnsafeSourceUrl = typeof import('../../../lib/ai/source-url-safety.js').classifyUnsafeSourceUrl;
type ClassifyUnsafeSourceUrlResolved =
  typeof import('../../../lib/ai/source-url-safety.js').classifyUnsafeSourceUrlResolved;

type SharedUrlSafetyModule = {
  classifyUnsafeSourceUrl?: ClassifyUnsafeSourceUrl;
  classifyUnsafeSourceUrlResolved?: ClassifyUnsafeSourceUrlResolved;
  default?: {
    classifyUnsafeSourceUrl?: ClassifyUnsafeSourceUrl;
    classifyUnsafeSourceUrlResolved?: ClassifyUnsafeSourceUrlResolved;
  };
};

const sharedUrlSafetyModule = sharedUrlSafetyExports as SharedUrlSafetyModule;
// Vitest and the wrangler/esbuild bundle see the shared classifiers as named exports;
// local tsx dev (root package is CommonJS, worker is ESM) wraps them under default.
// Mirror shared-ai-config.ts/llm-json.ts so the single shared URL-safety module
// works across all three.
const resolvedClassifyUnsafeSourceUrl =
  sharedUrlSafetyModule.classifyUnsafeSourceUrl ??
  sharedUrlSafetyModule.default?.classifyUnsafeSourceUrl;
const resolvedClassifyUnsafeSourceUrlResolved =
  sharedUrlSafetyModule.classifyUnsafeSourceUrlResolved ??
  sharedUrlSafetyModule.default?.classifyUnsafeSourceUrlResolved;

if (!resolvedClassifyUnsafeSourceUrl || !resolvedClassifyUnsafeSourceUrlResolved) {
  throw new Error('Unable to load shared source-url-safety classifiers.');
}

export const classifyUnsafeSourceUrl = resolvedClassifyUnsafeSourceUrl;
export const classifyUnsafeSourceUrlResolved = resolvedClassifyUnsafeSourceUrlResolved;

export type { SourceHostResolver } from '../../../lib/ai/source-url-safety.js';

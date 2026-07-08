import * as sharedReadabilityExports from '../../../lib/ai/source-readability.js';

type ClassifyReadableTextFailure =
  typeof import('../../../lib/ai/source-readability.js').classifyReadableTextFailure;
type ExtractReadableText = typeof import('../../../lib/ai/source-readability.js').extractReadableText;
type ExtractTitle = typeof import('../../../lib/ai/source-readability.js').extractTitle;
type NormalizeReadableWhitespace =
  typeof import('../../../lib/ai/source-readability.js').normalizeReadableWhitespace;

type SharedReadabilityModule = {
  classifyReadableTextFailure?: ClassifyReadableTextFailure;
  extractReadableText?: ExtractReadableText;
  extractTitle?: ExtractTitle;
  normalizeReadableWhitespace?: NormalizeReadableWhitespace;
  default?: {
    classifyReadableTextFailure?: ClassifyReadableTextFailure;
    extractReadableText?: ExtractReadableText;
    extractTitle?: ExtractTitle;
    normalizeReadableWhitespace?: NormalizeReadableWhitespace;
  };
};

const sharedReadabilityModule = sharedReadabilityExports as SharedReadabilityModule;
// Vitest and the wrangler/esbuild bundle see the shared helpers as named exports;
// local tsx dev (root package is CommonJS, worker is ESM) wraps them under default.
// Mirror budgets.ts/llm-json.ts so the shared readability helpers work across all three.
const resolvedClassifyReadableTextFailure =
  sharedReadabilityModule.classifyReadableTextFailure ??
  sharedReadabilityModule.default?.classifyReadableTextFailure;
const resolvedExtractReadableText =
  sharedReadabilityModule.extractReadableText ?? sharedReadabilityModule.default?.extractReadableText;
const resolvedExtractTitle =
  sharedReadabilityModule.extractTitle ?? sharedReadabilityModule.default?.extractTitle;
const resolvedNormalizeReadableWhitespace =
  sharedReadabilityModule.normalizeReadableWhitespace ??
  sharedReadabilityModule.default?.normalizeReadableWhitespace;

if (
  !resolvedClassifyReadableTextFailure ||
  !resolvedExtractReadableText ||
  !resolvedExtractTitle ||
  !resolvedNormalizeReadableWhitespace
) {
  throw new Error('Unable to load shared source-readability helpers.');
}

export const classifyReadableTextFailure = resolvedClassifyReadableTextFailure;
export const extractReadableText = resolvedExtractReadableText;
export const extractTitle = resolvedExtractTitle;
export const normalizeReadableWhitespace = resolvedNormalizeReadableWhitespace;

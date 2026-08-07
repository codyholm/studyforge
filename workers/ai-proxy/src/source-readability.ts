import * as sharedReadabilityExports from '../../../lib/ai/source-readability.js';

type ClassifyReadableTextFailure =
  typeof import('../../../lib/ai/source-readability.js').classifyReadableTextFailure;
type ExtractReadableText = typeof import('../../../lib/ai/source-readability.js').extractReadableText;
type ExtractTitle = typeof import('../../../lib/ai/source-readability.js').extractTitle;
type NormalizeReadableWhitespace =
  typeof import('../../../lib/ai/source-readability.js').normalizeReadableWhitespace;
type NormalizePreparedText =
  typeof import('../../../lib/ai/source-readability.js').normalizePreparedText;
type TruncatePreparedText =
  typeof import('../../../lib/ai/source-readability.js').truncatePreparedText;
export type PreparedSourceSnapshot =
  import('../../../lib/ai/source-readability.js').PreparedSourceSnapshot;

type SharedReadabilityModule = {
  classifyReadableTextFailure?: ClassifyReadableTextFailure;
  extractReadableText?: ExtractReadableText;
  extractTitle?: ExtractTitle;
  normalizeReadableWhitespace?: NormalizeReadableWhitespace;
  normalizePreparedText?: NormalizePreparedText;
  truncatePreparedText?: TruncatePreparedText;
  PREPARED_SOURCE_MAX_CODE_UNITS?: number;
  default?: {
    classifyReadableTextFailure?: ClassifyReadableTextFailure;
    extractReadableText?: ExtractReadableText;
    extractTitle?: ExtractTitle;
    normalizeReadableWhitespace?: NormalizeReadableWhitespace;
    normalizePreparedText?: NormalizePreparedText;
    truncatePreparedText?: TruncatePreparedText;
    PREPARED_SOURCE_MAX_CODE_UNITS?: number;
  };
};

const sharedReadabilityModule = sharedReadabilityExports as SharedReadabilityModule;
// Vitest and the wrangler/esbuild bundle see the shared helpers as named exports;
// local tsx dev (root package is CommonJS, worker is ESM) wraps them under default.
// Mirror shared-ai-config.ts/llm-json.ts so the shared readability helpers work
// across all three.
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
const resolvedNormalizePreparedText =
  sharedReadabilityModule.normalizePreparedText ??
  sharedReadabilityModule.default?.normalizePreparedText;
const resolvedTruncatePreparedText =
  sharedReadabilityModule.truncatePreparedText ??
  sharedReadabilityModule.default?.truncatePreparedText;
const resolvedPreparedSourceMaxCodeUnits =
  sharedReadabilityModule.PREPARED_SOURCE_MAX_CODE_UNITS ??
  sharedReadabilityModule.default?.PREPARED_SOURCE_MAX_CODE_UNITS;

if (
  !resolvedClassifyReadableTextFailure ||
  !resolvedExtractReadableText ||
  !resolvedExtractTitle ||
  !resolvedNormalizeReadableWhitespace ||
  !resolvedNormalizePreparedText ||
  !resolvedTruncatePreparedText ||
  resolvedPreparedSourceMaxCodeUnits === undefined
) {
  throw new Error('Unable to load shared source-readability helpers.');
}

export const classifyReadableTextFailure = resolvedClassifyReadableTextFailure;
export const extractReadableText = resolvedExtractReadableText;
export const extractTitle = resolvedExtractTitle;
export const normalizeReadableWhitespace = resolvedNormalizeReadableWhitespace;
export const normalizePreparedText = resolvedNormalizePreparedText;
export const truncatePreparedText = resolvedTruncatePreparedText;
export const PREPARED_SOURCE_MAX_CODE_UNITS = resolvedPreparedSourceMaxCodeUnits;

import * as sharedInfrastructureExports from '../../../constants/ai-infrastructure-limits.js';
import * as sharedStagePolicyExports from '../../../constants/ai-stage-policy.js';

type SharedInfrastructureModule = typeof import('../../../constants/ai-infrastructure-limits.js');
type SharedStagePolicyModule = typeof import('../../../constants/ai-stage-policy.js');
type InteropModule<T> = Partial<T> & { default?: Partial<T> };

const infrastructureModule = sharedInfrastructureExports as InteropModule<SharedInfrastructureModule>;
const stagePolicyModule = sharedStagePolicyExports as InteropModule<SharedStagePolicyModule>;

const infrastructureLimits = infrastructureModule.AI_INFRASTRUCTURE_LIMITS
  ?? infrastructureModule.default?.AI_INFRASTRUCTURE_LIMITS;
const stagePolicyV1 = stagePolicyModule.AI_STAGE_POLICY_V1
  ?? stagePolicyModule.default?.AI_STAGE_POLICY_V1;
const stagePolicyRevisionResolver = stagePolicyModule.resolveAIStagePolicyRevision
  ?? stagePolicyModule.default?.resolveAIStagePolicyRevision;
const reasoningResolver = stagePolicyModule.resolveBuiltInSyntheticReasoningEffort
  ?? stagePolicyModule.default?.resolveBuiltInSyntheticReasoningEffort;

if (
  !infrastructureLimits
  || !stagePolicyV1
  || !stagePolicyRevisionResolver
  || !reasoningResolver
) {
  throw new Error('Unable to load shared AI configuration.');
}

// Vitest exposes root constants as named exports; local tsx dev may wrap them
// under default. This bridge handles module interop without duplicating policy.
export const AI_INFRASTRUCTURE_LIMITS = infrastructureLimits;
export const AI_STAGE_POLICY_V1 = stagePolicyV1;
export const resolveAIStagePolicyRevision = stagePolicyRevisionResolver;
export const resolveBuiltInSyntheticReasoningEffort = reasoningResolver;

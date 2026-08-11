export const AI_STAGE_POLICY_KEYS = [
  'research',
  'analysis',
  'section',
  'flashcards',
  'coreQuiz',
  'extraQuiz',
  'legacyWholeCourse',
] as const;

export type AIStagePolicyKey = (typeof AI_STAGE_POLICY_KEYS)[number];
export type AIReasoningEffort = 'low' | 'medium' | 'high';
export type AIStageReasoningPolicy = AIReasoningEffort | 'provider-default';
export type AICompletionStage = 'research' | 'analysis' | 'generation' | 'quizGeneration';

export interface AIStagePolicyContractSelector {
  kind: string;
  versions: readonly number[];
}

export interface AIStagePolicySelector {
  stage: AICompletionStage;
  contracts: readonly AIStagePolicyContractSelector[];
}

export interface AIStagePolicyEntry {
  completionTokenCeiling: number;
  reasoning: AIStageReasoningPolicy;
  selector: AIStagePolicySelector;
  maxItemsPerRequest?: number;
  milestoneExecution?: {
    applicationDeadlineMs: number;
    maxAttempts: number;
  };
  compatibilityOnly?: true;
}

export interface AIStagePolicyContract {
  revision: number;
  stages: Record<AIStagePolicyKey, AIStagePolicyEntry>;
}

const MILESTONE_EXECUTION_POLICY = {
  applicationDeadlineMs: 85_000,
  maxAttempts: 3,
} as const;

// Revision 1 freezes the initial effective policy.
// Manifest v1/v2 validation imports this exact revision so a future active
// revision cannot reinterpret already sealed generation work.
export const AI_STAGE_POLICY_V1 = {
  revision: 1,
  stages: {
    research: {
      completionTokenCeiling: 32_000,
      reasoning: 'provider-default',
      selector: {
        stage: 'research',
        contracts: [{ kind: 'research-report-draft', versions: [1, 2] }],
      },
    },
    analysis: {
      completionTokenCeiling: 12_000,
      reasoning: 'low',
      selector: {
        stage: 'analysis',
        contracts: [{ kind: 'analysis-plan-draft', versions: [2] }],
      },
    },
    section: {
      completionTokenCeiling: 8_000,
      reasoning: 'provider-default',
      selector: {
        stage: 'generation',
        contracts: [{ kind: 'generation-section-draft', versions: [2] }],
      },
      milestoneExecution: MILESTONE_EXECUTION_POLICY,
    },
    flashcards: {
      completionTokenCeiling: 4_000,
      reasoning: 'provider-default',
      selector: {
        stage: 'generation',
        contracts: [{ kind: 'generation-flashcards-draft', versions: [2] }],
      },
      maxItemsPerRequest: 12,
      milestoneExecution: MILESTONE_EXECUTION_POLICY,
    },
    coreQuiz: {
      completionTokenCeiling: 6_000,
      reasoning: 'provider-default',
      selector: {
        stage: 'generation',
        contracts: [{ kind: 'generation-quiz-draft', versions: [2] }],
      },
      maxItemsPerRequest: 10,
      milestoneExecution: MILESTONE_EXECUTION_POLICY,
    },
    extraQuiz: {
      completionTokenCeiling: 8_000,
      reasoning: 'provider-default',
      selector: {
        stage: 'quizGeneration',
        contracts: [{ kind: 'extra-quiz-draft', versions: [1] }],
      },
      maxItemsPerRequest: 20,
    },
    legacyWholeCourse: {
      completionTokenCeiling: 32_768,
      reasoning: 'provider-default',
      selector: {
        stage: 'generation',
        contracts: [{ kind: 'course', versions: [1] }],
      },
      // Retained for the compatibility structured-generation path. Live
      // sliced course generation uses section/flashcard/coreQuiz instead.
      compatibilityOnly: true,
    },
  },
} as const satisfies AIStagePolicyContract;

export const AI_STAGE_POLICY_V2 = {
  revision: 2,
  stages: {
    research: {
      ...AI_STAGE_POLICY_V1.stages.research,
      completionTokenCeiling: 32_000,
    },
    analysis: {
      ...AI_STAGE_POLICY_V1.stages.analysis,
      completionTokenCeiling: 32_000,
      reasoning: 'medium',
    },
    section: {
      ...AI_STAGE_POLICY_V1.stages.section,
      completionTokenCeiling: 32_000,
      reasoning: 'medium',
    },
    flashcards: {
      ...AI_STAGE_POLICY_V1.stages.flashcards,
      completionTokenCeiling: 32_000,
      reasoning: 'medium',
    },
    coreQuiz: {
      ...AI_STAGE_POLICY_V1.stages.coreQuiz,
      completionTokenCeiling: 32_000,
      reasoning: 'medium',
    },
    extraQuiz: {
      ...AI_STAGE_POLICY_V1.stages.extraQuiz,
      completionTokenCeiling: 32_000,
      reasoning: 'medium',
    },
    legacyWholeCourse: AI_STAGE_POLICY_V1.stages.legacyWholeCourse,
  },
} as const satisfies AIStagePolicyContract;

export const AI_STAGE_POLICY_REVISIONS = {
  1: AI_STAGE_POLICY_V1,
  2: AI_STAGE_POLICY_V2,
} as const satisfies Record<number, AIStagePolicyContract>;

export type AIStagePolicyRevision = keyof typeof AI_STAGE_POLICY_REVISIONS;

export function resolveAIStagePolicyRevision(
  revision: unknown,
): AIStagePolicyContract | null {
  if (
    typeof revision !== 'number'
    || !Object.prototype.hasOwnProperty.call(AI_STAGE_POLICY_REVISIONS, revision)
  ) {
    return null;
  }

  return AI_STAGE_POLICY_REVISIONS[revision as AIStagePolicyRevision];
}

export const ACTIVE_AI_STAGE_POLICY_REVISION = 2 as const;
export const ACTIVE_AI_STAGE_POLICY =
  AI_STAGE_POLICY_REVISIONS[ACTIVE_AI_STAGE_POLICY_REVISION];

export function assertActiveAIStagePolicyInvariants(): void {
  if (
    ACTIVE_AI_STAGE_POLICY.stages.coreQuiz.completionTokenCeiling
    < ACTIVE_AI_STAGE_POLICY.stages.extraQuiz.completionTokenCeiling
  ) {
    throw new Error('Active core quiz output ceiling cannot be below extra quiz.');
  }
}

assertActiveAIStagePolicyInvariants();

export interface AIStagePolicySelectionInput {
  stage?: string;
  contract?: {
    kind: string;
    version: number;
  };
}

export function resolveAIStagePolicyKey(
  input: AIStagePolicySelectionInput,
  policy: AIStagePolicyContract = ACTIVE_AI_STAGE_POLICY,
): AIStagePolicyKey | null {
  if (!input.contract) return null;

  for (const key of AI_STAGE_POLICY_KEYS) {
    const selector = policy.stages[key].selector;
    if (
      (input.stage === undefined || selector.stage === input.stage)
      && selector.contracts.some(
        (contract) => contract.kind === input.contract?.kind
          && contract.versions.includes(input.contract.version),
      )
    ) {
      return key;
    }
  }

  return null;
}

export function resolveBuiltInSyntheticReasoningEffort(
  input: AIStagePolicySelectionInput,
  policy: AIStagePolicyContract = ACTIVE_AI_STAGE_POLICY,
): AIReasoningEffort | undefined {
  const key = resolveAIStagePolicyKey(input, policy);
  if (!key) return undefined;

  const reasoning = policy.stages[key].reasoning;
  return reasoning === 'provider-default' ? undefined : reasoning;
}

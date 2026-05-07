import * as sharedBudgetExports from '../../../constants/ai-budgets.js';

type SharedBudgets = typeof import('../../../constants/ai-budgets.js').AI_BUDGETS;
type SharedBudgetModule = {
  AI_BUDGETS?: SharedBudgets;
  default?: {
    AI_BUDGETS?: SharedBudgets;
  };
};

const sharedBudgetModule = sharedBudgetExports as SharedBudgetModule;
// Vitest sees the shared constants as named exports; local tsx dev wraps them under default.
const resolvedBudgets = sharedBudgetModule.AI_BUDGETS ?? sharedBudgetModule.default?.AI_BUDGETS;

if (!resolvedBudgets) {
  throw new Error('Unable to load shared AI_BUDGETS.');
}

export const AI_BUDGETS = resolvedBudgets;

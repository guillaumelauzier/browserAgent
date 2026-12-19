/**
 * Budget arithmetic for delegation (M10, issue #11). A child's budget is
 * reserved from its parent's remaining budget when it is created; when the
 * child ends, what it spent (including its own subtree) is charged to the
 * parent and the rest is returned. Nothing is created or lost:
 *
 *   granted = spent + reserved + childSpent + remaining,  remaining >= 0
 */
import { BUDGET_KEYS, type Budget, type BudgetLedger } from './types';

export const ZERO_BUDGET: Readonly<Budget> = Object.freeze({ actions: 0, modelCalls: 0, activeMs: 0 });

export function addBudget(a: Budget, b: Budget): Budget {
  return { actions: a.actions + b.actions, modelCalls: a.modelCalls + b.modelCalls, activeMs: a.activeMs + b.activeMs };
}

export function subBudget(a: Budget, b: Budget): Budget {
  return { actions: a.actions - b.actions, modelCalls: a.modelCalls - b.modelCalls, activeMs: a.activeMs - b.activeMs };
}

/** Every dimension of `a` fits within `b`. */
export function fitsWithin(a: Budget, b: Budget): boolean {
  return BUDGET_KEYS.every((k) => a[k] <= b[k]);
}

export function isValidBudget(b: Budget): boolean {
  return BUDGET_KEYS.every((k) => Number.isInteger(b[k]) && b[k] >= 0);
}

export function newLedger(granted: Budget): BudgetLedger {
  return { granted: { ...granted }, spent: { ...ZERO_BUDGET }, reserved: { ...ZERO_BUDGET }, childSpent: { ...ZERO_BUDGET } };
}

/** What the agent may still spend or delegate. */
export function remaining(l: BudgetLedger): Budget {
  return subBudget(subBudget(subBudget(l.granted, l.spent), l.reserved), l.childSpent);
}

/** Total consumed by the agent and its finished subtree. */
export function totalSpent(l: BudgetLedger): Budget {
  return addBudget(l.spent, l.childSpent);
}

/** The first dimension of `need` that does not fit in `available`. */
export function exceededDimension(need: Budget, available: Budget): keyof Budget | undefined {
  return BUDGET_KEYS.find((k) => need[k] > available[k]);
}

import type { ResearchBudget, ResearchProjectDetail, ResearchUsage, SessionUsage } from './types';

const empty = (): SessionUsage => ({ requests: 0, promptTokens: 0, completionTokens: 0, unreported: 0 });

/** Requests and tokens per session, from the stored assignments and answers. */
export function summarizeUsage(d: Pick<ResearchProjectDetail, 'assignments' | 'responses'>): ResearchUsage {
  const bySession: Record<string, SessionUsage> = {};
  const total = empty();
  const of = (id: string) => (bySession[id] ??= empty());
  for (const a of d.assignments) {
    of(a.sessionId).requests += a.attempts;
    total.requests += a.attempts;
  }
  for (const r of d.responses) {
    const u = of(r.sessionId);
    if (r.usage && (r.usage.promptTokens !== undefined || r.usage.completionTokens !== undefined)) {
      for (const x of [u, total]) {
        x.promptTokens += r.usage.promptTokens ?? 0;
        x.completionTokens += r.usage.completionTokens ?? 0;
      }
    } else {
      u.unreported += 1;
      total.unreported += 1;
    }
  }
  return { total, bySession };
}

export const tokensOf = (u: SessionUsage) => u.promptTokens + u.completionTokens;

/** Why no further API request may be sent, or undefined while within budget. */
export function budgetBlock(budget: ResearchBudget, usage: ResearchUsage, extraRequests = 0): string | undefined {
  const requests = usage.total.requests + extraRequests;
  if (budget.maxRequests !== undefined && requests >= budget.maxRequests) {
    return `Budget reached: ${requests} of ${budget.maxRequests} API requests used. Raise the budget to continue, or stop the project.`;
  }
  const tokens = tokensOf(usage.total);
  if (budget.maxTokens !== undefined && tokens >= budget.maxTokens) {
    return `Budget reached: ${tokens} of ${budget.maxTokens} tokens used. Raise the budget to continue, or stop the project.`;
  }
  return undefined;
}

export const DEFAULT_BUDGET: ResearchBudget = { maxRequests: 60 };
const LIMITS = { maxRequests: 10_000, maxTokens: 100_000_000 };

/** Validates a budget. Returns the normalised budget or an error message. */
export function checkBudget(b: ResearchBudget | undefined): { budget: ResearchBudget } | { error: string } {
  if (b === undefined) return { budget: { ...DEFAULT_BUDGET } };
  const out: ResearchBudget = {};
  for (const k of ['maxRequests', 'maxTokens'] as const) {
    const v = b[k];
    if (v === undefined || v === null) continue;
    if (!Number.isInteger(v) || v < 1 || v > LIMITS[k]) return { error: `${k === 'maxRequests' ? 'Request' : 'Token'} budget must be a whole number from 1 to ${LIMITS[k]}.` };
    out[k] = v;
  }
  return { budget: out };
}

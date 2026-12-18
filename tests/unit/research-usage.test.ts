import { describe, expect, it } from 'vitest';
import { budgetBlock, checkBudget, DEFAULT_BUDGET, summarizeUsage } from '../../src/research/usage';
import type { ResearchAssignment, ResearchResponse } from '../../src/research/types';

const a = (sessionId: string, attempts: number) => ({ sessionId, attempts }) as ResearchAssignment;
const r = (sessionId: string, usage?: ResearchResponse['usage']) => ({ sessionId, ...(usage && { usage }) }) as ResearchResponse;

describe('research usage', () => {
  it('sums requests and reported tokens per session', () => {
    const u = summarizeUsage({
      assignments: [a('c', 2), a('g', 1), a('g', 0)],
      responses: [r('c', { promptTokens: 100, completionTokens: 50 }), r('g', { completionTokens: 7 }), r('m'), r('g', {})],
    });
    expect(u.total).toEqual({ requests: 3, promptTokens: 100, completionTokens: 57, unreported: 2 });
    expect(u.bySession.g).toEqual({ requests: 1, promptTokens: 0, completionTokens: 7, unreported: 1 });
    expect(u.bySession.m).toEqual({ requests: 0, promptTokens: 0, completionTokens: 0, unreported: 1 });
  });

  it('blocks at the request or token limit, counting requests started in this step', () => {
    const u = summarizeUsage({ assignments: [a('c', 2)], responses: [r('c', { promptTokens: 90, completionTokens: 10 })] });
    expect(budgetBlock({ maxRequests: 3 }, u)).toBeUndefined();
    expect(budgetBlock({ maxRequests: 3 }, u, 1)).toMatch(/3 of 3 API requests/);
    expect(budgetBlock({ maxTokens: 100 }, u)).toMatch(/100 of 100 tokens/);
    expect(budgetBlock({}, u, 1000)).toBeUndefined();
  });

  it('validates budgets and applies the default', () => {
    expect(checkBudget(undefined)).toEqual({ budget: DEFAULT_BUDGET });
    expect(checkBudget({})).toEqual({ budget: {} });
    expect(checkBudget({ maxRequests: 5, maxTokens: 1000 })).toEqual({ budget: { maxRequests: 5, maxTokens: 1000 } });
    expect(checkBudget({ maxRequests: 0 })).toHaveProperty('error');
    expect(checkBudget({ maxRequests: 1.5 })).toHaveProperty('error');
    expect(checkBudget({ maxTokens: 200_000_000 })).toHaveProperty('error');
  });
});

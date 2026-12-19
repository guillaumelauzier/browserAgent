import { describe, expect, it } from 'vitest';
import { checkTokenBudget, contextOverflow, MAX_CONTEXT_BUDGET_TOKENS, MIN_CONTEXT_BUDGET_TOKENS, overflowMessage } from '../../src/research/limits';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { estimateRequestTokens, estimateTextTokens, TOKEN_ESTIMATORS, tokenEstimatorFor } from '../../src/research/tokens';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { RESEARCH_PLATFORMS, type DispatchRequest, type ResearchPlatform } from '../../src/research/types';

/* #133: token-based context budget. Synthetic text only; no tokenizer, no network. */

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

type Msgs = DispatchRequest['messages'];
const base: Msgs = [
  { role: 'system', content: 'S'.repeat(30) },
  { role: 'user', content: 'Synthetic question about the example subject?' },
];
const Q = base[1]!.content.length; // 45 ASCII characters
/** The base request with `extra` non-ASCII characters appended: each adds exactly one estimated token. */
const plus = (extra: number): Msgs => [base[0]!, { role: 'user', content: base[1]!.content + 'é'.repeat(extra) }];

const ESTIMATED: ResearchPlatform[] = ['chatgpt', 'gemini', 'perplexity', 'grok', 'deepseek'];

describe('token estimators (#133)', () => {
  it('has an estimator for every configured platform except custom', () => {
    for (const p of RESEARCH_PLATFORMS) expect(Boolean(tokenEstimatorFor(p))).toBe(p !== 'custom');
    expect(Object.keys(TOKEN_ESTIMATORS).sort()).toEqual([...RESEARCH_PLATFORMS].sort());
  });

  it('is deterministic and conservative: ASCII by the family ratio, every other code point as a whole token', () => {
    const openai = tokenEstimatorFor('chatgpt')!;
    const deepseek = tokenEstimatorFor('deepseek')!;
    expect(estimateTextTokens('', openai)).toBe(0);
    expect(estimateTextTokens('abc', openai)).toBe(1);
    expect(estimateTextTokens('abcd', openai)).toBe(2);
    expect(estimateTextTokens('abcde', deepseek)).toBe(2);
    expect(estimateTextTokens('abcdef', deepseek)).toBe(3);
    // Accented letters, CJK and an astral emoji (two UTF-16 units, one code point).
    expect(estimateTextTokens('éß', openai)).toBe(2);
    expect(estimateTextTokens('研究', openai)).toBe(2);
    expect(estimateTextTokens('🔬', openai)).toBe(1);
    // Whole request: 3 per request + (4 + 10) for 30 S + (4 + 15) for 45 ASCII characters.
    expect(Q).toBe(45);
    expect(estimateRequestTokens(base, openai)).toBe(3 + (4 + 10) + (4 + 15));
    expect(estimateRequestTokens(base, deepseek)).toBe(3 + (4 + 12) + (4 + 18));
    // Never fewer tokens than a typical 4 characters per token would give.
    const prose = 'The synthetic subject is described in the example report. '.repeat(40);
    for (const p of ESTIMATED) expect(estimateTextTokens(prose, tokenEstimatorFor(p)!)).toBeGreaterThanOrEqual(Math.ceil(prose.length / 4));
  });

  it('validates the token budget, and refuses it for a platform without an estimator', () => {
    expect(checkTokenBudget(undefined, 'gemini')).toEqual({ value: undefined });
    expect(checkTokenBudget(0, 'custom')).toEqual({ value: undefined });
    expect(checkTokenBudget(MIN_CONTEXT_BUDGET_TOKENS, 'gemini')).toEqual({ value: MIN_CONTEXT_BUDGET_TOKENS });
    expect(checkTokenBudget(MAX_CONTEXT_BUDGET_TOKENS, 'grok')).toEqual({ value: MAX_CONTEXT_BUDGET_TOKENS });
    expect(checkTokenBudget(MIN_CONTEXT_BUDGET_TOKENS - 1, 'gemini')).toHaveProperty('error');
    expect(checkTokenBudget(MAX_CONTEXT_BUDGET_TOKENS + 1, 'gemini')).toHaveProperty('error');
    expect(checkTokenBudget(1_000.5, 'gemini')).toHaveProperty('error');
    expect(checkTokenBudget('many', 'gemini')).toHaveProperty('error');
    expect(checkTokenBudget(8_000, 'custom')).toEqual({ error: expect.stringMatching(/custom platform/) });
  });
});

describe('token budget boundary per configured provider (#133)', () => {
  for (const platform of ESTIMATED) {
    it(`${platform}: n-1 and n tokens pass, n+1 is refused and nothing is shortened`, () => {
      const est = tokenEstimatorFor(platform)!;
      const n = estimateRequestTokens(base, est) + 1;
      expect(estimateRequestTokens(plus(0), est)).toBe(n - 1);
      expect(estimateRequestTokens(plus(1), est)).toBe(n);
      expect(estimateRequestTokens(plus(2), est)).toBe(n + 1);
      const api = { contextBudgetTokens: n };
      expect(contextOverflow(plus(0), api, platform, 5)).toBeUndefined();
      expect(contextOverflow(plus(1), api, platform, 5)).toBeUndefined();
      const over = plus(2);
      const o = contextOverflow(over, api, platform, 5)!;
      expect(o).toEqual({ source: 'budget', measuredChars: 30 + Q + 2, measuredTokens: n + 1, budgetTokens: n, tokenEstimator: est.family, messages: 2, at: 5 });
      expect(over[1]!.content.endsWith('éé')).toBe(true);
      expect(overflowMessage(o, 'Synthetic session')).toMatch(new RegExp(`estimated ${(n + 1).toLocaleString('en')} tokens.*token budget of ${n.toLocaleString('en')}.*Nothing was shortened`));
    });
  }

  it('custom (no estimator): characters stay the budget, n-1 and n pass, n+1 is refused', () => {
    const n = 30 + Q + 1;
    const api = { contextBudgetChars: n };
    expect(contextOverflow(plus(0), api, 'custom', 5)).toBeUndefined();
    expect(contextOverflow(plus(1), api, 'custom', 5)).toBeUndefined();
    expect(contextOverflow(plus(2), api, 'custom', 5)).toEqual({ source: 'budget', measuredChars: n + 1, budgetChars: n, messages: 2, at: 5 });
  });

  it('custom with a token budget stored outside the registry: refused, never sent unmeasured', () => {
    const o = contextOverflow(plus(0), { contextBudgetTokens: 1_000_000 }, 'custom', 5)!;
    expect(o).toMatchObject({ source: 'budget', budgetTokens: 1_000_000, tokenEstimator: 'none' });
    expect(overflowMessage(o, 'Local model')).toMatch(/cannot be estimated.*Nothing was shortened/);
  });

  it('enforces both budgets when both are set: whichever is reached first refuses', () => {
    const est = tokenEstimatorFor('gemini')!;
    const tokens = estimateRequestTokens(plus(1), est);
    // Characters are the tighter limit here.
    expect(contextOverflow(plus(1), { contextBudgetChars: 30 + Q, contextBudgetTokens: tokens }, 'gemini', 1)).toMatchObject({ budgetChars: 30 + Q, measuredChars: 30 + Q + 1, budgetTokens: tokens, measuredTokens: tokens });
    // Tokens are the tighter limit here.
    expect(contextOverflow(plus(1), { contextBudgetChars: 1_000, contextBudgetTokens: tokens - 1 }, 'gemini', 1)).toMatchObject({ budgetChars: 1_000, measuredTokens: tokens, budgetTokens: tokens - 1 });
    expect(contextOverflow(plus(1), { contextBudgetChars: 1_000, contextBudgetTokens: tokens }, 'gemini', 1)).toBeUndefined();
    expect(contextOverflow(plus(1), undefined, 'gemini', 1)).toBeUndefined();
  });
});

describe('token budget session settings (#133)', () => {
  it('stores the token budget beside the character budget, clears it with 0, and keeps it on unrelated patches', async () => {
    const reg = new SessionRegistry(new MemoryArea(), { newId: () => 's1' });
    const s = await reg.create({ name: 'Gem', platform: 'gemini', role: 'researcher', transport: 'api', api: { model: 'g', contextBudgetChars: 100_000, contextBudgetTokens: 30_000 }, consent: true });
    expect(s.api).toMatchObject({ contextBudgetChars: 100_000, contextBudgetTokens: 30_000 });
    expect((await reg.update('s1', { api: { model: 'g2' } })).api).toMatchObject({ contextBudgetChars: 100_000, contextBudgetTokens: 30_000 });
    expect((await reg.update('s1', { name: 'Gem 2' })).api?.contextBudgetTokens).toBe(30_000);
    await expect(reg.update('s1', { api: { contextBudgetTokens: 10 } })).rejects.toThrow(/token budget/);
    const cleared = await reg.update('s1', { api: { contextBudgetTokens: 0 } });
    expect(cleared.api?.contextBudgetTokens).toBeUndefined();
    expect(cleared.api?.contextBudgetChars).toBe(100_000);
  });

  it('refuses a token budget on a custom platform, also when the platform changes to custom', async () => {
    const reg = new SessionRegistry(new MemoryArea(), { newId: () => 's1' });
    await expect(
      reg.create({ name: 'Local', platform: 'custom', role: 'researcher', transport: 'api', api: { baseUrl: 'https://llm.example.test/v1', model: 'm', contextBudgetTokens: 8_000 }, consent: true }),
    ).rejects.toThrow(/custom platform/);
    await reg.create({ name: 'Chat', platform: 'chatgpt', role: 'researcher', transport: 'api', api: { model: 'm', contextBudgetTokens: 8_000 }, consent: true });
    await expect(reg.update('s1', { platform: 'custom' })).rejects.toThrow(/custom platform/);
    await expect(reg.update('s1', { platform: 'custom', api: { baseUrl: 'https://llm.example.test/v1' }, consent: true })).rejects.toThrow(/custom platform/);
    const moved = await reg.update('s1', { platform: 'custom', api: { baseUrl: 'https://llm.example.test/v1', contextBudgetTokens: 0, contextBudgetChars: 20_000 }, consent: true });
    expect(moved.api).toMatchObject({ contextBudgetChars: 20_000 });
    expect(moved.api?.contextBudgetTokens).toBeUndefined();
  });
});

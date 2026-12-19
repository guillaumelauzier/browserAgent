import { describe, expect, it } from 'vitest';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { estimateRequestTokens, tokenEstimatorFor } from '../../src/research/tokens';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { DispatchOutcome, DispatchRequest, ResearchPlatform, ResearchPlatformAdapter, ResearchSession, SessionApiConfig } from '../../src/research/types';

/*
 * #133: the token budget is enforced by the dispatcher before anything
 * leaves, for every configured provider, at the exact boundary (n-1, n, n+1).
 * Synthetic sessions and prompts; the adapter is scripted, no network.
 */

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

class RecordingApi implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  readonly requests: DispatchRequest[] = [];
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(_s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    return { status: 'completed', text: 'Synthetic answer.', finishReason: 'stop' };
  }
}

const PROMPT = 'Survey the synthetic example subject.';

async function world(platform: ResearchPlatform, api: Partial<SessionApiConfig>) {
  const repo = new MemoryResearchRepository();
  const sessions = new SessionRegistry(new MemoryArea(), { newId: () => 's1' });
  const s = await sessions.create({
    name: 'Synthetic researcher',
    platform,
    role: 'researcher',
    transport: 'api',
    api: { model: 'example-model', ...(platform === 'custom' && { baseUrl: 'https://llm.example.test/v1' }), ...api },
    consent: true,
  });
  await repo.putProject({ id: 'p', title: 'Synthetic topic', question: 'What is known about the example subject?', coordinatorId: 'c', researcherIds: [s.id], sessionNames: {}, maxRounds: 1, autoDispatch: false, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 });
  const adapter = new RecordingApi();
  let t = 100;
  const d = new AssignmentDispatcher({ repo, sessions, adapters: { api: adapter, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0 }), now: () => ++t, newId: () => `id${++t}` });
  const send = async (prompt: string) => {
    await repo.putAssignment({ id: 'a1', projectId: 'p', runId: 'r1', sessionId: s.id, prompt, idempotencyKey: 'key-a1', state: 'pending', attempts: 0, updatedAt: ++t });
    return d.dispatch('a1');
  };
  return { adapter, send };
}

/** The exact request the dispatcher builds for PROMPT, captured with no budget. */
async function probe(platform: ResearchPlatform): Promise<DispatchRequest['messages']> {
  const { adapter, send } = await world(platform, {});
  await send(PROMPT);
  return adapter.requests[0]!.messages;
}

describe('token budget enforced by the dispatcher (#133)', () => {
  for (const platform of ['chatgpt', 'gemini', 'perplexity', 'grok', 'deepseek'] as const) {
    it(`${platform}: sends at n-1 and n estimated tokens, refuses n+1 before sending`, async () => {
      const est = tokenEstimatorFor(platform)!;
      const messages = await probe(platform);
      // Each appended non-ASCII character adds exactly one estimated token.
      const n = Math.max(500, estimateRequestTokens(messages, est) + 1);
      const pad = n - 1 - estimateRequestTokens(messages, est);
      const at = (delta: number) => PROMPT + 'é'.repeat(pad + delta);

      for (const [delta, expected] of [[0, n - 1], [1, n]] as const) {
        const { adapter, send } = await world(platform, { contextBudgetTokens: n });
        const a = await send(at(delta));
        expect(estimateRequestTokens(adapter.requests[0]!.messages, est)).toBe(expected);
        expect(a).toMatchObject({ state: 'completed', attempts: 1 });
        expect(adapter.requests[0]!.messages.at(-1)!.content).toBe(at(delta));
      }

      const { adapter, send } = await world(platform, { contextBudgetTokens: n });
      const a = await send(at(2));
      expect(adapter.requests).toHaveLength(0); // nothing left this machine
      expect(a).toMatchObject({ state: 'needs_user', attempts: 0, prompt: at(2), overflow: { source: 'budget', measuredTokens: n + 1, budgetTokens: n, tokenEstimator: est.family, messages: 2 } });
      expect(a.error).toMatch(/Not sent.*estimated .* tokens.*Nothing was shortened/);
    });
  }

  it('custom (no estimator): the character budget is the fallback at n-1, n and n+1', async () => {
    const messages = await probe('custom');
    const base = messages.reduce((k, m) => k + m.content.length, 0);
    const n = Math.max(1_000, base + 1);
    const pad = n - 1 - base;
    const at = (delta: number) => PROMPT + 'x'.repeat(pad + delta);
    for (const delta of [0, 1]) {
      const { adapter, send } = await world('custom', { contextBudgetChars: n });
      expect(await send(at(delta))).toMatchObject({ state: 'completed' });
      expect(adapter.requests).toHaveLength(1);
    }
    const { adapter, send } = await world('custom', { contextBudgetChars: n });
    const a = await send(at(2));
    expect(adapter.requests).toHaveLength(0);
    expect(a).toMatchObject({ state: 'needs_user', attempts: 0, overflow: { source: 'budget', measuredChars: n + 1, budgetChars: n } });
    expect(a.overflow?.measuredTokens).toBeUndefined();
  });
});

/**
 * #144 benchmark: how many model calls, prompt tokens and browser actions a
 * basic "inspect this page" task needs, with the synthetic Qwen3-style server
 * of tests/fixtures/qwen3InspectFixture.ts. Prints one BENCH line per
 * scenario. Uses only long-standing APIs, so it also runs on an earlier commit
 * for a before/after comparison. `npm run bench:inspect`. Not live
 * certification: the model is scripted.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import type { ModelProviderConfig } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { FIXTURE_URL, fixtureBrowser, qwen3Server } from '../fixtures/qwen3InspectFixture';

const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };

export async function runInspectScenario(instruction: string) {
  const server = qwen3Server();
  const browser = fixtureBrowser();
  let callsBeforeFirstAction: number | undefined;
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a) => {
      if (a.type !== 'snapshot' && callsBeforeFirstAction === undefined) callsBeforeFirstAction = server.stats.requests;
      return browser.execute(a);
    },
    getProvider: async () => new OpenAICompatibleProvider(cfg, undefined, server.fetchFn, 0, false),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'supervised' }),
    getTab: async () => ({ id: 1, url: FIXTURE_URL, title: 'Example Docs — Start', active: true, agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const t0 = performance.now();
  const started = await orch.start({ instruction, tabId: 1 });
  let task = started;
  for (let i = 0; i < 10; i++) {
    await orch.idle(task.id);
    task = await orch.get(task.id);
    if (task.status !== 'awaiting_plan_approval') break;
    await orch.approvePlan(task.id, true); // the owner approves every plan, as in the live run
  }
  return {
    instruction,
    status: task.status,
    planSteps: task.plan?.steps.length ?? 0,
    modelCalls: server.stats.requests,
    callsBeforeFirstAction: callsBeforeFirstAction ?? null,
    browserActions: browser.actions.map((a) => a.type),
    promptTokens: server.stats.promptTokens,
    completionTokens: server.stats.completionTokens,
    purposes: server.stats.purposes,
    wallMs: Math.round(performance.now() - t0),
  };
}

describe('#144 inspect-page benchmark (synthetic Qwen3)', () => {
  for (const instruction of ['Inspect this page', 'Inspect this page and list its headings, links and metadata', 'Find the support email on this page']) {
    it(instruction, async () => {
      const r = await runInspectScenario(instruction);
      process.stdout.write(`BENCH ${JSON.stringify(r)}\n`);
      // Named parts are formatted from the read with no model (#144); a summary or a search needs one call to write it.
      if (instruction.includes('list its headings')) expect(r.modelCalls).toBe(0);
      else expect(r.modelCalls).toBe(1);
      // The #144 claims this benchmark documents (they fail on the earlier commit, by design).
      expect(r.status).toBe('completed');
      expect(r.browserActions).not.toContain('click');
      if (instruction.startsWith('Inspect this page')) expect(r.callsBeforeFirstAction).toBe(0);
    });
  }
});

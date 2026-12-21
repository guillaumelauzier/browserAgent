/**
 * #245 through the orchestrator: one record per counted model request, from
 * the moment it is sent. A paused request is aborted (not failed), a request
 * lost with the background worker is settled as aborted on recovery, and the
 * running time of a run includes that run while it goes on. Fakes only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { checkPerfConsistency, summarizePerformance } from '../../src/agent/perf/performanceSummary';
import type { CompletionRequest, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { ok } from '../agent/helpers';

const URL0 = 'https://synthetic.example.test/';
const snapshot = (): PageSnapshot => ({ url: URL0, title: 'Synthetic', documentId: 'd', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [], truncated: 0, frames: [], headings: [] });

function orchestrator(repo: MemoryTaskRepository, model: ModelProvider, now: () => number, executionMode: 'supervised' | 'autonomous' = 'autonomous') {
  return new ExecutionOrchestrator({
    repo,
    now,
    executeAction: async (a): Promise<ActionResult> => (a.type === 'snapshot' ? ok(a, 'not_applicable', snapshot()) : ok(a, 'verified', { url: URL0 })),
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode }),
    getTab: async (id) => ({ id, windowId: 1, url: URL0, title: 'Synthetic', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
}

describe('#245 call records through the orchestrator', () => {
  it.each(['reject', 'stop'] as const)('preserves zero active time when a plan waits and the user chooses %s', async (decision) => {
    let now = 10_000;
    const repo = new MemoryTaskRepository();
    const orch = orchestrator(repo, { complete: async () => Promise.reject(new Error('unused')) }, () => now, 'supervised');
    const { id } = await orch.start({ instruction: 'List the headings on this page', tabId: 1 });
    await orch.idle(id);
    const waiting = await orch.get(id);
    expect(waiting.status).toBe('awaiting_plan_approval');
    now += 7_000;
    expect(summarizePerformance(waiting, now).timing).toMatchObject({ activeMs: 0, wallMs: 7_000, planApprovalMs: 7_000 });
    const stopped = decision === 'reject' ? await orch.approvePlan(id, false) : await orch.stop(id);
    expect(stopped.status).toBe('stopped');
    expect(summarizePerformance(stopped, now).timing).toMatchObject({ activeMs: 0, wallMs: 7_000, planApprovalMs: 7_000 });
  });

  it('the pending request has its record (in flight) and the running time includes the current run; a pause aborts it', async () => {
    let now = 10_000;
    const repo = new MemoryTaskRepository();
    let release: (() => void) | undefined;
    const sent = new Promise<void>((r) => (release = r));
    const model: ModelProvider = {
      complete: (req: CompletionRequest) =>
        new Promise((_, reject) => {
          now += 3_000;
          release!();
          req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    };
    const orch = orchestrator(repo, model, () => now);
    const t = await orch.start({ instruction: 'Fill in the synthetic form with plausible values and tell me what you did.', tabId: 1 });
    await sent;
    const pending = (await repo.get(t.id))!;
    expect(pending.metrics!.model.calls).toBe(1);
    expect(pending.metrics!.recent).toEqual([expect.objectContaining({ call: 1, outcome: 'in_flight', phase: 'planning' })]);
    expect(pending.runningSince).toBe(10_000);
    const s = summarizePerformance(pending, now);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.timing.activeMs).toBe(3_000);
    expect(s.attempts).toMatchObject({ requests: 1, inFlight: 1 });

    await orch.pause(t.id);
    await orch.idle(t.id);
    const paused = (await repo.get(t.id))!;
    expect(paused.status).toBe('paused');
    expect(paused.runningSince).toBeUndefined();
    expect(paused.metrics!.recent).toEqual([expect.objectContaining({ call: 1, outcome: 'aborted' })]);
    const s2 = summarizePerformance(paused, now);
    expect(checkPerfConsistency(s2)).toEqual([]);
    expect(s2.attempts).toMatchObject({ requests: 1, completed: 0, failed: 0, aborted: 1, inFlight: 0 });
  });

  it('a request lost with the background worker: recovery settles it as aborted and counts the run up to the last save', async () => {
    const repo = new MemoryTaskRepository();
    const lost: TaskRecord = {
      id: 'task_lost',
      instruction: 'Synthetic instruction',
      status: 'running',
      mode: 'autonomous',
      variables: {},
      completed: [],
      log: [],
      stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 2 },
      createdAt: 1_000,
      updatedAt: 9_000,
      activeMs: 500,
      runningSince: 2_000,
      metrics: {
        model: { calls: 2, retries: 0, totalMs: 3_000, maxMs: 3_000, promptTokens: 0, completionTokens: 0, failures: 0 },
        tools: { count: 0, totalMs: 0, maxMs: 0, failures: 0 },
        idleDecisions: 0,
        recent: [
          { at: 2_000, call: 1, purpose: 'interpreting and planning the instruction', ms: 3_000, phase: 'planning', outcome: 'ok' },
          { at: 6_000, call: 2, purpose: 'choosing decision 1 for step s1', ms: 0, phase: 'inference', outcome: 'in_flight' },
        ],
      },
    };
    await repo.put(lost);
    const orch = orchestrator(repo, { complete: async () => Promise.reject(new Error('unused')) }, () => 50_000);
    expect(await orch.recover()).toEqual(['task_lost']);
    const t = (await repo.get('task_lost'))!;
    expect(t.status).toBe('paused');
    expect(t.runningSince).toBeUndefined();
    expect(t.activeMs).toBe(500 + 7_000);
    expect(t.metrics!.recent[1]).toMatchObject({ outcome: 'aborted', error: 'INTERRUPTED', ms: 3_000 });
    const s = summarizePerformance(t, 50_000);
    expect(s.attempts).toMatchObject({ requests: 2, completed: 1, aborted: 1, inFlight: 0 });
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(t.metrics!.model).toMatchObject({ calls: 2, failures: 1, totalMs: 6_000 });
  });
});

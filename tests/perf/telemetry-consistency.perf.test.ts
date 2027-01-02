/**
 * #245 performance telemetry regression benchmark: `npm run bench:telemetry`.
 *
 * SYNTHETIC. Fake model providers with controlled durations on a virtual
 * clock, a fake browser, Linux container. Nothing here is a live Ollama,
 * Chrome or Apple Silicon measurement; the owner's live figures (Qwen3:8b,
 * 22.53 s reported task time, 38.30 s model time, 4 calls next to 3 records)
 * stay in issue #245 and docs/PERFORMANCE.md, apart from these.
 *
 * A. Owner shape: 3 completed requests, 1 failed request retried (with one
 *    provider resend), and two requests in flight at once, so the sum of
 *    request durations exceeds wall-clock time. Recorded through the call
 *    ledger the orchestrator uses (the orchestrator itself never overlaps a
 *    task's requests, so the overlap is driven here directly).
 * B. Sequential task through the real orchestrator: combined planning, a
 *    decision that hits the reasoning budget (retried without reasoning), a
 *    correction round (no tool called), the summary; supervised, so the plan
 *    approval wait separates wall-clock from running time. The stored record
 *    is read while the summary request is in flight, as the side panel reads
 *    it: before #245 that state showed one more call than records and a task
 *    time without the current run (the owner's report).
 * C. Deterministic task (compiled, no model): model time 0, browser time > 0.
 *
 * Every number is asserted to its exact attribution and every invariant of
 * checkPerfConsistency holds. The rows are printed for the PR description.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { appendCallRecord, settleCallRecord } from '../../src/agent/perf/callLedger';
import { checkPerfConsistency, summarizePerformance, type PerformanceSummary } from '../../src/agent/perf/performanceSummary';
import { recordCallPerf } from '../../src/agent/perf/taskPerf';
import { performanceReport } from '../../src/ui/components/agent/performanceReport';
import { AgentError } from '../../src/shared/types/results';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import type { CompletionRequest, CompletionResponse, ModelCallRecord, ModelProvider, RequestPhase, TaskMetrics, TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const rows: Record<string, unknown>[] = [];
const START = 'https://synthetic.example.test/list';

/** The figures a row reports (seconds, two decimals). */
function row(scenario: string, s: PerformanceSummary) {
  const sec = (ms: number) => Math.round(ms / 10) / 100;
  const t = s.timing;
  const a = s.attempts;
  return {
    scenario,
    synthetic: true,
    wallS: sec(t.wallMs),
    runningS: sec(t.activeMs),
    modelCumulativeS: sec(t.modelCumulativeMs),
    modelInFlightS: sec(t.modelWindowMs),
    peakConcurrency: t.peakConcurrency,
    meanConcurrency: t.meanConcurrency !== undefined ? Math.round(t.meanConcurrency * 100) / 100 : null,
    planningS: sec(t.planningMs),
    inferenceS: sec(t.inferenceMs + t.answerMs),
    browserS: sec(t.browserMs),
    retryRequestS: t.retryRequestMs !== undefined ? sec(t.retryRequestMs) : null,
    otherS: sec(t.unattributedMs),
    generationS: s.generation ? sec(s.generation.ms) : null,
    promptProcessingS: s.promptEvalMs !== undefined ? sec(s.promptEvalMs) : null,
    requests: a.requests,
    completed: a.completed,
    failed: a.failed,
    aborted: a.aborted,
    inFlight: a.inFlight,
    retried: a.retried,
    providerResends: a.providerResends,
    records: a.recordsListed,
    violations: checkPerfConsistency(s).map((v) => v.code),
  };
}

const metrics = (): TaskMetrics => ({ model: { calls: 0, retries: 0, totalMs: 0, maxMs: 0, promptTokens: 0, completionTokens: 0, failures: 0 }, tools: { count: 0, totalMs: 0, maxMs: 0, failures: 0 }, idleDecisions: 0, recent: [] });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('#245 telemetry consistency benchmark (synthetic)', () => {
  it('A. owner shape: 3 completed, 1 failed and retried (1 provider resend), overlapping requests: model time > wall time, explained by concurrency', async () => {
    // Virtual times in ms are given per request; real timers (scaled 1:100) only make the two requests overlap for real.
    const m = metrics();
    const task = { id: 't', status: 'running', createdAt: 0, updatedAt: 0, stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, metrics: m } as unknown as TaskRecord;
    // What ExecutionOrchestrator.instrument does per request (#245): count and record together, settle in place.
    let n = 0;
    const request = async (phase: RequestPhase, at: number, ms: number, opts: { fail?: boolean; retryOf?: ModelCallRecord['retryOf']; resends?: number; evalMs?: number; promptEvalMs?: number; out?: number } = {}) => {
      const call = ++n;
      m.model.calls++;
      if (opts.retryOf) m.model.retries++;
      appendCallRecord(m, { at, call, purpose: phase, ms: 0, phase, outcome: 'in_flight', ...(opts.retryOf && { retryOf: opts.retryOf }) });
      await sleep(ms / 100);
      m.model.totalMs += ms;
      const st = (m.stages ??= { planningMs: 0, inferenceMs: 0, browserMs: 0 });
      if (phase === 'planning') st.planningMs += ms;
      else st.inferenceMs += ms;
      const base: ModelCallRecord = { at, call, purpose: phase, ms, phase, ...(opts.retryOf && { retryOf: opts.retryOf }), ...(opts.resends && { resends: opts.resends }) };
      if (opts.fail) {
        m.model.failures++;
        settleCallRecord(m, call, { ...base, outcome: 'timeout', error: 'MODEL_ERROR', limit: 'total' });
        return;
      }
      const res: CompletionResponse = { message: { role: 'assistant', content: 'x' }, finishReason: 'stop', serverMetrics: { source: 'ollama', promptTokens: 1000, outputTokens: opts.out ?? 100, promptEvalMs: opts.promptEvalMs ?? 1000, evalMs: opts.evalMs ?? 4000, loadMs: 29 } };
      settleCallRecord(m, call, { ...base, outcome: 'ok', ...recordCallPerf(m, res, ms) });
    };
    // Planning 0–8 s; a decision fails at 14 s after one provider resend; its retry 14–20 s; the summary 16–24 s overlaps it.
    await request('planning', 0, 8_000, { evalMs: 5_000, out: 120 });
    await request('inference', 8_000, 6_000, { fail: true, resends: 1 });
    await Promise.all([request('inference', 14_000, 6_000, { retryOf: 'reasoning_budget', evalMs: 4_000, out: 100 }), sleep(20).then(() => request('answer', 16_000, 8_000, { evalMs: 6_000, out: 150 }))]);
    m.tools = { count: 1, totalMs: 500, maxMs: 500, failures: 0 };
    m.stages!.browserMs = 500;
    task.status = 'completed';
    task.createdAt = 0;
    task.updatedAt = 25_000;
    task.activeMs = 25_000;
    task.stats.modelCalls = m.model.calls;
    const s = summarizePerformance(task, 25_000);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.attempts).toEqual({ requests: 4, completed: 3, failed: 1, aborted: 0, inFlight: 0, retried: 1, providerResends: 1, sent: 5, recordsListed: 4 });
    expect(s.modelCalls).toBe(s.attempts.requests);
    expect(s.retries).toBe(2);
    expect(s.timing).toMatchObject({ wallMs: 25_000, activeMs: 25_000, modelCumulativeMs: 28_000, modelSettledMs: 28_000, modelWindowMs: 24_000, peakConcurrency: 2, planningMs: 8_000, inferenceMs: 12_000, answerMs: 8_000, retryRequestMs: 6_000, browserMs: 500, unattributedMs: 500 });
    expect(s.timing.meanConcurrency).toBeCloseTo(28_000 / 24_000, 6);
    expect(s.timing.modelCumulativeMs).toBeGreaterThan(s.timing.wallMs);
    // Server time stays inside the requests it belongs to.
    expect(s.generation).toEqual({ ms: 15_000, basis: 'server' });
    expect(s.promptEvalMs).toBe(3_000);
    expect(s.tokensPerSecond?.value).toBeCloseTo((370 * 1000) / 15_000, 6);
    const report = performanceReport(s, new Date('2026-01-01T00:00:00Z'));
    expect(report).toContain('Model time (sum of requests, may exceed wall time when requests overlap): 28.00 s over 4 request(s)');
    expect(report).toContain('Model concurrency (sum ÷ time in flight): peak 2, mean 1.17');
    expect(report).toContain('Consistency: consistent');
    rows.push(row('A owner shape (overlap, failed+retried)', s));
  });

  it('A′. the owner report itself (4 calls, 3 records, 38.30 s model time in 22.53 s, no overlap) breaks the invariants', () => {
    const m = metrics();
    m.model = { calls: 4, retries: 2, totalMs: 38_300, maxMs: 15_000, promptTokens: 4_563, completionTokens: 752, failures: 0 };
    m.recent = [
      { at: 0, purpose: 'p', ms: 12_000, phase: 'planning', outcome: 'ok', evalMs: 9_000 },
      { at: 12_000, purpose: 'p', ms: 11_300, phase: 'inference', outcome: 'retry', evalMs: 9_000 },
      { at: 23_300, purpose: 'p', ms: 15_000, phase: 'answer', outcome: 'ok', evalMs: 12_950 },
    ];
    const s = summarizePerformance({ metrics: m, stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 4 }, activeMs: 22_530, createdAt: 0, updatedAt: 22_530, status: 'completed' } as TaskRecord, 22_530);
    const codes = checkPerfConsistency(s).map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(['calls_vs_records', 'retries_vs_records', 'concurrency_unexplained', 'model_window_exceeds_running_time']));
    expect(performanceReport(s, new Date('2026-01-01T00:00:00Z'))).toContain('Consistency: WARNING');
    rows.push({ ...row("A′ owner's live report, replayed (legacy records)", s), note: 'live figures re-entered as records, not a new measurement' });
  });

  it('B. sequential task through the orchestrator: plan approval wait, reasoning-budget retry, correction round; read mid-request like the panel', async () => {
    let now = 1_000_000;
    const clock = () => now;
    const checkpoints = new Set<number>();
    const repo = new class extends MemoryTaskRepository {
      override async put(task: TaskRecord) {
        const call = task.stage?.call;
        if (call !== undefined && !checkpoints.has(call)) {
          checkpoints.add(call);
          now += 250; // task checkpoint before the request can start
        }
        await super.put(task);
      }
    }();
    const deletes = Array.from({ length: 3 }, (_, i) => el({ ref: `e${i + 2}`, role: 'button', name: 'Delete', tag: 'button' }));
    const snapshot = (): PageSnapshot => ({ url: START, title: 'Synthetic list', documentId: 'd', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: deletes, truncated: 0, frames: [], headings: [] });
    const midFlight: { stored?: TaskRecord; at?: number } = {};
    let decisions = 0;
    const tool = (name: string, args: Record<string, unknown>): CompletionResponse => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] } });
    const metricsOf = (ms: number, out: number) => ({ usage: { inputTokens: 1_000, outputTokens: out }, serverMetrics: { source: 'ollama' as const, promptTokens: 1_000, outputTokens: out, promptEvalMs: Math.round(ms * 0.2), evalMs: Math.round(ms * 0.7), loadMs: 29 } });
    const model: ModelProvider = {
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        const names = (req.tools ?? []).map((t) => t.name);
        if (names.includes('submit_task_and_plan')) {
          now += 6_000;
          return { ...tool('submit_task_and_plan', { goal: 'Count the Delete buttons', inputs: {}, constraints: [], success_criteria: ['counted'], steps: [{ id: 's1', kind: 'subgoal', description: 'Count the Delete buttons on the page' }] }), ...metricsOf(6_000, 200) };
        }
        if (names.length) {
          decisions++;
          if (decisions === 1) {
            now += 5_000;
            throw new AgentError('MODEL_ERROR', 'reasoning budget', true, { reason: 'reasoning_budget', timeout: { limit: 'reasoning_budget', limitMs: 5_000, elapsedMs: 5_000, streamed: true, reasoningChars: 6_000, contentChars: 0, toolCallChars: 0 } });
          }
          if (decisions === 2) {
            now += 3_000;
            return { finishReason: 'stop', message: { role: 'assistant', content: 'There are 3 Delete buttons.' }, ...metricsOf(3_000, 40) };
          }
          now += 2_000;
          return { ...tool('step_done', { evidence: 'Three Delete buttons in the snapshot.' }), ...metricsOf(2_000, 30) };
        }
        // The summary: the panel reads the stored task halfway through it.
        now += 2_000;
        midFlight.at = now;
        midFlight.stored = structuredClone(await repo.get(midFlightId!));
        now += 2_000;
        return { finishReason: 'stop', message: { role: 'assistant', content: 'There are 3 Delete buttons.' }, ...metricsOf(4_000, 60) };
      },
    };
    let midFlightId: string | undefined;
    const orch = new ExecutionOrchestrator({
      repo,
      now: clock,
      executeAction: async (a): Promise<ActionResult> => {
        if (a.type === 'snapshot') {
          now += 40;
          return ok(a, 'not_applicable', snapshot());
        }
        now += 100;
        return ok(a, 'verified', { url: START });
      },
      getProvider: async () => model,
      getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'supervised' }),
      getTab: async (id) => ({ id, windowId: 1, url: START, title: 'Synthetic list', active: true, status: 'complete', agentControlled: false }) as never,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
      fewerPlanningCalls: true,
    });
    const started = await orch.start({ instruction: 'How many Delete buttons are on this page?', tabId: 1 });
    midFlightId = started.id;
    await orch.idle(started.id);
    const waiting = await orch.get(started.id);
    expect(waiting.status).toBe('awaiting_plan_approval');
    now += 7_000; // the owner reads the plan
    await orch.approvePlan(started.id, true);
    await orch.idle(started.id);
    const done = await orch.get(started.id);
    expect(done.status).toBe('completed');

    // Mid-request, as the panel saw it: one record per counted request (the pending one in flight), running time with the current run.
    const mid = midFlight.stored!;
    expect(mid.metrics!.model.calls).toBe(mid.metrics!.recent.length);
    expect(mid.metrics!.recent.at(-1)).toMatchObject({ outcome: 'in_flight', phase: 'answer' });
    // The inputs the summary used before #245: task time without the current run, model time with it.
    expect(mid.activeMs!).toBeLessThan(mid.metrics!.model.totalMs);
    const sMid = summarizePerformance(mid, midFlight.at!);
    expect(checkPerfConsistency(sMid)).toEqual([]);
    expect(sMid.attempts).toMatchObject({ requests: 5, inFlight: 1 });
    expect(sMid.timing.activeMs).toBeGreaterThanOrEqual(sMid.timing.modelWindowMs);
    rows.push({ ...row('B′ sequential, read during the summary request', sMid), legacyTaskTimeS: mid.activeMs! / 1000, legacyModelTimeS: mid.metrics!.model.totalMs / 1000, legacyCountedCalls: mid.metrics!.model.calls, legacySettledRecords: mid.metrics!.recent.filter((r) => r.outcome !== 'in_flight').length });

    const s = summarizePerformance(done, now);
    expect(checkPerfConsistency(s)).toEqual([]);
    // plan (ok) · decision 1 (failed: reasoning budget) · its retry without reasoning (ok, no tool) · correction (ok) · summary (ok)
    expect(done.metrics!.recent.map((r) => [r.call, r.phase, r.outcome, r.retryOf ?? '-'])).toEqual([
      [1, 'planning', 'ok', '-'],
      [2, 'inference', 'timeout', '-'],
      [3, 'inference', 'ok', 'reasoning_budget'],
      [4, 'inference', 'ok', 'correction'],
      [5, 'answer', 'ok', '-'],
    ]);
    expect(s.attempts).toEqual({ requests: 5, completed: 4, failed: 1, aborted: 0, inFlight: 0, retried: 2, providerResends: 0, sent: 5, recordsListed: 5 });
    expect(s.timing).toMatchObject({ modelCumulativeMs: 20_000, modelWindowMs: 20_000, peakConcurrency: 1, meanConcurrency: 1, planningMs: 6_000, inferenceMs: 10_000, answerMs: 4_000 });
    // Wall-clock includes the 7 s plan approval wait; running time does not.
    expect(s.timing.wallMs - s.timing.activeMs).toBe(7_000);
    expect(s.timing.modelCumulativeMs).toBeLessThanOrEqual(s.timing.activeMs);
    expect(s.timing.activeMs).toBe(s.timing.modelWindowMs + s.timing.browserMs + s.timing.unattributedMs);
    expect(checkpoints.size).toBe(5);
    expect(s.timing.unattributedMs).toBeGreaterThanOrEqual(1_250);
    // Server time: 70 % generation, 20 % prompt processing of each answered request (16 s answered).
    expect(s.generation).toEqual({ ms: 0.7 * 15_000, basis: 'server' });
    expect(s.promptEvalMs).toBe(0.2 * 15_000);
    rows.push(row('B sequential via orchestrator (budget retry + correction)', s));
  });

  it('C. deterministic task (compiled, no model): model time 0, browser time > 0, no contradiction', async () => {
    let now = 5_000_000;
    let deletes = 0;
    const page = (): PageSnapshot => ({
      url: START,
      title: 'Add/remove',
      documentId: 'd',
      viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
      elements: [el({ ref: 'e2', role: 'button', name: 'Add Element', tag: 'button' }), ...Array.from({ length: deletes }, (_, i) => el({ ref: `e${10 + i}`, role: 'button', name: 'Delete', tag: 'button' }))],
      truncated: 0,
      frames: [],
      headings: [],
    });
    let modelCalls = 0;
    const orch = new ExecutionOrchestrator({
      repo: new MemoryTaskRepository(),
      now: () => now,
      executeAction: async (a): Promise<ActionResult> => {
        if (a.type === 'snapshot') {
          now += 30;
          return ok(a, 'not_applicable', page());
        }
        now += 120;
        if (a.type === 'click' && a.target.ref === 'e2') deletes++;
        return ok(a, 'verified', { url: START });
      },
      getProvider: async () => ({
        complete: async () => {
          modelCalls++;
          throw new Error('no model call expected');
        },
      }),
      getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
      getTab: async (id) => ({ id, windowId: 1, url: START, title: 'Add/remove', active: true, status: 'complete', agentControlled: false }) as never,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
    });
    const started = await orch.start({ instruction: 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.', tabId: 1 });
    await orch.idle(started.id);
    const t = await orch.get(started.id);
    expect(t.status).toBe('completed');
    expect(modelCalls).toBe(0);
    const s = summarizePerformance(t, now);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.modelCalls).toBe(0);
    expect(s.attempts.requests).toBe(0);
    expect(s.timing).toMatchObject({ modelCumulativeMs: 0, modelWindowMs: 0, peakConcurrency: 0, planningMs: 0, inferenceMs: 0, answerMs: 0 });
    expect(s.timing.meanConcurrency).toBeUndefined();
    expect(s.browserActions).toBe(1);
    // All virtual time in this task was spent on the click or its snapshot evidence.
    expect(s.timing.browserMs).toBeGreaterThan(120);
    expect(s.timing.browserMs).toBe(s.timing.activeMs);
    expect(s.retries).toBe(0);
    rows.push(row('C deterministic (0 model calls)', s));
  });

  it('prints the rows', () => {
    console.log('\n#245 telemetry consistency (SYNTHETIC: fake providers, virtual clock; not live)\n' + rows.map((r) => JSON.stringify(r)).join('\n'));
    expect(rows.length).toBe(5);
  });
});

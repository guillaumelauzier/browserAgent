/**
 * #245: model call records as the source of every count and duration, the
 * timing definitions (wall-clock, running, cumulative request time, time in
 * flight, concurrency) and the consistency invariants. Also pins that the new
 * figures reach neither the copyable report nor the diagnostics export with
 * any private content. Synthetic figures only.
 */
import { describe, expect, it } from 'vitest';
import { abortLostCalls, appendCallRecord, callTotals, foldCalls, outcomeClass, settleCallRecord } from '../../src/agent/perf/callLedger';
import { checkPerfConsistency, runningTime, summarizePerformance, wallTime } from '../../src/agent/perf/performanceSummary';
import { performanceLines, performanceReport } from '../../src/ui/components/agent/performanceReport';
import { buildDiagnostics } from '../../src/background/diagnostics';
import type { ModelCallRecord, TaskMetrics, TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { findPrivateLeaks } from '../../src/shared/privacy/redaction';
import { CANARIES, CANARY_ID } from '../privacyCanaries';

const metrics = (): TaskMetrics => ({ model: { calls: 0, retries: 0, totalMs: 0, maxMs: 0, promptTokens: 0, completionTokens: 0, failures: 0 }, tools: { count: 0, totalMs: 0, maxMs: 0, failures: 0 }, idleDecisions: 0, recent: [] });
const rec = (call: number, at: number, ms: number, extra: Partial<ModelCallRecord> = {}): ModelCallRecord => ({ at, call, purpose: 'p', ms, phase: 'inference', outcome: 'ok', ...extra });
const taskOf = (m: TaskMetrics | undefined, extra: Partial<TaskRecord> = {}) =>
  ({ id: 't', status: 'completed', metrics: m, stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: m?.model.calls ?? 0 }, createdAt: 0, updatedAt: 10_000, activeMs: 10_000, ...extra }) as TaskRecord;
/** Counters kept the way ExecutionOrchestrator keeps them, from a list of settled records. */
function countersFrom(m: TaskMetrics): TaskMetrics {
  m.model.calls = m.recent.length;
  m.model.retries = m.recent.filter((r) => r.retryOf).length;
  m.model.failures = m.recent.filter((r) => outcomeClass(r) === 'failed' || outcomeClass(r) === 'aborted').length;
  m.model.totalMs = m.recent.filter((r) => r.outcome !== 'in_flight').reduce((n, r) => n + r.ms, 0);
  return m;
}

describe('call ledger', () => {
  it('folds counts, phase sums, time in flight and peak concurrency from records', () => {
    const f = foldCalls(
      [
        rec(1, 0, 4_000, { phase: 'planning' }),
        rec(2, 4_000, 3_000, { outcome: 'timeout', error: 'MODEL_ERROR', resends: 2 }),
        rec(3, 7_000, 3_000, { retryOf: 'reasoning_budget' }),
        rec(4, 8_000, 4_000, { phase: 'answer' }),
        rec(5, 9_000, 500, { outcome: 'aborted', error: 'MODEL_ERROR' }),
        rec(6, 11_000, 0, { outcome: 'in_flight' }),
      ],
      13_000,
    );
    expect(f).toMatchObject({ requests: 6, completed: 3, failed: 1, aborted: 1, inFlight: 1, retried: 1, resends: 2, planningMs: 4_000, answerMs: 4_000 });
    // in flight: 13 000 − 11 000 = 2 000
    expect(f.cumulativeMs).toBe(4_000 + 3_000 + 3_000 + 4_000 + 500 + 2_000);
    expect(f.settledMs).toBe(14_500);
    // union: 0–12 000 and 11 000–13 000 → 13 000; peak: calls 3, 4 and 5 at 9 000
    expect(f.windowMs).toBe(13_000);
    expect(f.peakConcurrency).toBe(3);
  });

  it('back-to-back requests are not concurrent', () => {
    expect(foldCalls([rec(1, 0, 1_000), rec(2, 1_000, 1_000)], 0)).toMatchObject({ windowMs: 2_000, peakConcurrency: 1 });
  });

  it('drops the oldest settled records into `evicted` without changing a total; never drops one in flight', () => {
    const m = metrics();
    appendCallRecord(m, rec(1, 0, 0, { outcome: 'in_flight' }), 3);
    for (let i = 2; i <= 9; i++) appendCallRecord(m, rec(i, (i - 1) * 1_000, 1_000, i % 3 === 0 ? { retryOf: 'correction' } : {}), 3);
    expect(m.recent.map((r) => r.call)).toEqual([1, 8, 9]);
    expect(settleCallRecord(m, 1, rec(1, 0, 500))).toBe(true);
    const t = callTotals(m, 99_999);
    expect(t).toMatchObject({ requests: 9, completed: 9, retried: 3, cumulativeMs: 8_500, settledMs: 8_500, windowMs: 8_500, peakConcurrency: 1 });
  });

  it('a request lost with the background worker is settled as aborted, up to the last save', () => {
    const m = metrics();
    m.recent = [rec(1, 0, 2_000), rec(2, 2_000, 0, { outcome: 'in_flight' })];
    m.model = { ...m.model, calls: 2, totalMs: 2_000 };
    expect(abortLostCalls(m, 5_000)).toBe(1);
    expect(m.model).toMatchObject({ failures: 1, totalMs: 5_000 });
    expect(m.recent[1]).toMatchObject({ outcome: 'aborted', error: 'INTERRUPTED', ms: 3_000 });
  });
});

describe('timing definitions', () => {
  it('running time includes the current run; wall-clock runs from creation to the end (to now while unfinished)', () => {
    const base = { stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 1_000, updatedAt: 5_000, activeMs: 2_000 } as TaskRecord;
    expect(runningTime({ ...base, runningSince: 8_000 }, 9_500)).toBe(3_500);
    expect(runningTime(base, 9_500)).toBe(2_000);
    expect(wallTime({ ...base, status: 'running' }, 9_500)).toBe(8_500);
    expect(wallTime({ ...base, status: 'completed' }, 9_500)).toBe(4_000);
  });

  it('a sequential task: model time ≤ running time, concurrency 1, every second attributed once', () => {
    const m = metrics();
    m.recent = [rec(1, 0, 3_000, { phase: 'planning' }), rec(2, 3_500, 2_000), rec(3, 6_000, 1_000, { phase: 'answer' })];
    countersFrom(m);
    m.stages = { planningMs: 3_000, inferenceMs: 3_000, browserMs: 1_500 };
    m.tools = { count: 2, totalMs: 1_500, maxMs: 1_000, failures: 0 };
    const s = summarizePerformance(taskOf(m, { activeMs: 8_000, updatedAt: 9_000 }), 9_000);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.timing).toMatchObject({ wallMs: 9_000, activeMs: 8_000, modelCumulativeMs: 6_000, modelWindowMs: 6_000, peakConcurrency: 1, meanConcurrency: 1, browserMs: 1_500, unattributedMs: 500 });
  });

  it('wall-clock time = running + plan approval + other waits (#245)', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 1_000)], planApprovalMs: 2_000 }));
    const s = summarizePerformance(taskOf(m, { activeMs: 3_000, updatedAt: 9_000 }), 9_000);
    expect(s.timing).toMatchObject({ wallMs: 9_000, activeMs: 3_000, planApprovalMs: 2_000, otherWaitMs: 4_000 });
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(performanceLines(s).find(([, , id]) => id === 'other-wait-time')).toEqual(['Other waits (between runs: paused, waiting for a reply, queued)', '4.00 s', 'other-wait-time']);
    m.planApprovalMs = 7_000;
    expect(checkPerfConsistency(summarizePerformance(taskOf(m, { activeMs: 3_000, updatedAt: 9_000 }), 9_000)).map((v) => v.code)).toEqual(['waits_exceed_wall_time']);
  });

  it('labels say what each figure measures; ids stay stable for the panel', () => {
    const m = metrics();
    m.recent = [rec(1, 0, 1_000)];
    countersFrom(m);
    const lines = performanceLines(summarizePerformance(taskOf(m), 10_000));
    const byId = Object.fromEntries(lines.map(([label, value, id]) => [id, `${label}: ${value}`]));
    expect(byId['wall-clock-time']).toBe('Wall-clock time (created to finished, waits included): 10.00 s');
    expect(byId['total-task-time']).toBe('Running time (between-run waits excluded): 10.00 s');
    expect(byId['model-time-requests']).toBe('Model time (sum of requests, may exceed wall time when requests overlap): 1.00 s over 1 request(s)');
    expect(byId['model-calls']).toBe('Model requests (one record each): 1: 1 completed, 0 failed, 0 aborted');
    expect(byId.consistency).toMatch(/^Consistency: consistent/);
  });
});

describe('checkPerfConsistency', () => {
  const codes = (t: TaskRecord, now = 10_000) => checkPerfConsistency(summarizePerformance(t, now)).map((v) => v.code);

  it('a counted request with no record (the owner report: 4 calls, 3 records)', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 1_000), rec(2, 1_000, 1_000), rec(3, 2_000, 1_000)] }));
    m.model.calls = 4;
    expect(codes(taskOf(m))).toContain('calls_vs_records');
  });

  it('model time above running time with no overlap (the owner report: 38.30 s in 22.53 s)', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 20_000), rec(2, 20_000, 18_300)] }));
    expect(codes(taskOf(m, { activeMs: 22_530, updatedAt: 22_530 }), 22_530)).toEqual(expect.arrayContaining(['concurrency_unexplained', 'model_window_exceeds_running_time']));
  });

  it('model time above running time explained by overlapping requests', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 8_000), rec(2, 1_000, 8_000)] }));
    const s = summarizePerformance(taskOf(m), 10_000);
    expect(s.timing.modelCumulativeMs).toBeGreaterThan(s.timing.activeMs - 2_000);
    expect(checkPerfConsistency(s)).toEqual([]);
    const m2 = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 8_000), rec(2, 1_000, 8_000)] }));
    const s2 = summarizePerformance(taskOf(m2, { activeMs: 9_000, updatedAt: 9_000 }), 9_000);
    expect(s2.timing.modelCumulativeMs).toBeGreaterThan(s2.timing.activeMs);
    expect(checkPerfConsistency(s2)).toEqual([]);
    expect(s2.timing).toMatchObject({ peakConcurrency: 2, modelWindowMs: 9_000 });
  });

  it('counter drift: retries, failures, model time and phase time against the records', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 1_000, { phase: 'planning' }), rec(2, 1_000, 1_000, { outcome: 'error', error: 'MODEL_ERROR' })] }));
    m.model.retries = 1;
    m.model.failures = 0;
    m.model.totalMs = 5_000;
    m.stages = { planningMs: 0, inferenceMs: 2_000, browserMs: 0 };
    expect(codes(taskOf(m))).toEqual(expect.arrayContaining(['retries_vs_records', 'failures_vs_records', 'model_time_vs_records', 'phase_time_vs_records']));
  });

  it('server time above request time; browser and running time above their bounds', () => {
    const m = countersFrom(Object.assign(metrics(), { recent: [rec(1, 0, 1_000)] }));
    m.perf = { reportedCalls: 1, estimatedCalls: 0, estimatedPromptTokens: 0, estimatedOutputTokens: 0, cacheReportedPromptTokens: 0, cachedTokens: 0, promptEvalMs: 500, promptEvalCalls: 1, evalMs: 3_000, evalTokens: 10, clientGenMs: 0, clientGenTokens: 0, loadMs: 0, loadCalls: 0, ttftMs: [], timeouts: 0, providerRetries: 0 };
    m.tools = { count: 1, totalMs: 20_000, maxMs: 20_000, failures: 0 };
    expect(codes(taskOf(m, { status: 'completed', activeMs: 12_000, updatedAt: 10_000 }))).toEqual(expect.arrayContaining(['server_time_exceeds_request_time', 'browser_exceeds_running_time', 'running_exceeds_wall_time']));
  });

  it('a request in flight is counted and recorded: no contradiction while waiting', () => {
    const m = metrics();
    m.recent = [rec(1, 0, 2_000), rec(2, 2_500, 0, { outcome: 'in_flight' })];
    m.model.calls = 2;
    m.model.totalMs = 2_000;
    const s = summarizePerformance(taskOf(m, { status: 'running', activeMs: 0, runningSince: 0, updatedAt: 2_500 }), 6_000);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.attempts).toMatchObject({ requests: 2, inFlight: 1 });
    expect(s.timing).toMatchObject({ activeMs: 6_000, modelCumulativeMs: 5_500, modelSettledMs: 2_000 });
  });

  it('no model call: zero model figures and no contradiction', () => {
    const m = metrics();
    m.tools = { count: 1, totalMs: 120, maxMs: 120, failures: 0 };
    m.stages = { planningMs: 0, inferenceMs: 0, browserMs: 120 };
    const s = summarizePerformance(taskOf(m, { activeMs: 300, updatedAt: 300 }), 300);
    expect(checkPerfConsistency(s)).toEqual([]);
    expect(s.timing).toMatchObject({ modelCumulativeMs: 0, modelWindowMs: 0, peakConcurrency: 0, browserMs: 120 });
    expect(s.timing.meanConcurrency).toBeUndefined();
  });
});

describe('privacy of the new figures (#245)', () => {
  const all = [...Object.values(CANARIES), CANARY_ID, 'CANARY-Page-Title-Ada', 'canary.owner@example.test', 'CANARY-typed-value-4417'].join(' ');
  const page = 'https://private.example.test/inbox/CANARY-path?token=CANARY-query';
  function canaryTask(): TaskRecord {
    const m = metrics();
    m.recent = [
      rec(1, 0, 3_000, { phase: 'planning', purpose: all, model: all, routeRationale: all, finish: all, retryOf: 'correction', resends: 1 }),
      rec(2, 3_000, 1_000, { purpose: `choosing ${page}`, outcome: 'timeout', error: 'MODEL_ERROR', limit: 'total' }),
      rec(3, 4_000, 0, { purpose: all, outcome: 'in_flight' }),
    ];
    countersFrom(m);
    m.routing = { kind: 'router', model: all, rationale: all };
    return {
      ...taskOf(m, { status: 'running', runningSince: 0, activeMs: 0, updatedAt: 4_000 }),
      instruction: `Type ${all} into ${page}`,
      mode: 'supervised',
      variables: { typed: all, __page: { url: page, text: all } },
      completed: [],
      currentUrl: page,
      summary: all,
      log: [{ at: 1, kind: 'info', text: all }],
      // The scope reason is decideScope's fixed text (exported as it is, quotes removed: not part of #245).
      scope: { mode: 'act', reason: 'The instruction asks for a change, a navigation or another site.', origin: { url: page, title: all } },
    } as TaskRecord;
  }

  it('the copyable report: numbers, fixed labels and codes only', () => {
    const report = performanceReport(summarizePerformance(canaryTask(), 5_000), new Date('2026-01-01T00:00:00Z'));
    expect(report).toContain('Model requests (one record each): 3: 1 completed, 1 failed, 0 aborted, 1 in flight');
    for (const c of [...all.split(' '), page, 'private.example.test', 'CANARY-path', 'CANARY-query']) expect(report).not.toContain(c);
  });

  it('the diagnostics export: the perf block and call records carry no page text, prompt, URL, input value or element name', async () => {
    const f = await buildDiagnostics({
      build: { version: '0.1.0', commit: 'abc123def456', dirty: false, buildDate: '2026-12-19T00:00:00Z', dateSource: 'commit' },
      now: () => 5_000,
      getSettings: async () => DEFAULT_SETTINGS,
      providerStatus: async () => ({ configured: true, kind: 'ollama', model: 'qwen3:8b', localOnly: true, status: 'ready', problems: [] }) as never,
      listTasks: async () => [canaryTask()],
      recentLogs: () => [],
    });
    const data = JSON.parse(f.json) as { tasks: { perf: Record<string, unknown>; metrics: { recent: Record<string, unknown>[] } }[] };
    const t = data.tasks[0]!;
    expect(t.perf).toMatchObject({ attempts: { requests: 3, completed: 1, failed: 1, inFlight: 1, retried: 1, providerResends: 1 }, timing: { activeMs: 5_000, modelCumulativeMs: 5_000, peakConcurrency: 1 }, violations: [] });
    expect(t.metrics.recent[0]).toEqual({ at: 0, ms: 3_000, call: 1, phase: 'planning', outcome: 'ok', retryOf: 'correction', resends: 1 });
    // Every value of the perf block is a number or a fixed code.
    const leaves = (v: unknown): unknown[] => (v && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
    expect(leaves(t.perf).every((v) => typeof v === 'number')).toBe(true);
    // Only the origin of the task's page is exported (scope.originHost, as before #245): never its path or query.
    expect(findPrivateLeaks(f.json, [...all.split(' '), page, '/inbox/', 'CANARY-path', 'CANARY-query'])).toEqual([]);
  });
});

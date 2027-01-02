/**
 * Per-task performance summary (#174): the figures the side panel's
 * Performance section and the copyable report show, computed from the task's
 * metrics only. Every value is a number, an enum or a model name.
 */
import { TERMINAL_STATUSES, type ModelCallRecord, type RequestPhase, type RoutingDecision, type TaskRecord } from '../types';
import { callTotals, durationOf, isRetry } from './callLedger';
import { DETERMINISTIC_ROUTING } from './taskPerf';

export const COMPILED_INTERACTION_RATIONALE = 'compiled routine: deterministic primitives, no model (Milestone 02)';

export interface PerfCallRow {
  /** The request's number in the task (absent on records made before #245). */
  call?: number;
  phase?: RequestPhase;
  model?: string;
  ms: number;
  ttftMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  tokensPerSecond?: number;
  cachedTokens?: number;
  estimated: boolean;
  outcome: NonNullable<ModelCallRecord['outcome']>;
  /** This request retried the previous one (it has its own row). */
  retry?: ModelCallRecord['retryOf'] | 'legacy';
  /** Resends inside the provider before this request settled (no row of their own; their time is in `ms`). */
  resends?: number;
  source?: ModelCallRecord['source'];
}

/**
 * Where the task's time went (#245). Every figure is a sum of measured
 * durations in milliseconds; none is derived from another by subtraction
 * except `unattributedMs`.
 */
export interface PerfTiming {
  /** Wall-clock time: task created to its end (to now while unfinished), waits for the user included. */
  wallMs: number;
  /** Running time: the agent's runs summed (the current run included), waits for the user between runs excluded. */
  activeMs: number;
  /** Cumulative request duration: the sum of every model request's duration (in-flight ones up to now). Exceeds the time requests were in flight when they overlap. */
  modelCumulativeMs: number;
  /** The same sum over settled requests only (in-flight ones left out). */
  modelSettledMs: number;
  /** Time at least one model request was in flight (the union of request intervals). */
  modelWindowMs: number;
  /** The most model requests in flight at once (0 with no request). */
  peakConcurrency: number;
  /** Cumulative request duration / model window (1 when requests never overlap); undefined with no request time. */
  meanConcurrency?: number;
  /** Model request time by phase (sums of request durations: planning, decisions, the final answer or summary). */
  planningMs: number;
  inferenceMs: number;
  answerMs: number;
  /** Time in retry requests, included in modelCumulativeMs. Internal resend time is part of the original request. */
  retryRequestMs?: number;
  /** Browser handling and background observations. Current controllers exclude approval waits. */
  browserMs: number;
  /** Time within active runs spent waiting for recorded action approvals. */
  actionApprovalMs?: number;
  /** Time between runs spent waiting for plan approval. */
  planApprovalMs?: number;
  /** Wall-clock time outside runs and plan approval: paused, waiting for a reply, queued. Undefined on records without running time. */
  otherWaitMs?: number;
  /** Active time outside requests, recorded browser handling and action approvals (saves and other agent work). */
  unattributedMs: number;
}

/** Model requests by how they ended (#245), all folded from the call records. */
export interface PerfAttempts {
  /** Requests: one record each (completed + failed + aborted + inFlight). */
  requests: number;
  completed: number;
  failed: number;
  aborted: number;
  inFlight: number;
  /** Requests that retried the previous one (correction rounds, reasoning-budget retries); each is also one of the above. */
  retried: number;
  /** Resends inside the provider (timeout, network, HTTP 429/5xx): no record of their own; their time is inside their request's. */
  providerResends: number;
  /** HTTP attempts sent: requests + provider resends. */
  sent: number;
  /** Records listed (kept in the task); the others were folded into the totals when dropped. */
  recordsListed: number;
}

/** The task's own counters, kept for display by older code; the consistency check compares them with the records. */
export interface PerfCounters {
  modelCalls: number;
  retries: number;
  failures: number;
  settledMs: number;
  stages?: { planningMs: number; inferenceMs: number };
}

export type GenerationBasis = 'server' | 'client' | 'mixed';

export interface PerformanceSummary {
  /** Running time so far (= timing.activeMs; creation to last update on records without running time). */
  totalMs: number;
  browserMs: number;
  browserActions: number;
  /** Model requests, from the records (= attempts.requests). */
  modelCalls: number;
  /** Cumulative request duration (= timing.modelCumulativeMs). */
  modelMs: number;
  timing: PerfTiming;
  attempts: PerfAttempts;
  counters: PerfCounters;
  tokensIn: number;
  tokensOut: number;
  /** Some token counts are estimates (the server reported none for those calls). */
  tokensEstimated: boolean;
  /** server: the server's generation time; client: first token to end of stream, measured here; mixed: some requests each. */
  tokensPerSecond?: { value: number; basis: GenerationBasis; estimated: boolean };
  ttft: { firstMs?: number; medianMs?: number; samples: number };
  /** Undefined: not reported by this server. */
  promptEvalMs?: number;
  /** `serverMs`: the server-reported part of a mixed sum. */
  generation?: { ms: number; basis: GenerationBasis; serverMs?: number };
  /** Undefined: not reported by this server (only Ollama's native fields carry it). */
  loadMs?: number;
  /** Kept characters / original characters (1 = nothing removed). Undefined when nothing was compressed. */
  compression?: { ratio: number; originalChars: number; keptChars: number; events: number };
  cache: { status: 'reported'; rate: number; cachedTokens: number; promptTokens: number } | { status: 'not_reported' };
  routing?: RoutingDecision;
  timeouts: number;
  /** Retries of every kind: requests that retried the previous one (attempts.retried) plus provider resends. */
  retries: number;
  calls: PerfCallRow[];
}

/** Median of a list of numbers (undefined when empty). */
export function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Tokens per second, or undefined when the time is not positive. */
export function tokensPerSecond(tokens: number, ms: number): number | undefined {
  return ms > 0 && tokens >= 0 ? (tokens * 1000) / ms : undefined;
}

/** Kept / original characters, or undefined when nothing was measured. */
export function compressionRatio(originalChars: number, keptChars: number): number | undefined {
  return originalChars > 0 ? Math.max(0, Math.min(1, keptChars / originalChars)) : undefined;
}

/** Cached / prompt tokens, or undefined when no prompt tokens carried a cache figure. */
export function cacheHitRate(cachedTokens: number, promptTokens: number): number | undefined {
  return promptTokens > 0 ? Math.max(0, Math.min(1, cachedTokens / promptTokens)) : undefined;
}

function callRow(c: ModelCallRecord, now: number): PerfCallRow {
  const ms = durationOf(c, now);
  const genMs = c.evalMs ?? (c.firstTokenMs !== undefined ? ms - c.firstTokenMs : undefined);
  const tps = c.completionTokens !== undefined && genMs !== undefined ? tokensPerSecond(c.completionTokens, genMs) : undefined;
  return {
    ms,
    estimated: !!c.estimated,
    outcome: c.outcome ?? (c.error ? (c.limit ? 'timeout' : 'error') : 'ok'),
    ...(c.call !== undefined && { call: c.call }),
    ...(isRetry(c) && { retry: c.retryOf ?? 'legacy' }),
    ...(c.resends && { resends: c.resends }),
    ...(c.phase && { phase: c.phase }),
    ...(c.model && { model: c.model }),
    ...(c.firstTokenMs !== undefined && { ttftMs: c.firstTokenMs }),
    ...(c.promptTokens !== undefined && { tokensIn: c.promptTokens }),
    ...(c.completionTokens !== undefined && { tokensOut: c.completionTokens }),
    ...(tps !== undefined && { tokensPerSecond: tps }),
    ...(c.cachedTokens !== undefined && { cachedTokens: c.cachedTokens }),
    ...(c.source && { source: c.source }),
  };
}

type SummaryInput = Pick<TaskRecord, 'metrics' | 'stats' | 'activeMs' | 'createdAt' | 'updatedAt' | 'fastPath'> & Partial<Pick<TaskRecord, 'status' | 'runningSince'>>;

/** Running time: finished runs plus the current one (#245: the current run used to be missing until it ended). */
export function runningTime(task: SummaryInput, now: number): number {
  const live = task.runningSince !== undefined ? Math.max(0, now - task.runningSince) : 0;
  const active = (task.activeMs ?? 0) + live;
  // Records without running time (made before #144): creation to last update.
  return Math.max(0, task.activeMs !== undefined || task.runningSince !== undefined ? active : task.updatedAt - task.createdAt);
}

/** Wall-clock time: created to finished (to now while unfinished). */
export function wallTime(task: SummaryInput, now: number): number {
  const end = task.status && TERMINAL_STATUSES.includes(task.status) ? task.updatedAt : Math.max(now, task.updatedAt);
  return Math.max(0, end - task.createdAt);
}

/**
 * The task's performance figures. `now` is the time in-flight requests and
 * the current run are measured to (the time the panel or report is shown).
 */
export function summarizePerformance(task: SummaryInput, now: number = Date.now()): PerformanceSummary {
  const m = task.metrics;
  const p = m?.perf;
  const calls = callTotals(m, now);
  // Counts come from the records; a task with no metrics at all (made before #144) has only its stats.
  const modelCalls = m ? calls.requests : task.stats.modelCalls;
  const ttftSamples = p?.ttftMs ?? [];
  const firstTtft = ttftSamples[0];
  const medianTtft = median(ttftSamples);
  const activeMs = runningTime(task, now);
  const browserMs = m?.stages?.browserMs ?? m?.tools.totalMs ?? 0;
  const planWaiting = task.status === 'awaiting_plan_approval' ? Math.max(0, now - task.updatedAt) : undefined;
  const planApprovalMs = planWaiting === undefined ? m?.planApprovalMs : (m?.planApprovalMs ?? 0) + planWaiting;
  const wallMs = wallTime(task, now);
  const timing: PerfTiming = {
    wallMs,
    activeMs,
    modelCumulativeMs: calls.cumulativeMs,
    modelSettledMs: calls.settledMs,
    modelWindowMs: calls.windowMs,
    peakConcurrency: calls.peakConcurrency,
    ...(calls.windowMs > 0 && { meanConcurrency: calls.cumulativeMs / calls.windowMs }),
    planningMs: calls.planningMs,
    inferenceMs: calls.inferenceMs,
    answerMs: calls.answerMs,
    ...(calls.retryRequestMs !== undefined && { retryRequestMs: calls.retryRequestMs }),
    browserMs,
    ...(m?.actionApprovalMs !== undefined && { actionApprovalMs: m.actionApprovalMs }),
    ...(planApprovalMs !== undefined && { planApprovalMs }),
    ...((task.activeMs !== undefined || task.runningSince !== undefined) && { otherWaitMs: Math.max(0, wallMs - activeMs - (planApprovalMs ?? 0)) }),
    unattributedMs: Math.max(0, activeMs - calls.windowMs - browserMs - (m?.actionApprovalMs ?? 0)),
  };
  const out: PerformanceSummary = {
    totalMs: activeMs,
    browserMs,
    browserActions: m?.tools.count ?? 0,
    modelCalls,
    modelMs: calls.cumulativeMs,
    timing,
    attempts: {
      requests: calls.requests,
      completed: calls.completed,
      failed: calls.failed,
      aborted: calls.aborted,
      inFlight: calls.inFlight,
      retried: calls.retried,
      providerResends: calls.resends,
      sent: calls.requests + calls.resends,
      recordsListed: m?.recent.length ?? 0,
    },
    counters: {
      modelCalls: m?.model.calls ?? task.stats.modelCalls,
      retries: m?.model.retries ?? 0,
      failures: m?.model.failures ?? 0,
      settledMs: m?.model.totalMs ?? 0,
      ...(m?.stages && { stages: { planningMs: m.stages.planningMs, inferenceMs: m.stages.inferenceMs } }),
    },
    tokensIn: (m?.model.promptTokens ?? 0) + (p?.estimatedPromptTokens ?? 0),
    tokensOut: (m?.model.completionTokens ?? 0) + (p?.estimatedOutputTokens ?? 0),
    tokensEstimated: (p?.estimatedCalls ?? 0) > 0,
    ttft: { samples: ttftSamples.length, ...(firstTtft !== undefined && { firstMs: firstTtft }), ...(medianTtft !== undefined && { medianMs: medianTtft }) },
    cache: { status: 'not_reported' },
    timeouts: p?.timeouts ?? 0,
    retries: calls.retried + calls.resends,
    calls: (m?.recent ?? []).map((c) => callRow(c, now)),
  };
  if (p) {
    // Each request is timed by its server or, failing that, by the client; a task can hold both (a transport fallback, a routed model).
    const genMs = p.evalMs + p.clientGenMs;
    if (genMs > 0) {
      const basis: GenerationBasis = p.clientGenMs <= 0 ? 'server' : p.evalMs <= 0 ? 'client' : 'mixed';
      const v = tokensPerSecond((p.evalMs > 0 ? p.evalTokens : 0) + (p.clientGenMs > 0 ? p.clientGenTokens : 0), genMs);
      if (v !== undefined) out.tokensPerSecond = { value: v, basis, estimated: basis !== 'server' && !!p.clientGenEstimated };
      out.generation = { ms: genMs, basis, ...(basis === 'mixed' && { serverMs: p.evalMs }) };
    }
    if (p.promptEvalCalls > 0) out.promptEvalMs = p.promptEvalMs;
    if (p.loadCalls > 0) out.loadMs = p.loadMs;
    const rate = cacheHitRate(p.cachedTokens, p.cacheReportedPromptTokens);
    if (rate !== undefined) out.cache = { status: 'reported', rate, cachedTokens: p.cachedTokens, promptTokens: p.cacheReportedPromptTokens };
    if (p.compression) {
      const ratio = compressionRatio(p.compression.originalChars, p.compression.keptChars);
      if (ratio !== undefined) out.compression = { ratio, ...p.compression };
    }
  }
  const inferred: RoutingDecision | undefined = modelCalls === 0 && task.fastPath && !task.fastPath.needsModel
    ? task.fastPath.intent === 'interaction'
      ? { kind: 'deterministic', rationale: COMPILED_INTERACTION_RATIONALE }
      : DETERMINISTIC_ROUTING
    : undefined;
  const routing = m?.routing ?? inferred;
  if (routing) out.routing = routing;
  return out;
}

/** One broken invariant of a summary: a fixed code, a fixed sentence and the numbers involved (no content). */
export interface PerfViolation {
  code:
    | 'calls_vs_records'
    | 'attempt_split'
    | 'retries_vs_records'
    | 'failures_vs_records'
    | 'model_time_vs_records'
    | 'phase_time_vs_records'
    | 'concurrency_unexplained'
    | 'model_window_exceeds_running_time'
    | 'browser_exceeds_running_time'
    | 'server_time_exceeds_request_time'
    | 'running_exceeds_wall_time'
    | 'waits_exceed_wall_time'
    | 'window_math';
  message: string;
  values: Record<string, number>;
}

/** Clock tolerance of the timing invariants: 50 ms plus 1 % of the larger figure. */
export const tolerance = (a: number, b: number): number => 50 + 0.01 * Math.max(Math.abs(a), Math.abs(b));

/**
 * The invariants every summary must meet (#245). Returns the broken ones (none
 * for a consistent task). The owner's report that showed 4 calls next to 3
 * records, and 38.30 s of model time in 22.53 s of task time with requests
 * that never overlapped, breaks `calls_vs_records`, `concurrency_unexplained`
 * and `model_window_exceeds_running_time`.
 */
export function checkPerfConsistency(s: PerformanceSummary): PerfViolation[] {
  const out: PerfViolation[] = [];
  const t = s.timing;
  const a = s.attempts;
  const add = (code: PerfViolation['code'], message: string, values: Record<string, number>) => out.push({ code, message, values });
  const over = (x: number, y: number) => x > y + tolerance(x, y);
  if (s.counters.modelCalls !== a.requests) add('calls_vs_records', 'Model requests counted differ from the requests recorded.', { counted: s.counters.modelCalls, recorded: a.requests });
  if (a.requests !== a.completed + a.failed + a.aborted + a.inFlight) add('attempt_split', 'Requests are not completed + failed + aborted + in flight.', { requests: a.requests, completed: a.completed, failed: a.failed, aborted: a.aborted, inFlight: a.inFlight });
  if (s.counters.retries !== a.retried) add('retries_vs_records', 'Retries counted differ from the retry requests recorded.', { counted: s.counters.retries, recorded: a.retried });
  if (s.counters.failures !== a.failed + a.aborted) add('failures_vs_records', 'Failed requests counted differ from the failed and aborted requests recorded.', { counted: s.counters.failures, recorded: a.failed + a.aborted });
  const settled = t.modelSettledMs;
  if (Math.abs(s.counters.settledMs - settled) > tolerance(s.counters.settledMs, settled)) add('model_time_vs_records', 'Model time counted differs from the sum of recorded request durations.', { counted: s.counters.settledMs, recorded: settled });
  const st = s.counters.stages;
  if (st && a.inFlight === 0 && (Math.abs(st.planningMs - t.planningMs) > tolerance(st.planningMs, t.planningMs) || Math.abs(st.inferenceMs - (t.inferenceMs + t.answerMs)) > tolerance(st.inferenceMs, t.inferenceMs + t.answerMs)))
    add('phase_time_vs_records', 'Planning or inference time counted differs from the recorded requests of that phase.', { countedPlanning: st.planningMs, recordedPlanning: t.planningMs, countedInference: st.inferenceMs, recordedInference: t.inferenceMs + t.answerMs });
  if (t.modelWindowMs > 0 && (over(t.modelWindowMs, t.modelCumulativeMs) || over(t.modelCumulativeMs, t.modelWindowMs * t.peakConcurrency)))
    add('window_math', 'The model window and the cumulative request time do not fit the peak concurrency.', { cumulative: t.modelCumulativeMs, window: t.modelWindowMs, peak: t.peakConcurrency });
  if (over(t.modelCumulativeMs, t.activeMs) && t.peakConcurrency <= 1)
    add('concurrency_unexplained', 'Model time exceeds running time, but no two requests overlapped.', { cumulative: t.modelCumulativeMs, running: t.activeMs, peak: t.peakConcurrency });
  if (over(t.modelWindowMs, t.activeMs)) add('model_window_exceeds_running_time', 'Model requests were in flight longer than the task ran.', { window: t.modelWindowMs, running: t.activeMs });
  if (over(t.browserMs + (t.actionApprovalMs ?? 0), t.activeMs)) add('browser_exceeds_running_time', 'Browser actions and their approval waits exceeded running time.', { browser: t.browserMs, approval: t.actionApprovalMs ?? 0, running: t.activeMs });
  const server = (s.generation?.basis === 'server' ? s.generation.ms : (s.generation?.serverMs ?? 0)) + (s.promptEvalMs ?? 0);
  if (over(server, t.modelCumulativeMs)) add('server_time_exceeds_request_time', 'Server prompt processing and generation exceed the requests they belong to.', { server, cumulative: t.modelCumulativeMs });
  if (over(t.activeMs, t.wallMs)) add('running_exceeds_wall_time', 'Running time exceeds wall-clock time.', { running: t.activeMs, wall: t.wallMs });
  else if (over(t.activeMs + (t.planApprovalMs ?? 0), t.wallMs)) add('waits_exceed_wall_time', 'Running time and the plan approval wait exceed wall-clock time.', { running: t.activeMs, planApproval: t.planApprovalMs ?? 0, wall: t.wallMs });
  return out;
}

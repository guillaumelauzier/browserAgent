/**
 * Recording of a task's performance figures (#174), called by the
 * orchestrator's instrumented provider. Numbers, enums and model names only:
 * no prompt, answer, page text or URL is ever stored here.
 */
import type { CompletionResponse, ModelCallRecord, RoutingDecision, TaskMetrics, TaskPerfTotals, TaskRecord } from '../types';

/** Time-to-first-token samples kept per task. */
export const MAX_TTFT_SAMPLES = 200;

/**
 * Every routing rationale code may record (#174). Rationales are fixed text,
 * never built from the instruction or the page; the copyable report shows
 * only these and withholds anything else. A future router adds its own here.
 */
export const ROUTING_RATIONALES = [
  'deterministic read: no model',
  'page question: one model call without tools (configured model)',
  'configured model (single model; no router)',
  'native route: one rule-parsed action, no model (PERF-13)',
  'model router: role models qualified by BrowserAgent tests (PERF-04)',
  'compiled routine: deterministic primitives, no model (Milestone 02)',
] as const;

/** PERF-04: the task's routing once a request went to a role model other than the configured one (per call: ModelCallRecord.role, routeRationale). */
export const routerRouting = (model: string): RoutingDecision => ({ kind: 'router', model, rationale: ROUTING_RATIONALES[4] });

/** The routing of a page read answered from the browser's own data: no model (#144, #174). */
export const DETERMINISTIC_ROUTING: RoutingDecision = { kind: 'deterministic', rationale: ROUTING_RATIONALES[0] };

/** The routing of a native route (#174 PERF-13): the action was parsed by rules and dispatched without a model call. */
export const NATIVE_ROUTING: RoutingDecision = { kind: 'deterministic', rationale: ROUTING_RATIONALES[3] };

/** The routing of a routine instruction compiled into deterministic primitives (Milestone 02): no model planning or decisions. */
export const COMPILED_ROUTING: RoutingDecision = { kind: 'deterministic', rationale: ROUTING_RATIONALES[5] };

/** The task's cumulative performance totals, created on first use. */
export function perfOf(m: TaskMetrics): TaskPerfTotals {
  m.perf ??= {
    reportedCalls: 0,
    estimatedCalls: 0,
    estimatedPromptTokens: 0,
    estimatedOutputTokens: 0,
    cacheReportedPromptTokens: 0,
    cachedTokens: 0,
    promptEvalMs: 0,
    promptEvalCalls: 0,
    evalMs: 0,
    evalTokens: 0,
    clientGenMs: 0,
    clientGenTokens: 0,
    loadMs: 0,
    loadCalls: 0,
    ttftMs: [],
    timeouts: 0,
    providerRetries: 0,
  };
  return m.perf;
}

/**
 * Which model served a task and why. Today: the single configured model. A
 * future router (#174 backlog) sets `kind: 'router'` itself; this is only the
 * fallback when nothing else decided.
 */
export function routingFor(task: Pick<TaskRecord, 'scope'>, model: string | undefined): RoutingDecision {
  const rationale = task.scope?.mode === 'page_read' && task.scope.answer === 'model' ? ROUTING_RATIONALES[1] : ROUTING_RATIONALES[2];
  return { kind: 'configured', ...(model && { model }), rationale };
}

/**
 * Adds one answered call's figures to the task totals and returns the
 * per-call fields for its ModelCallRecord. `progressFirstTokenMs` is the
 * first-token time seen through progress reports (used when the response
 * carries no timing).
 */
export function recordCallPerf(m: TaskMetrics, res: CompletionResponse, ms: number, progressFirstTokenMs?: number): Partial<ModelCallRecord> {
  const perf = perfOf(m);
  const out: Partial<ModelCallRecord> = {};
  const sm = res.serverMetrics;
  const streamed = res.timing?.streamed ?? progressFirstTokenMs !== undefined;
  out.streamed = streamed;
  const ttft = res.timing?.firstTokenMs ?? (streamed ? progressFirstTokenMs : undefined);
  if (ttft !== undefined) {
    out.firstTokenMs = ttft;
    perf.ttftMs = [...perf.ttftMs, ttft].slice(-MAX_TTFT_SAMPLES);
  }
  if (res.attempts) {
    perf.timeouts += res.attempts.timeouts;
    perf.providerRetries += res.attempts.retries;
  }
  // PERF-02/16/25: the transport and what it was sent with (enums and numbers only).
  const tr = res.transport;
  if (tr) {
    out.transport = tr.kind;
    if (tr.fallback) out.transportFallback = tr.fallback;
    if (tr.numCtx !== undefined) out.numCtx = tr.numCtx;
    if (tr.keepAliveMinutes !== undefined) out.keepAliveMinutes = tr.keepAliveMinutes;
    if (tr.thinkNotDisabled) out.thinkNotDisabled = true;
    if (tr.contextFit) {
      out.contextCompressedChars = Math.max(0, tr.contextFit.originalChars - tr.contextFit.keptChars);
      recordCompression(m, tr.contextFit.originalChars, tr.contextFit.keptChars);
    }
  }
  if (!sm) return out;
  out.source = sm.source;
  if (sm.estimated) {
    perf.estimatedCalls++;
    perf.estimatedPromptTokens += sm.promptTokens;
    perf.estimatedOutputTokens += sm.outputTokens;
    out.estimated = true;
    out.promptTokens = sm.promptTokens;
    out.completionTokens = sm.outputTokens;
  } else perf.reportedCalls++;
  if (sm.cachedTokens !== undefined) {
    perf.cacheReportedPromptTokens += sm.promptTokens;
    perf.cachedTokens += sm.cachedTokens;
    out.cachedTokens = sm.cachedTokens;
  }
  if (sm.promptEvalMs !== undefined) {
    perf.promptEvalMs += sm.promptEvalMs;
    perf.promptEvalCalls++;
    out.promptEvalMs = sm.promptEvalMs;
  }
  if (sm.loadMs !== undefined) {
    perf.loadMs += sm.loadMs;
    perf.loadCalls++;
    out.loadMs = sm.loadMs;
  }
  if (sm.evalMs !== undefined) {
    perf.evalMs += sm.evalMs;
    perf.evalTokens += sm.outputTokens;
    out.evalMs = sm.evalMs;
  } else if (ttft !== undefined) {
    // No server generation time: the client's (first token to the end of the stream).
    perf.clientGenMs += Math.max(0, ms - ttft);
    perf.clientGenTokens += sm.outputTokens;
    if (sm.estimated) perf.clientGenEstimated = true;
  }
  return out;
}

/** Adds one context compression (characters before and after) to the task totals. */
export function recordCompression(m: TaskMetrics, originalChars: number, keptChars: number): void {
  if (!(originalChars > 0)) return;
  const perf = perfOf(m);
  const c = (perf.compression ??= { originalChars: 0, keptChars: 0, events: 0 });
  c.originalChars += originalChars;
  c.keptChars += Math.max(0, Math.min(originalChars, keptChars));
  c.events++;
}

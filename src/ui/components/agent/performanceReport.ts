/**
 * The copyable performance report of a task (#174). It is built from the
 * performance summary only: numbers, enums and model names. The task's
 * instruction, answer, page text, URLs and titles are never read here. The
 * model name must match a strict pattern and also passes the Diagnostics
 * scrubber; the routing rationale must be one of ROUTING_RATIONALES.
 */
import { checkPerfConsistency, COMPILED_INTERACTION_RATIONALE, type GenerationBasis, type PerformanceSummary, type PerfViolation } from '../../../agent/perf/performanceSummary';
import { ROUTING_RATIONALES } from '../../../agent/perf/taskPerf';
import { scrubReport } from '../diagnostics/diagnosticsModel';

/** A model name as servers name them (qwen3:8b, org/model-GGUF:Q4_K_M); anything else is withheld. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;

export function safeModelName(name: string | undefined): string {
  if (!name) return 'none';
  if (!MODEL_NAME.test(name) || /\/\//.test(name)) return '[withheld]';
  return scrubReport(name);
}

/** The routing rationale: one of the fixed rationales code records; anything else is withheld. */
export function safeRationale(text: string | undefined): string {
  if (!text) return 'not recorded';
  return text === COMPILED_INTERACTION_RATIONALE || (ROUTING_RATIONALES as readonly string[]).includes(text) ? text : '[withheld]';
}

export const fmtMs = (ms: number | undefined): string => (ms === undefined ? 'not reported' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);
export const fmtInt = (n: number): string => Math.round(n).toLocaleString('en');
export const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
export const fmtTps = (v: number): string => `${v.toFixed(1)} tok/s`;

const RATE_SOURCE: Record<GenerationBasis, string> = { server: 'server-reported', client: 'client-measured', mixed: 'server-reported and client-measured requests' };
const GENERATION_SOURCE: Record<GenerationBasis, string> = {
  server: 'server-reported',
  client: 'client-measured: first token to end of stream',
  mixed: 'server-reported for some requests, client-measured for the others: first token to end of stream',
};

/**
 * Lines of the performance summary, shared by the panel and the report: label,
 * value and a stable id (the panel's test id). Each label says what is
 * measured and how it is summed (#245); the definitions are in
 * docs/PERFORMANCE.md, "Task performance figures".
 */
export function performanceLines(s: PerformanceSummary): [label: string, value: string, id: string][] {
  const est = (b: boolean) => (b ? ' (estimated)' : '');
  const t = s.timing;
  const a = s.attempts;
  const none = s.modelCalls ? 'not reported by this server' : 'no model call';
  return [
    ['Wall-clock time (created to finished, waits included)', fmtMs(t.wallMs), 'wall-clock-time'],
    ['Running time (between-run waits excluded)', fmtMs(t.activeMs), 'total-task-time'],
    ['Plan approval wait (between runs)', fmtMs(t.planApprovalMs), 'plan-approval-time'],
    ['Other waits (between runs: paused, waiting for a reply, queued)', fmtMs(t.otherWaitMs), 'other-wait-time'],
    ['Action approval wait (within runs)', fmtMs(t.actionApprovalMs), 'action-approval-time'],
    ['Model requests (one record each)', `${a.requests}: ${a.completed} completed, ${a.failed} failed, ${a.aborted} aborted${a.inFlight ? `, ${a.inFlight} in flight` : ''}`, 'model-calls'],
    ['Retries', `${s.retries}: ${a.retried} retry request(s) (own record), ${a.providerResends} provider resend(s) (inside a request, no record)`, 'retries'],
    ['Time in retry requests (included in model time)', t.retryRequestMs !== undefined ? fmtMs(t.retryRequestMs) : none, 'retry-request-time'],
    ['Model time (sum of requests, may exceed wall time when requests overlap)', `${fmtMs(t.modelCumulativeMs)} over ${a.requests} request(s)`, 'model-time-requests'],
    ['Model in flight (time at least one request was pending)', s.modelCalls ? fmtMs(t.modelWindowMs) : 'no model call', 'model-window'],
    ['Model concurrency (sum ÷ time in flight)', t.meanConcurrency !== undefined ? `peak ${t.peakConcurrency}, mean ${t.meanConcurrency.toFixed(2)}` : 'no model call', 'model-concurrency'],
    ['Planning model time (sum of planning requests)', fmtMs(t.planningMs), 'planning-time'],
    ['Inference model time (sum of decision and answer requests)', fmtMs(t.inferenceMs + t.answerMs), 'inference-time'],
    ['Time to first token', s.ttft.samples ? `first ${fmtMs(s.ttft.firstMs)}, median ${fmtMs(s.ttft.medianMs)} (${s.ttft.samples} streamed call(s))` : s.modelCalls ? 'not measured (no streamed answer)' : 'no model call', 'time-to-first-token'],
    ['Prompt processing (server prompt evaluation, sum)', s.promptEvalMs !== undefined ? fmtMs(s.promptEvalMs) : none, 'prompt-evaluation'],
    ['Generation (sum of requests; source in brackets)', s.generation ? `${fmtMs(s.generation.ms)} (${GENERATION_SOURCE[s.generation.basis]})` : none, 'inference-generation'],
    ['Input tokens', `${fmtInt(s.tokensIn)}${est(s.tokensEstimated)}`, 'input-tokens'],
    ['Output tokens', `${fmtInt(s.tokensOut)}${est(s.tokensEstimated)}`, 'output-tokens'],
    ['Tokens per second (output tokens ÷ generation time)', s.tokensPerSecond ? `${fmtTps(s.tokensPerSecond.value)} (${RATE_SOURCE[s.tokensPerSecond.basis]})${est(s.tokensPerSecond.estimated)}` : s.modelCalls ? 'not measured' : 'no model call', 'tokens-per-second'],
    ['Model loading (server, sum)', s.loadMs !== undefined ? fmtMs(s.loadMs) : 'not reported by this server', 'model-loading'],
    [t.actionApprovalMs === undefined ? 'Recorded browser time (approval split unavailable)' : 'Browser execution and observations (recorded approval waits excluded)', `${fmtMs(s.browserMs)} (${s.browserActions} action(s))`, 'browser-execution'],
    ['Other running time (agent work and saves)', fmtMs(t.unattributedMs), 'other-running-time'],
    ['Context compression', s.compression ? `${fmtPct(s.compression.ratio)} kept (${fmtInt(s.compression.keptChars)} of ${fmtInt(s.compression.originalChars)} chars, ${s.compression.events} time(s))` : 'none', 'context-compression'],
    ['Cache hit rate', s.cache.status === 'reported' ? `${fmtPct(s.cache.rate)} (${fmtInt(s.cache.cachedTokens)} of ${fmtInt(s.cache.promptTokens)} prompt tokens)` : none, 'cache-hit-rate'],
    ['Selected model', safeModelName(s.routing?.model), 'selected-model'],
    ['Routing rationale', safeRationale(s.routing?.rationale), 'routing-rationale'],
    ['Timeouts (limits that fired)', String(s.timeouts), 'timeouts'],
    ['Consistency', consistencyText(checkPerfConsistency(s)), 'consistency'],
  ];
}

/** "consistent", or the broken invariants by code (fixed words and numbers only). */
export function consistencyText(v: readonly PerfViolation[]): string {
  return v.length ? `WARNING: ${v.length} inconsistent figure(s): ${v.map((x) => x.code).join(', ')}` : 'consistent (counts match the records; times add up)';
}

/** Plain-text performance report with no private data. */
export function performanceReport(s: PerformanceSummary, generatedAt: Date): string {
  const violations = checkPerfConsistency(s);
  const lines = [
    'Browser Agent task performance (redacted)',
    `Generated: ${generatedAt.toISOString().slice(0, 10)}`,
    '',
    ...performanceLines(s).map(([k, v]) => `- ${k}: ${v}`),
    ...violations.map((x) => `  ! ${x.code}: ${x.message} (${Object.entries(x.values).map(([k, n]) => `${k} ${Math.round(n)}`).join(', ')})`),
    '',
    `Requests (${s.attempts.recordsListed} of ${s.attempts.requests} listed; # | phase | model | ms | TTFT ms | tokens in | tokens out | tok/s | cached | outcome | retry of | resends):`,
    ...s.calls.map((c) =>
      [
        c.call ?? '-',
        c.phase ?? '-',
        safeModelName(c.model),
        Math.round(c.ms),
        c.ttftMs !== undefined ? Math.round(c.ttftMs) : '-',
        c.tokensIn !== undefined ? `${c.tokensIn}${c.estimated ? '~' : ''}` : '-',
        c.tokensOut !== undefined ? `${c.tokensOut}${c.estimated ? '~' : ''}` : '-',
        c.tokensPerSecond !== undefined ? c.tokensPerSecond.toFixed(1) : '-',
        c.cachedTokens ?? '-',
        c.outcome,
        c.retry ?? '-',
        c.resends ?? 0,
      ].join(' | '),
    ),
    '',
    '~ = estimated from characters (the server reported no token counts).',
    'Times: wall-clock = created to finished; running = agent runs only; model time = sum of request durations, which exceeds the time requests were in flight when they overlap (concurrency); generation and prompt processing are durations inside those requests, the server\'s own unless marked client-measured.',
    'Only numbers, model names and fixed labels are included: no instruction, answer, page text, title or address.',
  ];
  return lines.join('\n');
}

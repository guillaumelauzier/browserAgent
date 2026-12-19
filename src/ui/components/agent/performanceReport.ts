/**
 * The copyable performance report of a task (#174). It is built from the
 * performance summary only: numbers, enums and model names. The task's
 * instruction, answer, page text, URLs and titles are never read here. The
 * model name must match a strict pattern and also passes the Diagnostics
 * scrubber; the routing rationale must be one of ROUTING_RATIONALES.
 */
import type { PerformanceSummary } from '../../../agent/perf/performanceSummary';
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
  return (ROUTING_RATIONALES as readonly string[]).includes(text) ? text : '[withheld]';
}

export const fmtMs = (ms: number | undefined): string => (ms === undefined ? 'not reported' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);
export const fmtInt = (n: number): string => Math.round(n).toLocaleString('en');
export const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
export const fmtTps = (v: number): string => `${v.toFixed(1)} tok/s`;

/** Lines of the performance summary, shared by the panel and the report. */
export function performanceLines(s: PerformanceSummary): [label: string, value: string][] {
  const est = (b: boolean) => (b ? ' (estimated)' : '');
  return [
    ['Total task time', fmtMs(s.totalMs)],
    ['Time to first token', s.ttft.samples ? `first ${fmtMs(s.ttft.firstMs)}, median ${fmtMs(s.ttft.medianMs)} (${s.ttft.samples} streamed call(s))` : s.modelCalls ? 'not measured (no streamed answer)' : 'no model call'],
    ['Prompt evaluation', s.promptEvalMs !== undefined ? fmtMs(s.promptEvalMs) : 'not reported by this server'],
    ['Inference (generation)', s.generation ? `${fmtMs(s.generation.ms)} (${s.generation.basis === 'server' ? 'server-reported' : 'client-measured'})` : s.modelCalls ? 'not reported by this server' : 'no model call'],
    ['Model time (requests)', fmtMs(s.modelMs)],
    ['Input tokens', `${fmtInt(s.tokensIn)}${est(s.tokensEstimated)}`],
    ['Output tokens', `${fmtInt(s.tokensOut)}${est(s.tokensEstimated)}`],
    ['Tokens per second', s.tokensPerSecond ? `${fmtTps(s.tokensPerSecond.value)} (${s.tokensPerSecond.basis === 'server' ? 'server-reported' : 'client-measured'})${est(s.tokensPerSecond.estimated)}` : s.modelCalls ? 'not measured' : 'no model call'],
    ['Model loading', s.loadMs !== undefined ? fmtMs(s.loadMs) : 'not reported by this server'],
    ['Browser execution', `${fmtMs(s.browserMs)} (${s.browserActions} action(s))`],
    ['Model calls', String(s.modelCalls)],
    ['Context compression', s.compression ? `${fmtPct(s.compression.ratio)} kept (${fmtInt(s.compression.keptChars)} of ${fmtInt(s.compression.originalChars)} chars, ${s.compression.events} time(s))` : 'none'],
    ['Cache hit rate', s.cache.status === 'reported' ? `${fmtPct(s.cache.rate)} (${fmtInt(s.cache.cachedTokens)} of ${fmtInt(s.cache.promptTokens)} prompt tokens)` : s.modelCalls ? 'not reported by this server' : 'no model call'],
    ['Selected model', safeModelName(s.routing?.model)],
    ['Routing rationale', safeRationale(s.routing?.rationale)],
    ['Timeouts', String(s.timeouts)],
    ['Retries', String(s.retries)],
  ];
}

/** Plain-text performance report with no private data. */
export function performanceReport(s: PerformanceSummary, generatedAt: Date): string {
  const lines = [
    'Browser Agent task performance (redacted)',
    `Generated: ${generatedAt.toISOString().slice(0, 10)}`,
    '',
    ...performanceLines(s).map(([k, v]) => `- ${k}: ${v}`),
    '',
    'Calls (phase | model | ms | TTFT ms | tokens in | tokens out | tok/s | cached | outcome):',
    ...s.calls.map((c) =>
      [
        c.phase ?? '-',
        safeModelName(c.model),
        Math.round(c.ms),
        c.ttftMs !== undefined ? Math.round(c.ttftMs) : '-',
        c.tokensIn !== undefined ? `${c.tokensIn}${c.estimated ? '~' : ''}` : '-',
        c.tokensOut !== undefined ? `${c.tokensOut}${c.estimated ? '~' : ''}` : '-',
        c.tokensPerSecond !== undefined ? c.tokensPerSecond.toFixed(1) : '-',
        c.cachedTokens ?? '-',
        c.outcome,
      ].join(' | '),
    ),
    '',
    '~ = estimated from characters (the server reported no token counts).',
    'Only numbers, model names and fixed labels are included: no instruction, answer, page text, title or address.',
  ];
  return lines.join('\n');
}

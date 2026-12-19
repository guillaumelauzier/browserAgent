/**
 * Per-task performance summary (#174): the figures the side panel's
 * Performance section and the copyable report show, computed from the task's
 * metrics only. Every value is a number, an enum or a model name.
 */
import type { ModelCallRecord, RequestPhase, RoutingDecision, TaskRecord } from '../types';
import { DETERMINISTIC_ROUTING } from './taskPerf';

export interface PerfCallRow {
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
  source?: ModelCallRecord['source'];
}

export interface PerformanceSummary {
  /** Task time so far (running time summed over runs; creation to last update when unknown). */
  totalMs: number;
  browserMs: number;
  browserActions: number;
  modelCalls: number;
  modelMs: number;
  tokensIn: number;
  tokensOut: number;
  /** Some token counts are estimates (the server reported none for those calls). */
  tokensEstimated: boolean;
  /** server: the server's generation time; client: first token to end of stream, measured here. */
  tokensPerSecond?: { value: number; basis: 'server' | 'client'; estimated: boolean };
  ttft: { firstMs?: number; medianMs?: number; samples: number };
  /** Undefined: not reported by this server. */
  promptEvalMs?: number;
  generation?: { ms: number; basis: 'server' | 'client' };
  /** Undefined: not reported by this server (only Ollama's native fields carry it). */
  loadMs?: number;
  /** Kept characters / original characters (1 = nothing removed). Undefined when nothing was compressed. */
  compression?: { ratio: number; originalChars: number; keptChars: number; events: number };
  cache: { status: 'reported'; rate: number; cachedTokens: number; promptTokens: number } | { status: 'not_reported' };
  routing?: RoutingDecision;
  timeouts: number;
  /** Correction rounds and reasoning-budget retries of the agent, plus requests resent inside the provider. */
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

function callRow(c: ModelCallRecord): PerfCallRow {
  const ms = c.ms;
  const genMs = c.evalMs ?? (c.firstTokenMs !== undefined ? ms - c.firstTokenMs : undefined);
  const tps = c.completionTokens !== undefined && genMs !== undefined ? tokensPerSecond(c.completionTokens, genMs) : undefined;
  return {
    ms,
    estimated: !!c.estimated,
    outcome: c.outcome ?? (c.error ? (c.limit ? 'timeout' : 'error') : 'ok'),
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

type SummaryInput = Pick<TaskRecord, 'metrics' | 'stats' | 'activeMs' | 'createdAt' | 'updatedAt' | 'fastPath'>;

export function summarizePerformance(task: SummaryInput): PerformanceSummary {
  const m = task.metrics;
  const p = m?.perf;
  const modelCalls = m?.model.calls ?? task.stats.modelCalls;
  const ttftSamples = p?.ttftMs ?? [];
  const firstTtft = ttftSamples[0];
  const medianTtft = median(ttftSamples);
  const out: PerformanceSummary = {
    totalMs: Math.max(0, task.activeMs || task.updatedAt - task.createdAt),
    browserMs: m?.stages?.browserMs ?? m?.tools.totalMs ?? 0,
    browserActions: m?.tools.count ?? 0,
    modelCalls,
    modelMs: m?.model.totalMs ?? 0,
    tokensIn: (m?.model.promptTokens ?? 0) + (p?.estimatedPromptTokens ?? 0),
    tokensOut: (m?.model.completionTokens ?? 0) + (p?.estimatedOutputTokens ?? 0),
    tokensEstimated: (p?.estimatedCalls ?? 0) > 0,
    ttft: { samples: ttftSamples.length, ...(firstTtft !== undefined && { firstMs: firstTtft }), ...(medianTtft !== undefined && { medianMs: medianTtft }) },
    cache: { status: 'not_reported' },
    timeouts: p?.timeouts ?? 0,
    retries: (m?.model.retries ?? 0) + (p?.providerRetries ?? 0),
    calls: (m?.recent ?? []).map(callRow),
  };
  if (p) {
    if (p.evalMs > 0) {
      const v = tokensPerSecond(p.evalTokens, p.evalMs);
      if (v !== undefined) out.tokensPerSecond = { value: v, basis: 'server', estimated: false };
      out.generation = { ms: p.evalMs, basis: 'server' };
    } else if (p.clientGenMs > 0) {
      const v = tokensPerSecond(p.clientGenTokens, p.clientGenMs);
      if (v !== undefined) out.tokensPerSecond = { value: v, basis: 'client', estimated: !!p.clientGenEstimated };
      out.generation = { ms: p.clientGenMs, basis: 'client' };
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
  const routing = m?.routing ?? (modelCalls === 0 && task.fastPath && !task.fastPath.needsModel ? DETERMINISTIC_ROUTING : undefined);
  if (routing) out.routing = routing;
  return out;
}

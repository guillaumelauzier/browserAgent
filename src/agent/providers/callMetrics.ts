/**
 * Performance figures of one model request (#174), parsed from whatever the
 * server reported. Each source has its own pure parser so a future native
 * Ollama transport (`/api/chat`) can reuse `parseOllamaNative` unchanged:
 *
 * - Ollama native fields (`prompt_eval_count`, `prompt_eval_duration`,
 *   `eval_count`, `eval_duration`, `load_duration`, `total_duration`, in
 *   nanoseconds). The native `/api/chat` answer carries them; Ollama's
 *   OpenAI-compatible endpoint does not.
 * - llama.cpp server `timings` (`prompt_n`, `prompt_ms`, `predicted_n`,
 *   `predicted_ms`, `cache_n`), sent by its OpenAI-compatible endpoint.
 * - OpenAI `usage` (`prompt_tokens`, `completion_tokens`,
 *   `prompt_tokens_details.cached_tokens`), sent by most compatible servers
 *   (streamed only when asked with `stream_options.include_usage`).
 *
 * Every parser reads numbers only and ignores anything malformed: no prompt or
 * response text ever enters the metrics.
 */
import type { ServerCallMetrics } from '../types';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A finite, non-negative number, else undefined. */
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const NS_PER_MS = 1_000_000;
const nsToMs = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : n / NS_PER_MS;
};

/** Ollama native fields (nanosecond durations). Undefined unless at least one token count is present. */
export function parseOllamaNative(body: unknown): ServerCallMetrics | undefined {
  if (!isObj(body)) return undefined;
  const promptTokens = num(body.prompt_eval_count);
  const outputTokens = num(body.eval_count);
  if (promptTokens === undefined && outputTokens === undefined) return undefined;
  const out: ServerCallMetrics = { source: 'ollama', promptTokens: promptTokens ?? 0, outputTokens: outputTokens ?? 0 };
  const promptEvalMs = nsToMs(body.prompt_eval_duration);
  const evalMs = nsToMs(body.eval_duration);
  const loadMs = nsToMs(body.load_duration);
  const totalMs = nsToMs(body.total_duration);
  if (promptEvalMs !== undefined) out.promptEvalMs = promptEvalMs;
  if (evalMs !== undefined) out.evalMs = evalMs;
  if (loadMs !== undefined) out.loadMs = loadMs;
  if (totalMs !== undefined) out.serverTotalMs = totalMs;
  // PERF-02: `prompt_eval_cached_count` ("number of prompt tokens read from the cache"; documented for /api/generate,
  // read when /api/chat sends it too). `prompt_eval_count` counts every prompt token, so the hit rate is cached / count.
  // Absent: the cache is "not reported", never derived from durations.
  const cached = num(body.prompt_eval_cached_count);
  if (cached !== undefined) out.cachedTokens = cached;
  return out;
}

/** llama.cpp server `timings` (milliseconds). Undefined unless `timings` has a token count. */
export function parseLlamaCppTimings(body: unknown): ServerCallMetrics | undefined {
  if (!isObj(body) || !isObj(body.timings)) return undefined;
  const t = body.timings;
  const promptTokens = num(t.prompt_n);
  const outputTokens = num(t.predicted_n);
  if (promptTokens === undefined && outputTokens === undefined) return undefined;
  const cached = num(t.cache_n);
  // llama.cpp's prompt_n counts only the tokens it evaluated; cached ones come on top.
  const out: ServerCallMetrics = { source: 'llamacpp', promptTokens: (promptTokens ?? 0) + (cached ?? 0), outputTokens: outputTokens ?? 0 };
  if (cached !== undefined) out.cachedTokens = cached;
  const promptEvalMs = num(t.prompt_ms);
  const evalMs = num(t.predicted_ms);
  if (promptEvalMs !== undefined) out.promptEvalMs = promptEvalMs;
  if (evalMs !== undefined) out.evalMs = evalMs;
  if (promptEvalMs !== undefined && evalMs !== undefined) out.serverTotalMs = promptEvalMs + evalMs;
  return out;
}

/** OpenAI `usage`. Undefined unless it has a token count. */
export function parseOpenAIUsage(body: unknown): ServerCallMetrics | undefined {
  if (!isObj(body) || !isObj(body.usage)) return undefined;
  const u = body.usage;
  const promptTokens = num(u.prompt_tokens);
  const outputTokens = num(u.completion_tokens);
  if (promptTokens === undefined && outputTokens === undefined) return undefined;
  const out: ServerCallMetrics = { source: 'openai_usage', promptTokens: promptTokens ?? 0, outputTokens: outputTokens ?? 0 };
  const cached = isObj(u.prompt_tokens_details) ? num(u.prompt_tokens_details.cached_tokens) : undefined;
  if (cached !== undefined) out.cachedTokens = cached;
  return out;
}

/**
 * The best figures a response body (or the final chunk of a stream) carries:
 * Ollama native fields first (they include durations), then llama.cpp
 * `timings`, then OpenAI `usage`. Durations and the cache figure from a lower
 * source fill gaps the chosen one left. Undefined when none is present.
 */
export function parseServerMetrics(body: unknown): ServerCallMetrics | undefined {
  const found = [parseOllamaNative(body), parseLlamaCppTimings(body), parseOpenAIUsage(body)].filter((m): m is ServerCallMetrics => !!m);
  const [best, ...rest] = found;
  if (!best) return undefined;
  const out = { ...best };
  for (const r of rest) {
    if (out.cachedTokens === undefined && r.cachedTokens !== undefined) out.cachedTokens = r.cachedTokens;
    if (out.promptEvalMs === undefined && r.promptEvalMs !== undefined) out.promptEvalMs = r.promptEvalMs;
    if (out.evalMs === undefined && r.evalMs !== undefined) out.evalMs = r.evalMs;
  }
  return out;
}

/**
 * Merges the figures seen across the chunks of a stream: later chunks win
 * field by field (servers send usage and timings on the last chunk).
 */
export function mergeServerMetrics(a: ServerCallMetrics | undefined, b: ServerCallMetrics | undefined): ServerCallMetrics | undefined {
  if (!a) return b;
  if (!b) return a;
  const order = { ollama: 3, llamacpp: 2, openai_usage: 1, estimate: 0 } as const;
  const [hi, lo] = order[b.source] >= order[a.source] ? [b, a] : [a, b];
  const out: ServerCallMetrics = { ...lo, ...hi };
  for (const k of ['cachedTokens', 'promptEvalMs', 'evalMs', 'loadMs', 'serverTotalMs'] as const) {
    if (out[k] === undefined && lo[k] !== undefined) out[k] = lo[k];
  }
  return out;
}

/** Characters per token of the estimate (the same rule as context/compress.ts). */
const CHARS_PER_TOKEN = 4;

/**
 * An estimate when the server reported nothing: prompt and answer lengths in
 * characters, divided by four. Flagged `estimated` everywhere it is shown.
 */
export function estimateCallMetrics(promptChars: number, outputChars: number): ServerCallMetrics {
  return {
    source: 'estimate',
    promptTokens: Math.ceil(Math.max(0, promptChars) / CHARS_PER_TOKEN),
    outputTokens: Math.ceil(Math.max(0, outputChars) / CHARS_PER_TOKEN),
    estimated: true,
  };
}

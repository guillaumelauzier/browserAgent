/**
 * #174 PERF-23: the LIVE mode of `bench:inference`.
 *
 *   BENCH_LIVE=1 BENCH_BASE_URL=http://127.0.0.1:11434 BENCH_MODELS=qwen3:0.6b,qwen3:1.7b npm run bench:inference
 *
 * The tasks go through production provider selection (PERF-02): an Ollama on
 * port 11434 is driven over its native `/api/chat` (server timings, num_ctx,
 * keep_alive), falling back to `/v1` if the server has no native endpoint.
 *
 * Runs a small subset of the synthetic scenarios (deterministic read, simple
 * interaction cold and warm, complex workflow, reasoning on/off, plus a native
 * Ollama probe) against a REAL model server on this machine, through the same
 * orchestrator, provider stack and BrowserController as the synthetic mode.
 * Only the model is real; the pages stay synthetic.
 *
 * Guards (not negotiable, tested in tests/unit/perf-live-guard.test.ts):
 * - off unless BENCH_LIVE=1, and refused when CI is set;
 * - the base URL must be a loopback host (127.0.0.1, localhost, ::1): anything
 *   else aborts before a request is made, and every request is re-checked and
 *   sent without following redirects;
 * - the prompts are the synthetic fixture prompts only;
 * - the result holds numbers, model names, host OS/arch and the loopback
 *   origin: no prompt, page text, answer text or other hostname.
 */
import { arch, cpus, platform, release, totalmem, type } from 'node:os';
import { parseOllamaNative, parseServerMetrics, mergeServerMetrics } from '../../src/agent/providers/callMetrics';
import type { ServerCallMetrics } from '../../src/agent/types';
import { purposeOf, runTask, type Purpose, type RunOptions } from './inferenceHarness';

export const LIVE_MODE = 'live';

/** Hostnames as `URL.hostname` spells them. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface LiveConfig {
  /** Loopback origin, e.g. http://127.0.0.1:11434 (no path). */
  origin: string;
  /** The OpenAI-compatible base the provider uses: `${origin}/v1`. */
  openAIBaseUrl: string;
  models: string[];
}

export class LiveGuardError extends Error {
  override name = 'LiveGuardError';
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const MAX_MODELS = 8;

/** Throws unless `url` is http(s) on a loopback host with no credentials. */
export function assertLoopback(url: string | URL): URL {
  let u: URL;
  try {
    u = typeof url === 'string' ? new URL(url) : url;
  } catch {
    throw new LiveGuardError('BENCH_BASE_URL is not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new LiveGuardError(`live mode accepts http(s) only, not ${u.protocol}`);
  if (u.username || u.password) throw new LiveGuardError('live mode refuses credentials in the URL');
  // The host is not echoed: only loopback names may appear in output.
  if (!LOOPBACK_HOSTS.has(u.hostname)) throw new LiveGuardError('live mode accepts loopback hosts only (127.0.0.1, localhost, ::1); this host is not one');
  return u;
}

const truthy = (v: string | undefined) => !!v && v !== '0' && v.toLowerCase() !== 'false';

/**
 * The live configuration, or undefined when live mode is off (BENCH_LIVE is
 * not exactly "1"). Throws LiveGuardError on CI, a non-loopback host, an
 * unexpected path or a malformed model list.
 */
export function liveConfigFrom(env: Record<string, string | undefined>): LiveConfig | undefined {
  if (env.BENCH_LIVE !== '1') return undefined;
  if (truthy(env.CI)) throw new LiveGuardError('live mode never runs in CI (CI is set)');
  const u = assertLoopback(env.BENCH_BASE_URL?.trim() || 'http://127.0.0.1:11434');
  if (!['', '/', '/v1', '/v1/'].includes(u.pathname) || u.search || u.hash) throw new LiveGuardError('BENCH_BASE_URL must be the server root (or /v1), with no query');
  const models = (env.BENCH_MODELS ?? 'qwen3:0.6b')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (!models.length) throw new LiveGuardError('BENCH_MODELS is empty');
  if (models.length > MAX_MODELS) throw new LiveGuardError(`BENCH_MODELS lists more than ${MAX_MODELS} models`);
  for (const m of models) if (!MODEL_NAME.test(m)) throw new LiveGuardError('BENCH_MODELS holds a name that is not a model tag');
  return { origin: u.origin, openAIBaseUrl: `${u.origin}/v1`, models };
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A fetch that only reaches `origin` (loopback) and never follows a redirect. */
export function guardedFetch(fetchImpl: FetchLike, origin: string): FetchLike {
  assertLoopback(origin);
  return async (url, init) => {
    const u = assertLoopback(url);
    if (u.origin !== origin) throw new LiveGuardError('live mode request outside the configured loopback origin');
    return fetchImpl(u.href, { ...init, redirect: 'manual' });
  };
}

/** One live model request: numbers and an enum only. */
export interface LiveCall {
  purpose: Purpose;
  reasoning: boolean;
  httpStatus: number;
  /** Wall time from request to the end of the body (client side). */
  wallMs: number;
  server?: ServerCallMetrics;
}

async function metricsOf(res: Response): Promise<ServerCallMetrics | undefined> {
  const text = await res.text();
  // PERF-02: Ollama's native /api/chat streams NDJSON; the final line carries the timings.
  if (/ndjson/i.test(res.headers.get('content-type') ?? '')) {
    let m: ServerCallMetrics | undefined;
    for (const line of text.split('\n')) {
      try {
        if (line.trim()) m = mergeServerMetrics(m, parseServerMetrics(JSON.parse(line)));
      } catch {
        /* not JSON: ignored */
      }
    }
    return m;
  }
  if (/text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
    let m: ServerCallMetrics | undefined;
    for (const line of text.split('\n')) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') continue;
      try {
        m = mergeServerMetrics(m, parseServerMetrics(JSON.parse(data)));
      } catch {
        /* not JSON: ignored */
      }
    }
    return m;
  }
  try {
    return parseServerMetrics(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Wraps the guarded fetch: records purpose, wall time and the server's own figures (callMetrics parsers) per request. */
export function liveRecorder(fetchImpl: FetchLike, now: () => number = () => performance.now()) {
  const calls: LiveCall[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init.body)) as { messages?: { role: string; content: unknown }[]; tools?: { function: { name: string } }[]; think?: unknown };
    const msgs = body.messages ?? [];
    const system = msgs.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
    const user = msgs.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    const purpose = purposeOf((body.tools ?? []).map((t) => t.function.name), system);
    // PERF-02: the native transport says it with `think`; the /v1 path with Qwen3's /no_think switch.
    const reasoning = typeof body.think === 'boolean' ? body.think : !/\/no_think\s*$/.test(user);
    const t0 = now();
    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      // Recorded as HTTP status 0 (no answer), then the provider sees the error as before.
      calls.push({ purpose, reasoning, httpStatus: 0, wallMs: Math.round(now() - t0) });
      throw e;
    }
    const server = await metricsOf(res.clone());
    calls.push({ purpose, reasoning, httpStatus: res.status, wallMs: Math.round(now() - t0), ...(server && { server }) });
    return res;
  };
  return { fetchFn, calls };
}

const sum = (xs: readonly LiveCall[], f: (s: ServerCallMetrics) => number | undefined) => {
  const v = xs.map((c) => (c.server ? f(c.server) : undefined)).filter((n): n is number => n !== undefined);
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0)) : undefined;
};

/** The numbers of one live task (no text). */
export function liveRow(scenario: string, model: string, r: { status: string; wallMs: number; calls: readonly LiveCall[]; browserOps: number }) {
  const sources = [...new Set(r.calls.map((c) => c.server?.source ?? 'none'))];
  const row: Record<string, unknown> = {
    scenario: `${model} · ${scenario}`,
    label: LIVE_MODE,
    model,
    status: r.status,
    taskWallMs: Math.round(r.wallMs),
    modelCalls: r.calls.length,
    byPurpose: r.calls.reduce<Record<string, number>>((m, c) => ((m[c.purpose] = (m[c.purpose] ?? 0) + 1), m), {}),
    reasoningCalls: r.calls.filter((c) => c.reasoning).length,
    modelWallMs: r.calls.reduce((s, c) => s + c.wallMs, 0),
    firstCallWallMs: r.calls[0]?.wallMs,
    httpErrors: r.calls.filter((c) => c.httpStatus === 0 || c.httpStatus >= 400).length,
    browserOps: r.browserOps,
    serverSource: sources.join('+') || 'none',
  };
  const fields: [string, (s: ServerCallMetrics) => number | undefined][] = [
    ['promptTokens', (s) => s.promptTokens],
    ['outputTokens', (s) => s.outputTokens],
    ['cachedTokens', (s) => s.cachedTokens],
    ['promptEvalMs', (s) => s.promptEvalMs],
    ['evalMs', (s) => s.evalMs],
    ['loadMs', (s) => s.loadMs],
    ['serverTotalMs', (s) => s.serverTotalMs],
  ];
  for (const [k, f] of fields) {
    const v = sum(r.calls, f);
    if (v !== undefined) row[k] = v;
  }
  return row;
}

/** A synthetic scenario the live run drives: the same instruction and synthetic site as the synthetic mode. */
export interface LiveScenario {
  name: string;
  /** Fresh options each run (a new synthetic site); `decide` is not used in live mode. */
  options: () => Pick<RunOptions, 'instruction' | 'site' | 'decide'> & Partial<Pick<RunOptions, 'reasoning'>>;
  /** Unload the model first (Ollama keep_alive: 0) so the first call is cold. */
  cold?: boolean;
}

/** Synthetic fixture prompt of the native probe (no page, no personal data). */
export const PROBE_PROMPT = 'Reply with the single word OK. This is a synthetic benchmark probe.';

/** Ollama: unload a model (keep_alive 0). False when the server has no such endpoint. */
async function unload(fetchFn: FetchLike, origin: string, model: string): Promise<boolean> {
  try {
    const res = await fetchFn(`${origin}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, keep_alive: 0 }) });
    await res.text();
    return res.ok;
  } catch {
    return false;
  }
}

/** One native Ollama `/api/chat` request with the probe prompt; numbers only. */
async function probe(fetchFn: FetchLike, origin: string, model: string, think: boolean, now: () => number) {
  const t0 = now();
  try {
    const res = await fetchFn(`${origin}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, think, messages: [{ role: 'user', content: PROBE_PROMPT }], options: { num_predict: 64 } }),
    });
    const text = await res.text();
    let server: ServerCallMetrics | undefined;
    try {
      server = parseOllamaNative(JSON.parse(text));
    } catch {
      server = undefined;
    }
    return { httpStatus: res.status, wallMs: Math.round(now() - t0), ...(server && { server }) };
  } catch {
    return { httpStatus: 0, wallMs: Math.round(now() - t0) };
  }
}

export interface LiveRunDeps {
  fetchImpl: FetchLike;
  now?: () => number;
  sha?: string;
  log?: (line: string) => void;
}

/**
 * The server must answer `GET /v1/models` before anything runs; returns the
 * configured models the server does not list (llama.cpp lists one alias, so
 * this is recorded, not enforced).
 */
export async function preflight(fetchFn: FetchLike, cfg: LiveConfig): Promise<string[]> {
  let res: Response;
  try {
    res = await fetchFn(`${cfg.openAIBaseUrl}/models`, { method: 'GET' });
  } catch {
    throw new LiveGuardError(`no model server answered at ${cfg.origin} (start Ollama or llama-server first)`);
  }
  if (!res.ok) throw new LiveGuardError(`the model server at ${cfg.origin} answered GET /v1/models with HTTP ${res.status}`);
  let ids: string[] = [];
  try {
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
  } catch {
    ids = [];
  }
  return cfg.models.filter((m) => !ids.includes(m));
}

/** Runs every scenario for every model; returns the result document (mode "live"). */
export async function runLive(cfg: LiveConfig, scenarios: readonly LiveScenario[], deps: LiveRunDeps) {
  const now = deps.now ?? (() => performance.now());
  const fetchFn = guardedFetch(deps.fetchImpl, cfg.origin);
  const modelsNotListed = await preflight(fetchFn, cfg);
  const rows: Record<string, unknown>[] = [];
  const extra: Record<string, unknown> = {};
  for (const model of cfg.models) {
    for (const s of scenarios) {
      const unloaded = s.cold ? await unload(fetchFn, cfg.origin, model) : undefined;
      const rec = liveRecorder(fetchFn, now);
      const o = s.options();
      const t0 = now();
      let status: string;
      let browserOps = 0;
      try {
        const r = await runTask({ ...o, model, baseUrl: cfg.openAIBaseUrl, fetchFn: rec.fetchFn, timeoutMs: 300_000 });
        status = r.task.status;
        browserOps = r.ops.filter((op) => !op.type.startsWith('content:')).length;
      } catch (e) {
        status = e instanceof LiveGuardError ? 'guard_refused' : 'error';
      }
      const row = liveRow(s.name, model, { status, wallMs: now() - t0, calls: rec.calls, browserOps });
      if (s.cold) row.coldStart = unloaded ? 'unloaded first' : 'unload not supported (not Ollama?)';
      rows.push(row);
      deps.log?.(`BENCH ${JSON.stringify({ scenario: row.scenario, label: LIVE_MODE, status, modelCalls: row.modelCalls, taskWallMs: row.taskWallMs })}`);
    }
    // Native Ollama probe: cold vs warm and reasoning on vs off with the server's own durations.
    const unloaded = await unload(fetchFn, cfg.origin, model);
    const cold = await probe(fetchFn, cfg.origin, model, false, now);
    const warm = await probe(fetchFn, cfg.origin, model, false, now);
    const thinking = await probe(fetchFn, cfg.origin, model, true, now);
    const nativeAvailable = [cold, warm, thinking].some((p) => p.httpStatus === 200 && p.server);
    const probeRow = (p: Awaited<ReturnType<typeof probe>>) => ({ httpStatus: p.httpStatus, wallMs: p.wallMs, ...(p.server && { ...p.server }) });
    rows.push({
      scenario: `${model} · native probe (Ollama /api/chat)`,
      label: LIVE_MODE,
      model,
      status: nativeAvailable ? 'completed' : 'unavailable',
      coldStart: unloaded ? 'unloaded first' : 'unload not supported (not Ollama?)',
      cold: probeRow(cold),
      warm: probeRow(warm),
      reasoningOn: probeRow(thinking),
      reasoningOff: probeRow(warm),
    });
  }
  const env = {
    mode: LIVE_MODE,
    label: LIVE_MODE,
    node: process.version,
    platform: `${platform()} ${arch()}`,
    os: `${type()} ${release()}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    cpus: cpus().length,
    totalMemGB: Math.round(totalmem() / 1_073_741_824),
    server: cfg.origin,
    models: [...cfg.models],
    modelsNotListed,
    sha: deps.sha ?? 'unset',
    at: new Date().toISOString(),
  };
  return { mode: LIVE_MODE, env, rows, extra };
}

import type { ModelProviderConfig } from '../types';
import { nativeFallbackFor } from './nativeFallbacks';
import { AgentError } from '../../shared/types/results';
import { withTimeout } from '../../shared/util/timeout';

/**
 * Local model servers (Milestone 8). Ollama and the llama.cpp server both expose
 * an OpenAI-compatible `/v1/chat/completions`, so the existing
 * OpenAICompatibleProvider talks to them unchanged. This module recognises them,
 * probes what they can do when the user asks (Settings → Test connection), and
 * supplies the policy differences: a timed-out local generation is not resent,
 * because the server is still working on it.
 *
 * Probes use only the servers' documented endpoints:
 *  - Ollama: GET /api/tags, POST /api/show
 *  - llama.cpp server: GET /health, GET /props, GET /v1/models
 */
export type LocalProviderKind = 'ollama' | 'llamacpp' | 'local';

export interface LocalProviderInfo {
  kind: LocalProviderKind;
  name: string;
  startHint: string;
  pullHint: (model: string) => string;
  contextHint: string;
}

const INFO: Record<LocalProviderKind, Omit<LocalProviderInfo, 'kind'>> = {
  ollama: {
    name: 'Ollama',
    startHint: 'Open the Ollama app (or run `ollama serve`), check `curl http://localhost:11434/api/version` answers, then press Resume.',
    pullHint: (m) => `Download it with \`ollama pull ${m}\`, or choose an installed model in Settings.`,
    contextHint: 'Use a model with a larger context, or raise num_ctx for it in Ollama.',
  },
  llamacpp: {
    name: 'The llama.cpp server',
    startHint: 'Start llama-server (with --jinja for tool calling), then press Resume.',
    pullHint: () => 'llama-server serves the model it was started with; set that model name, or restart it with the model you want.',
    contextHint: 'Restart llama-server with a larger --ctx-size.',
  },
  local: {
    name: 'The local model server',
    startHint: 'Start it, then press Resume.',
    pullHint: () => 'Check the model name.',
    contextHint: 'Use a model or server setting with a larger context.',
  },
};

export function describeLocalProvider(kind: LocalProviderKind): LocalProviderInfo {
  return { kind, ...INFO[kind] };
}

/** What to do when llama-server runs without its Jinja template engine, which tool calling needs. */
export const LLAMACPP_JINJA_ADVICE = 'The llama.cpp server runs without --jinja, so it refuses tool calling, which the agent requires. Restart llama-server with --jinja.';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Recognises a local server by its base URL: Ollama on port 11434, llama.cpp's default 8080, anything else on the loopback. */
export function detectLocalProvider(baseUrl: string): { kind: LocalProviderKind; origin: string } | undefined {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (!LOCAL_HOSTS.has(u.hostname) && !u.hostname.endsWith('.localhost')) return undefined;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const kind: LocalProviderKind = port === '11434' ? 'ollama' : port === '8080' ? 'llamacpp' : 'local';
  return { kind, origin: u.origin };
}

/** What the probe concluded, in one word (the side panel's connection status). */
export type ProbeStatus = 'ready' | 'not_running' | 'origin_blocked' | 'model_missing' | 'no_tools' | 'loading' | 'error' | 'remote';

/** One model a local server offers (installed-model discovery). */
export interface LocalModelInfo {
  name: string;
  /** e.g. "8.2B" (Ollama). */
  parameterSize?: string;
  family?: string;
  sizeBytes?: number;
  /** Undefined when the server does not say. */
  supportsTools?: boolean;
  supportsThinking?: boolean;
  supportsVision?: boolean;
  contextLength?: number;
}

export interface ProviderProbe {
  kind: LocalProviderKind | 'remote';
  /** Probing was skipped (remote providers are checked with a chat request only). */
  skipped?: boolean;
  reachable: boolean;
  status?: ProbeStatus;
  /** Why the server could not be reached: no answer in time, or the connection failed (not running, wrong port, no host access). */
  failure?: 'timeout' | 'network';
  serverVersion?: string;
  /** The configured model is installed or loaded. Undefined when the server cannot tell. */
  modelAvailable?: boolean;
  availableModels?: string[];
  /** The server reports tool-calling support for the model. Undefined when unknown. */
  supportsTools?: boolean;
  /** The model can emit separate reasoning ("thinking"), e.g. Qwen3. */
  supportsThinking?: boolean;
  /** The model's trained context length. */
  contextLength?: number;
  /**
   * The context the server actually runs it with, when it says: Ollama's
   * loaded context (/api/ps) or else num_ctx from the model's parameters.
   * Usually much smaller than `contextLength` (e.g. 4096 against 40960).
   */
  runtimeContext?: number;
  /** Ollama has the model loaded in memory now (/api/ps). */
  loaded?: boolean;
  problems: string[];
  /** Advice that does not stop a task (e.g. a small runtime context). */
  notes?: string[];
}

/** Below this runtime context, agent prompts (about 2,500–6,000 tokens with the page) risk being cut. */
export const SMALL_RUNTIME_CONTEXT = 8_192;

export type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;

type JsonReply = { status: number; body: unknown } | { failure: 'timeout' | 'network' };
const failed = (r: JsonReply): r is { failure: 'timeout' | 'network' } => 'failure' in r;

async function getJson(fetchFn: ProbeFetch, url: string, timeoutMs: number, init: RequestInit = {}): Promise<JsonReply> {
  const ctrl = new AbortController();
  const exchange = async () => {
    const res = await fetchFn(url, { ...init, signal: ctrl.signal, redirect: 'manual' });
    if (!res.ok) {
      // Health and capability checks need only the status on failure.
      void res.body?.cancel().catch(() => undefined);
      return { status: res.status, body: undefined };
    }
    const body: unknown = await res.json().catch(() => undefined);
    return { status: res.status, body };
  };
  try {
    return await withTimeout(exchange(), timeoutMs, 'Local provider metadata');
  } catch (e) {
    ctrl.abort();
    return { failure: e instanceof AgentError && e.code === 'TIMEOUT' ? 'timeout' : 'network' };
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Ollama model names: "llama3.1" means "llama3.1:latest"; case does not matter. */
export const sameOllamaModel = (a: string, b: string) => {
  const n = (s: string) => {
    const t = s.trim().toLowerCase();
    return t.includes(':') ? t : `${t}:latest`;
  };
  return n(a) === n(b);
};

export interface ProbeOptions {
  timeoutMs?: number;
  /** This extension's origin (chrome-extension://<id>), named in the OLLAMA_ORIGINS advice. */
  extensionOrigin?: string;
  /**
   * Whether the extension may reach the server's host at all. False: the
   * browser blocks the request before it leaves (it looks like a CORS error).
   */
  hostAccess?: boolean;
  /**
   * Whether the extension's requests to this Ollama go over its native `/api/chat` (#174 PERF-02/25), which sends the
   * profile's context window with every request. Default: yes for an Ollama on this machine, unless a fallback to
   * `/v1` was recorded for its origin (the same choice as providerFactory.buildProvider).
   */
  nativeTransport?: boolean;
}

/** The OLLAMA_ORIGINS advice for a 403 from Ollama: it refuses requests from origins it does not allow. */
export function ollamaOriginAdvice(extensionOrigin?: string): string {
  const origin = extensionOrigin ?? 'chrome-extension://<extension id>';
  return `Ollama refused this extension's origin (HTTP 403). Allow it and restart Ollama: on macOS run \`launchctl setenv OLLAMA_ORIGINS "${origin}"\` and quit and reopen the Ollama app, or start the server with \`OLLAMA_ORIGINS="${origin}" ollama serve\`.`;
}

function unreachable(kind: LocalProviderKind, origin: string, r: { failure: 'timeout' | 'network' }, o: ProbeOptions): ProviderProbe {
  const info = INFO[kind];
  const why =
    o.hostAccess === false
      ? `The extension has no access to ${origin}, so the browser blocks the request (it looks like a CORS error). Press Save in Settings → Model provider and allow access to the local server.`
      : r.failure === 'timeout'
        ? `${info.name} at ${origin} did not answer within ${Math.round((o.timeoutMs ?? 5_000) / 1000)} s. It may be busy loading a model; try again in a moment.`
        : `${info.name} is not reachable at ${origin}. ${info.startHint}`;
  return { kind, reachable: false, status: 'not_running', failure: r.failure, problems: [why] };
}

/** Facts Ollama's /api/show gives about one model. */
function ollamaShowFacts(body: unknown): Omit<LocalModelInfo, 'name'> & { runtimeContext?: number } {
  const out: Omit<LocalModelInfo, 'name'> & { runtimeContext?: number } = {};
  if (!isObj(body)) return out;
  const caps = body.capabilities;
  if (Array.isArray(caps)) {
    out.supportsTools = caps.includes('tools');
    out.supportsThinking = caps.includes('thinking');
    out.supportsVision = caps.includes('vision');
  }
  const mi = body.model_info;
  if (isObj(mi)) {
    const ctx = Object.entries(mi).find(([k, v]) => k.endsWith('.context_length') && typeof v === 'number');
    if (ctx) out.contextLength = ctx[1] as number;
  }
  const params = typeof body.parameters === 'string' ? body.parameters : '';
  const numCtx = /^\s*num_ctx\s+(\d+)\s*$/m.exec(params);
  if (numCtx) out.runtimeContext = Number(numCtx[1]);
  const det = body.details;
  if (isObj(det)) {
    if (typeof det.parameter_size === 'string') out.parameterSize = det.parameter_size;
    if (typeof det.family === 'string') out.family = det.family;
  }
  return out;
}

const showModel = (fetchFn: ProbeFetch, origin: string, model: string, timeoutMs: number) =>
  getJson(fetchFn, `${origin}/api/show`, timeoutMs, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) });

/**
 * Asks a local server what it can do. Never sends a prompt. Remote providers
 * are not probed (their capability endpoints differ and may cost money).
 */
export async function probeProvider(config: Pick<ModelProviderConfig, 'baseUrl' | 'model'>, fetchFn: ProbeFetch = (u, i) => fetch(u, i), options: number | ProbeOptions = {}): Promise<ProviderProbe> {
  const o: ProbeOptions = typeof options === 'number' ? { timeoutMs: options } : options;
  const timeoutMs = o.timeoutMs ?? 5_000;
  const local = detectLocalProvider(config.baseUrl);
  if (!local) return { kind: 'remote', skipped: true, reachable: true, status: 'remote', problems: [] };
  const problems: string[] = [];
  const info = INFO[local.kind];

  if (local.kind === 'ollama') {
    const tags = await getJson(fetchFn, `${local.origin}/api/tags`, timeoutMs);
    if (failed(tags)) return unreachable('ollama', local.origin, tags, o);
    if (tags.status === 403) return { kind: 'ollama', reachable: true, status: 'origin_blocked', problems: [ollamaOriginAdvice(o.extensionOrigin)] };
    if (tags.status < 200 || tags.status >= 300 || !isObj(tags.body) || !Array.isArray(tags.body.models)) {
      return { kind: 'ollama', reachable: true, status: 'error', problems: [`Ollama's model catalogue at ${local.origin}/api/tags did not return a valid model list (HTTP ${tags.status}). Check the server address.`] };
    }
    const models = tags.body.models.flatMap((m) => (isObj(m) && typeof m.name === 'string' ? [m.name] : []));
    const probe: ProviderProbe = { kind: 'ollama', reachable: true, availableModels: models, problems };
    if (!config.model.trim()) {
      probe.status = 'model_missing';
      problems.push(models.length ? 'Choose one of the installed models.' : `No model is installed. ${info.pullHint('qwen3:8b')}`);
      return probe;
    }
    probe.modelAvailable = models.some((m) => sameOllamaModel(m, config.model));
    if (!probe.modelAvailable) {
      probe.status = 'model_missing';
      problems.push(`Model "${config.model}" is not installed. ${info.pullHint(config.model)}${models.length ? ` Installed: ${models.slice(0, 8).join(', ')}.` : ''}`);
      return probe;
    }
    // The catalogue is the preflight. The remaining reads are independent metadata for this installed model.
    const [version, show, ps] = await Promise.all([
      getJson(fetchFn, `${local.origin}/api/version`, timeoutMs),
      showModel(fetchFn, local.origin, config.model, timeoutMs),
      getJson(fetchFn, `${local.origin}/api/ps`, timeoutMs),
    ]);
    if (!failed(version) && isObj(version.body) && typeof version.body.version === 'string') probe.serverVersion = version.body.version;
    if (failed(show)) {
      return { ...probe, status: 'not_running', failure: show.failure, problems: ['Ollama listed the model, but its capability check did not finish. Check that the local server is responding, then retry.'] };
    }
    // Chrome sends an Origin header with POST but not with the extension's GET: Ollama's origin check shows here first.
    if (show.status === 403) return { ...probe, status: 'origin_blocked', problems: [ollamaOriginAdvice(o.extensionOrigin)] };
    if (isObj(show.body)) {
      const f = ollamaShowFacts(show.body);
      if (f.supportsTools !== undefined) probe.supportsTools = f.supportsTools;
      if (f.supportsThinking !== undefined) probe.supportsThinking = f.supportsThinking;
      if (f.contextLength !== undefined) probe.contextLength = f.contextLength;
      if (f.runtimeContext !== undefined) probe.runtimeContext = f.runtimeContext;
    }
    // What the server allocated for the loaded model wins over the model's parameters (#144: 4096 loaded, 40960 maximum).
    if (!failed(ps) && isObj(ps.body) && Array.isArray(ps.body.models)) {
      const running = (ps.body.models as unknown[]).find((m) => isObj(m) && (sameOllamaModel(String(m.name ?? ''), config.model) || sameOllamaModel(String(m.model ?? ''), config.model)));
      probe.loaded = !!running;
      if (isObj(running) && typeof running.context_length === 'number' && running.context_length > 0) probe.runtimeContext = running.context_length;
    }
    if (probe.runtimeContext !== undefined && probe.runtimeContext < SMALL_RUNTIME_CONTEXT) {
      const loaded = `Ollama runs this model with a ${probe.runtimeContext}-token context${probe.contextLength ? ` (the model supports ${probe.contextLength})` : ''}.`;
      const native = o.nativeTransport ?? !nativeFallbackFor(local.origin);
      probe.notes = [
        native
          ? // Native /api/chat sends num_ctx per request: the server's default (OLLAMA_CONTEXT_LENGTH) does not decide it.
            `${loaded} The extension sets the context with each request; agent prompts with a page take about 2,500–6,000 tokens, and a prompt that does not fit is compressed or refused, never cut silently. For more room, raise Settings → Performance → Context window (for example 16384).`
          : `${loaded} Agent prompts with a page take about 2,500–6,000 tokens; a longer prompt is cut without an error. For more room, set OLLAMA_CONTEXT_LENGTH=16384 (Ollama app settings, or launchctl setenv OLLAMA_CONTEXT_LENGTH 16384) and restart Ollama.`,
      ];
    }
    if (probe.supportsTools === false) problems.push(`Model "${config.model}" does not support tool calling, which the agent requires. Choose a model with the "tools" capability (for example qwen3:8b).`);
    probe.status = probe.supportsTools === false ? 'no_tools' : 'ready';
    return probe;
  }

  if (local.kind === 'llamacpp') {
    const health = await getJson(fetchFn, `${local.origin}/health`, timeoutMs);
    if (failed(health)) return unreachable('llamacpp', local.origin, health, o);
    const probe: ProviderProbe = { kind: 'llamacpp', reachable: true, status: 'ready', problems };
    if (health.status === 503) {
      return { ...probe, status: 'loading', problems: ['The llama.cpp server is still loading its model; try again in a moment.'] };
    }
    if (health.status < 200 || health.status >= 300) {
      return { ...probe, status: 'error', problems: [`The llama.cpp server reported HTTP ${health.status} on /health.`] };
    }
    const [props, models] = await Promise.all([
      getJson(fetchFn, `${local.origin}/props`, timeoutMs),
      getJson(fetchFn, `${local.origin}/v1/models`, timeoutMs),
    ]);
    if (!failed(props) && props.status < 400 && isObj(props.body)) {
      const gen = props.body.default_generation_settings;
      const nCtx = isObj(gen) ? gen.n_ctx : undefined;
      if (typeof nCtx === 'number') {
        probe.contextLength = nCtx;
        probe.runtimeContext = nCtx;
      }
      const caps = props.body.chat_template_caps;
      if (isObj(caps) && typeof caps.supports_tools === 'boolean') probe.supportsTools = caps.supports_tools;
    }
    if (!failed(models) && models.status < 400 && isObj(models.body) && Array.isArray(models.body.data)) {
      probe.availableModels = models.body.data.flatMap((m) => (isObj(m) && typeof m.id === 'string' ? [m.id] : []));
    }
    if (probe.supportsTools === false) {
      problems.push('The loaded chat template does not support tool calling. Start llama-server with --jinja and a model whose template supports tools.');
      probe.status = 'no_tools';
    }
    return probe;
  }

  const models = await getJson(fetchFn, `${config.baseUrl.replace(/\/+$/, '')}/models`, timeoutMs);
  if (failed(models)) return unreachable('local', local.origin, models, o);
  const probe: ProviderProbe = { kind: 'local', reachable: true, status: 'ready', problems };
  if (models.status < 400 && isObj(models.body) && Array.isArray(models.body.data)) {
    probe.availableModels = models.body.data.flatMap((m) => (isObj(m) && typeof m.id === 'string' ? [m.id] : []));
    probe.modelAvailable = probe.availableModels.includes(config.model);
    if (!probe.modelAvailable) {
      probe.status = 'model_missing';
      problems.push(`Model "${config.model}" is not listed by the server.${probe.availableModels.length ? ` It lists: ${probe.availableModels.slice(0, 8).join(', ')}.` : ''}`);
    }
  }
  return probe;
}

export interface LocalModelList {
  kind: LocalProviderKind;
  reachable: boolean;
  status: ProbeStatus;
  models: LocalModelInfo[];
  problems: string[];
}

/** Most models whose details are read (one /api/show each). */
const MAX_DETAILED_MODELS = 40;

/**
 * Installed-model discovery for the model dropdown. Never sends a prompt.
 * Ollama models carry their capabilities (one /api/show each); other servers
 * only list names.
 */
export async function listLocalModels(baseUrl: string, fetchFn: ProbeFetch = (u, i) => fetch(u, i), options: ProbeOptions = {}): Promise<LocalModelList> {
  const local = detectLocalProvider(baseUrl);
  if (!local) return { kind: 'local', reachable: false, status: 'remote', models: [], problems: ['Model discovery is for local servers (localhost) only.'] };
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (local.kind === 'ollama') {
    const tags = await getJson(fetchFn, `${local.origin}/api/tags`, timeoutMs);
    if (failed(tags)) {
      const u = unreachable('ollama', local.origin, tags, options);
      return { kind: 'ollama', reachable: false, status: 'not_running', models: [], problems: u.problems };
    }
    if (tags.status === 403) return { kind: 'ollama', reachable: true, status: 'origin_blocked', models: [], problems: [ollamaOriginAdvice(options.extensionOrigin)] };
    if (tags.status >= 400) return { kind: 'ollama', reachable: true, status: 'error', models: [], problems: [`Ollama answered HTTP ${tags.status}.`] };
    const raw = isObj(tags.body) && Array.isArray(tags.body.models) ? tags.body.models.filter(isObj) : [];
    const models: LocalModelInfo[] = raw.flatMap((m) => {
      if (typeof m.name !== 'string') return [];
      const info: LocalModelInfo = { name: m.name };
      if (typeof m.size === 'number') info.sizeBytes = m.size;
      const det = m.details;
      if (isObj(det)) {
        if (typeof det.parameter_size === 'string') info.parameterSize = det.parameter_size;
        if (typeof det.family === 'string') info.family = det.family;
      }
      return [info];
    });
    for (const m of models.slice(0, MAX_DETAILED_MODELS)) {
      const show = await showModel(fetchFn, local.origin, m.name, timeoutMs);
      if (!failed(show) && show.status === 403) return { kind: 'ollama', reachable: true, status: 'origin_blocked', models, problems: [ollamaOriginAdvice(options.extensionOrigin)] };
      if (failed(show) || show.status >= 400) continue;
      const { runtimeContext: _r, ...facts } = ollamaShowFacts(show.body);
      Object.assign(m, facts);
    }
    models.sort((a, b) => Number(b.supportsTools === true) - Number(a.supportsTools === true) || a.name.localeCompare(b.name));
    return { kind: 'ollama', reachable: true, status: 'ready', models, problems: models.length ? [] : [`No model is installed. ${INFO.ollama.pullHint('qwen3:8b')}`] };
  }
  const probe = await probeProvider({ baseUrl, model: '' }, fetchFn, options);
  return {
    kind: local.kind,
    reachable: probe.reachable,
    status: probe.reachable ? (probe.status === 'model_missing' ? 'ready' : (probe.status ?? 'ready')) : 'not_running',
    models: (probe.availableModels ?? []).map((name) => ({ name, ...(probe.supportsTools !== undefined && { supportsTools: probe.supportsTools }) })),
    problems: probe.reachable ? probe.problems.filter((p) => !p.startsWith('Model ""')) : probe.problems,
  };
}


/* PERF-04: installed models for routing ------------------------------- */

/** How long the installed set is reused before `/api/tags` is read again (per worker). */
export const INSTALLED_MODELS_TTL_MS = 60_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const installedCache = new Map<string, { at: number; models: ReadonlySet<string> }>();
const installedRequests = new Map<string, Promise<ReadonlySet<string> | undefined>>();

/** Tests only. */
export function clearInstalledModelsCache(): void {
  installedCache.clear();
  installedRequests.clear();
}

/**
 * The model names an Ollama on this machine has installed (`GET /api/tags`; no prompt, no `/api/show`), for model
 * routing (#174 PERF-04). Loopback only (`localhost`, 127.0.0.1, ::1): any other base URL, an unreachable server or a
 * non-Ollama answer gives undefined, and routing then keeps the configured model. Cached per origin for
 * {@link INSTALLED_MODELS_TTL_MS}; a failure is not cached.
 */
export async function installedOllamaModels(baseUrl: string, fetchFn: ProbeFetch = (u, i) => fetch(u, i), options: { now?: number; timeoutMs?: number; ttlMs?: number } = {}): Promise<ReadonlySet<string> | undefined> {
  const local = detectLocalProvider(baseUrl);
  if (!local || local.kind !== 'ollama' || !LOOPBACK_HOSTS.has(new URL(local.origin).hostname)) return undefined;
  const now = options.now ?? Date.now();
  const hit = installedCache.get(local.origin);
  if (hit && now - hit.at < (options.ttlMs ?? INSTALLED_MODELS_TTL_MS)) return hit.models;
  const pending = installedRequests.get(local.origin);
  if (pending) return pending;
  const request = getJson(fetchFn, `${local.origin}/api/tags`, options.timeoutMs ?? 2_000).then((tags) => {
    if (failed(tags) || tags.status >= 400 || !isObj(tags.body) || !Array.isArray(tags.body.models)) return undefined;
    const models = new Set(tags.body.models.filter(isObj).flatMap((m) => (typeof m.name === 'string' ? [m.name] : typeof m.model === 'string' ? [m.model] : [])));
    if (installedRequests.get(local.origin) === request) installedCache.set(local.origin, { at: now, models });
    return models;
  });
  installedRequests.set(local.origin, request);
  try {
    return await request;
  } finally {
    if (installedRequests.get(local.origin) === request) installedRequests.delete(local.origin);
  }
}

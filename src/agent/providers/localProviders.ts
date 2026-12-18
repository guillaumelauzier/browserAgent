import type { ModelProviderConfig } from '../types';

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
    startHint: 'Start it (for example with `ollama serve`) and allow the extension\'s origin (OLLAMA_ORIGINS), then press Resume.',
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

export interface ProviderProbe {
  kind: LocalProviderKind | 'remote';
  /** Probing was skipped (remote providers are checked with a chat request only). */
  skipped?: boolean;
  reachable: boolean;
  /** The configured model is installed or loaded. Undefined when the server cannot tell. */
  modelAvailable?: boolean;
  availableModels?: string[];
  /** The server reports tool-calling support for the model. Undefined when unknown. */
  supportsTools?: boolean;
  contextLength?: number;
  problems: string[];
}

export type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;

async function getJson(fetchFn: ProbeFetch, url: string, timeoutMs: number, init: RequestInit = {}): Promise<{ status: number; body: unknown } | undefined> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: ctrl.signal });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  } catch {
    return undefined;
  } finally {
    clearTimeout(t);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Ollama model names: "llama3.1" means "llama3.1:latest". */
const sameOllamaModel = (a: string, b: string) => {
  const n = (s: string) => (s.includes(':') ? s : `${s}:latest`);
  return n(a) === n(b);
};

/**
 * Asks a local server what it can do. Never sends a prompt. Remote providers
 * are not probed (their capability endpoints differ and may cost money).
 */
export async function probeProvider(config: Pick<ModelProviderConfig, 'baseUrl' | 'model'>, fetchFn: ProbeFetch = (u, i) => fetch(u, i), timeoutMs = 5_000): Promise<ProviderProbe> {
  const local = detectLocalProvider(config.baseUrl);
  if (!local) return { kind: 'remote', skipped: true, reachable: true, problems: [] };
  const problems: string[] = [];
  const info = INFO[local.kind];

  if (local.kind === 'ollama') {
    const tags = await getJson(fetchFn, `${local.origin}/api/tags`, timeoutMs);
    if (!tags || tags.status >= 400) return { kind: 'ollama', reachable: false, problems: [`${info.name} is not reachable at ${local.origin}. ${info.startHint}`] };
    const models = isObj(tags.body) && Array.isArray(tags.body.models) ? tags.body.models.flatMap((m) => (isObj(m) && typeof m.name === 'string' ? [m.name] : [])) : [];
    const probe: ProviderProbe = { kind: 'ollama', reachable: true, availableModels: models, problems };
    probe.modelAvailable = models.some((m) => sameOllamaModel(m, config.model));
    if (!probe.modelAvailable) {
      problems.push(`Model "${config.model}" is not installed. ${info.pullHint(config.model)}`);
      return probe;
    }
    const show = await getJson(fetchFn, `${local.origin}/api/show`, timeoutMs, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: config.model }) });
    if (show && show.status < 400 && isObj(show.body)) {
      const caps = show.body.capabilities;
      if (Array.isArray(caps)) probe.supportsTools = caps.includes('tools');
      const mi = show.body.model_info;
      if (isObj(mi)) {
        const ctx = Object.entries(mi).find(([k, v]) => k.endsWith('.context_length') && typeof v === 'number');
        if (ctx) probe.contextLength = ctx[1] as number;
      }
    }
    if (probe.supportsTools === false) problems.push(`Model "${config.model}" does not support tool calling, which the agent requires. Choose a model with the "tools" capability.`);
    return probe;
  }

  if (local.kind === 'llamacpp') {
    const health = await getJson(fetchFn, `${local.origin}/health`, timeoutMs);
    if (!health) return { kind: 'llamacpp', reachable: false, problems: [`${info.name} is not reachable at ${local.origin}. ${info.startHint}`] };
    const probe: ProviderProbe = { kind: 'llamacpp', reachable: true, problems };
    if (health.status === 503) problems.push('The llama.cpp server is still loading its model; try again in a moment.');
    else if (health.status >= 400) problems.push(`The llama.cpp server reported HTTP ${health.status} on /health.`);
    const props = await getJson(fetchFn, `${local.origin}/props`, timeoutMs);
    if (props && props.status < 400 && isObj(props.body)) {
      const gen = props.body.default_generation_settings;
      const nCtx = isObj(gen) ? gen.n_ctx : undefined;
      if (typeof nCtx === 'number') probe.contextLength = nCtx;
      const caps = props.body.chat_template_caps;
      if (isObj(caps) && typeof caps.supports_tools === 'boolean') probe.supportsTools = caps.supports_tools;
    }
    const models = await getJson(fetchFn, `${local.origin}/v1/models`, timeoutMs);
    if (models && models.status < 400 && isObj(models.body) && Array.isArray(models.body.data)) {
      probe.availableModels = models.body.data.flatMap((m) => (isObj(m) && typeof m.id === 'string' ? [m.id] : []));
    }
    if (probe.supportsTools === false) problems.push('The loaded chat template does not support tool calling. Start llama-server with --jinja and a model whose template supports tools.');
    return probe;
  }

  const models = await getJson(fetchFn, `${config.baseUrl.replace(/\/+$/, '')}/models`, timeoutMs);
  if (!models) return { kind: 'local', reachable: false, problems: [`${info.name} is not reachable at ${local.origin}. ${info.startHint}`] };
  const probe: ProviderProbe = { kind: 'local', reachable: true, problems };
  if (models.status < 400 && isObj(models.body) && Array.isArray(models.body.data)) {
    probe.availableModels = models.body.data.flatMap((m) => (isObj(m) && typeof m.id === 'string' ? [m.id] : []));
    probe.modelAvailable = probe.availableModels.includes(config.model);
    if (!probe.modelAvailable) problems.push(`Model "${config.model}" is not listed by the server.`);
  }
  return probe;
}

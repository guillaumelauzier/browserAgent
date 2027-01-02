/**
 * Connection health of the configured model provider, for the side panel's
 * status and for the check before a task starts (local servers only).
 *
 * A local server (Ollama, llama.cpp, LM Studio) is probed with its own
 * endpoints, never with a prompt: is it running, does it accept this
 * extension's origin, is the model installed, can it call tools. A task does
 * not start until that holds, so it never meets a missing model halfway
 * through. Remote providers are not probed (their checks may cost money).
 *
 * A successful probe is cached for a short time, and a failed one is not
 * cached at all, so a server that was just started is seen at once.
 */
import { AgentError } from '../../shared/types/results';
import { clearRoutingUnavailable } from './routing';
import type { ModelProviderConfig } from '../types';
import { detectLocalProvider, listLocalModels, probeProvider, type LocalModelList, type LocalProviderKind, type ProbeFetch, type ProbeStatus, type ProviderProbe } from './localProviders';

/** The connection as the side panel shows it. Never a key; the base URL is the user's own setting. */
export interface ProviderStatusView {
  configured: boolean;
  /** 'remote' for a cloud provider (not probed). */
  kind?: LocalProviderKind | 'remote';
  baseUrl?: string;
  model?: string;
  localOnly: boolean;
  status: ProbeStatus | 'not_configured';
  failure?: ProviderProbe['failure'];
  problems: string[];
  checkedAt?: number;
  serverVersion?: string;
  supportsTools?: boolean;
  supportsThinking?: boolean;
  contextLength?: number;
  runtimeContext?: number;
  loaded?: boolean;
  notes?: string[];
  availableModels?: string[];
}

export interface ProviderHealthDeps {
  getConfig: () => Promise<ModelProviderConfig>;
  fetchFn?: ProbeFetch;
  /** chrome-extension://<id>. */
  extensionOrigin?: string;
  /** Whether the extension holds host access to an origin (chrome.permissions.contains). */
  hostAccess?: (origin: string) => Promise<boolean>;
  now?: () => number;
  /** How long a ready result is trusted. */
  ttlMs?: number;
  timeoutMs?: number;
}

/** Problems that keep a task from starting: anything but a ready (or remote) server. */
const BLOCKING: ReadonlySet<ProbeStatus> = new Set(['not_running', 'origin_blocked', 'model_missing', 'no_tools', 'loading', 'error']);

/** The error a probe status becomes when a task would start; its details classify it like a failed request. */
export function preflightError(probe: Pick<ProviderProbe, 'status' | 'problems' | 'failure'>): AgentError {
  const text = `${probe.problems.join(' ') || 'The local model server is not ready.'} The task was not started.`;
  switch (probe.status) {
    case 'not_running':
      return new AgentError('MODEL_ERROR', text, true, { reason: probe.failure === 'timeout' ? 'timeout' : 'offline', preflight: true });
    case 'origin_blocked':
      return new AgentError('MODEL_ERROR', text, false, { status: 403, reason: 'http', preflight: true });
    case 'model_missing':
      return new AgentError('MODEL_ERROR', text, false, { status: 404, reason: 'http', preflight: true });
    case 'no_tools':
      return new AgentError('PROVIDER_NOT_CONFIGURED', text, false, { preflight: true });
    default:
      return new AgentError('MODEL_ERROR', text, true, { status: 503, reason: 'http', preflight: true });
  }
}

export class ProviderHealth {
  private cache?: { key: string; at: number; view: ProviderStatusView };
  private pending?: { key: string; probe: Promise<ProviderStatusView> };
  private readonly now: () => number;

  constructor(private readonly d: ProviderHealthDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Forgets the cached result (the settings changed, or a request failed). */
  invalidate(): void {
    delete this.cache;
    delete this.pending;
  }

  /** The current status; probes a local server unless a recent ready result exists (or `force`). */
  async status(force = false): Promise<ProviderStatusView> {
    return this.statusFor(await this.d.getConfig(), force);
  }

  private async statusFor(c: Awaited<ReturnType<ProviderHealthDeps['getConfig']>>, force: boolean): Promise<ProviderStatusView> {
    const localOnly = c.localOnly === true;
    if (!c.baseUrl || !c.model) {
      return { configured: false, localOnly, status: 'not_configured', problems: ['Choose a model provider and a model in Settings → Model provider.'] };
    }
    const local = detectLocalProvider(c.baseUrl);
    const base = { configured: true, baseUrl: c.baseUrl, model: c.model, localOnly };
    if (!local) {
      if (localOnly) return { ...base, kind: 'remote', status: 'error', problems: [localOnlyRefusal(c.baseUrl)] };
      return { ...base, kind: 'remote', status: 'remote', problems: [] };
    }
    const key = `${c.baseUrl}\n${c.model}\n${localOnly}`;
    const t = this.now();
    if (!force && this.cache && this.cache.key === key && t - this.cache.at < (this.d.ttlMs ?? 60_000)) return this.cache.view;
    if (!force && this.pending?.key === key) return this.pending.probe;
    const pending = { key, probe: this.inspect(base, local, c, t) };
    this.pending = pending;
    try {
      const view = await pending.probe;
      // A newer probe or settings invalidation must win over a late result.
      if (this.pending === pending) this.cache = view.status === 'ready' ? { key, at: t, view } : undefined;
      return view;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }

  private async inspect(
    base: Pick<ProviderStatusView, 'configured' | 'baseUrl' | 'model' | 'localOnly'>,
    local: NonNullable<ReturnType<typeof detectLocalProvider>>,
    c: Awaited<ReturnType<ProviderHealthDeps['getConfig']>>,
    t: number,
  ): Promise<ProviderStatusView> {
    const hostAccess = this.d.hostAccess ? await this.d.hostAccess(local.origin).catch(() => undefined) : undefined;
    const probe = await probeProvider(c, this.d.fetchFn, {
      ...(this.d.timeoutMs !== undefined && { timeoutMs: this.d.timeoutMs }),
      ...(this.d.extensionOrigin && { extensionOrigin: this.d.extensionOrigin }),
      ...(hostAccess !== undefined && { hostAccess }),
    });
    return {
      ...base,
      kind: probe.kind,
      status: probe.status ?? (probe.reachable ? 'ready' : 'not_running'),
      problems: probe.problems,
      ...(probe.failure && { failure: probe.failure }),
      checkedAt: t,
      ...(probe.serverVersion && { serverVersion: probe.serverVersion }),
      ...(probe.supportsTools !== undefined && { supportsTools: probe.supportsTools }),
      ...(probe.supportsThinking !== undefined && { supportsThinking: probe.supportsThinking }),
      ...(probe.contextLength !== undefined && { contextLength: probe.contextLength }),
      ...(probe.runtimeContext !== undefined && { runtimeContext: probe.runtimeContext }),
      ...(probe.loaded !== undefined && { loaded: probe.loaded }),
      ...(probe.notes?.length && { notes: probe.notes }),
      ...(probe.availableModels && { availableModels: probe.availableModels }),
    };
  }

  /**
   * Before a task starts or resumes: a local server must be running, accept
   * this extension, have the model and support tool calling. Throws with
   * actionable advice otherwise; remote providers pass unprobed. `fresh` ignores a cached
   * result (a resume after a failure).
   */
  async preflight(opts: { fresh?: boolean } = {}): Promise<void> {
    const c = await this.d.getConfig();
    if (c.localOnly && c.baseUrl && !detectLocalProvider(c.baseUrl)) throw new AgentError('PROVIDER_NOT_CONFIGURED', localOnlyRefusal(c.baseUrl));
    if (!c.baseUrl || !detectLocalProvider(c.baseUrl)) return;
    const v = await this.statusFor(c, opts.fresh === true);
    // An explicit successful reconnect can reconsider previously failed role models on this server.
    if (opts.fresh && v.status === 'ready') clearRoutingUnavailable(c.baseUrl);
    if (v.status !== 'not_configured' && BLOCKING.has(v.status as ProbeStatus)) {
      // A failed check is never cached: the next attempt probes again.
      throw preflightError({ status: v.status as ProbeStatus, problems: v.problems, ...(v.failure && { failure: v.failure }) });
    }
  }

  /** Installed-model discovery for any local base URL (the one being edited, before it is saved). */
  async models(baseUrl: string): Promise<LocalModelList> {
    const local = detectLocalProvider(baseUrl);
    const hostAccess = local && this.d.hostAccess ? await this.d.hostAccess(local.origin).catch(() => undefined) : undefined;
    return listLocalModels(baseUrl, this.d.fetchFn, {
      ...(this.d.timeoutMs !== undefined && { timeoutMs: this.d.timeoutMs }),
      ...(this.d.extensionOrigin && { extensionOrigin: this.d.extensionOrigin }),
      ...(hostAccess !== undefined && { hostAccess }),
    });
  }
}

export function localOnlyRefusal(baseUrl: string): string {
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* keep as typed */
  }
  return `Local-only inference is on, so nothing is sent to ${host}. Choose a local server (localhost) in Settings → Model provider, or turn local-only off.`;
}

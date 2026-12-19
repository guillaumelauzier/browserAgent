import { AgentError } from '../../shared/types/results';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import type { ProviderStore } from './ProviderStore';
import type { ModelProvider, ModelProviderConfig } from '../types';
import { detectLocalProvider, installedOllamaModels, probeProvider, type ProbeFetch, type ProviderProbe } from './localProviders';
import { withModelRouting, type RoutingSettings } from './routing';
import { localOnlyRefusal } from './ProviderHealth';
import { withRequestPolicy } from './requestPolicy';
import { OllamaNativeProvider, usesOllamaNative, type NativeRuntime } from './OllamaNativeProvider';
import type { BoundCredential } from '../../security/credentials';
import type { FetchFn } from './OpenAICompatibleProvider';

export interface ProviderBuildOptions {
  extensionOrigin?: string;
  maxRetries?: number;
  /**
   * The performance profile's `numCtx` and `keepAliveMinutes`, read per request by the Ollama native transport
   * (#174 PERF-16, PERF-25). Absent: Balanced (8192 tokens, 10 minutes).
   */
  runtime?: () => NativeRuntime | Promise<NativeRuntime>;
  fetchFn?: FetchFn;
  /**
   * PERF-04: model routing settings (the profile's `routeModels`, its name and the imported qualification record),
   * read per request. Absent: the single configured model, as before.
   */
  routing?: () => RoutingSettings | Promise<RoutingSettings>;
  /** PERF-04, tests: the installed models. Default: `/api/tags` of a loopback Ollama, cached per worker. */
  installedModels?: () => Promise<ReadonlySet<string> | undefined>;
}

/**
 * The client for a configuration, with its per-phase request policy (#144). An Ollama on this machine (detected by
 * its port, 11434) gets the native `/api/chat` transport, which falls back to its `/v1` endpoint when unavailable
 * (#174 PERF-02); every other server the OpenAI-compatible client. Local servers keep generating after a timeout,
 * so a timed-out request to them is never resent.
 */
export function buildProvider(config: ModelProviderConfig, key: string | BoundCredential | undefined, opts: ProviderBuildOptions = {}): ModelProvider {
  const local = detectLocalProvider(config.baseUrl);
  const maxRetries = opts.maxRetries ?? 2;
  const single = (c: ModelProviderConfig): ModelProvider => {
    const inner = usesOllamaNative(c.baseUrl)
      ? new OllamaNativeProvider(c, key, opts.fetchFn, { maxRetries, ...(opts.extensionOrigin && { extensionOrigin: opts.extensionOrigin }), ...(opts.runtime && { runtime: opts.runtime }) })
      : new OpenAICompatibleProvider(c, key, opts.fetchFn, maxRetries, !local, opts.extensionOrigin);
    return withRequestPolicy(inner, c);
  };
  if (!opts.routing) return single(config);
  // PERF-04: one origin. A routed model is the configured provider with only `model` changed (same base URL,
  // local-only rule, credential binding, limits and request policy).
  return withModelRouting(config, (model) => single({ ...config, model }), {
    settings: opts.routing,
    installed: opts.installedModels ?? (() => installedOllamaModels(config.baseUrl, opts.fetchFn)),
  });
}

/**
 * Builds a provider from stored settings, or fails with PROVIDER_NOT_CONFIGURED.
 * There is exactly one provider: a failure is reported, never answered by
 * another (cloud) provider. With local-only on, a non-local base URL is refused.
 */
export async function createProvider(store: Pick<ProviderStore, 'getConfig' | 'getCredential'>, opts: Omit<ProviderBuildOptions, 'fetchFn'> = {}): Promise<ModelProvider> {
  const [config, key] = await Promise.all([store.getConfig(), store.getCredential()]);
  if (!config.baseUrl || !config.model) {
    throw new AgentError('PROVIDER_NOT_CONFIGURED', 'Configure a model provider (base URL and model) in Settings → Model provider.');
  }
  const local = detectLocalProvider(config.baseUrl);
  if (config.localOnly && !local) throw new AgentError('PROVIDER_NOT_CONFIGURED', localOnlyRefusal(config.baseUrl));
  // Local servers (Ollama, llama.cpp) keep generating after a timeout: never resend a timed-out request to them.
  // Each request gets the limits and reasoning of its phase (#144); Ollama gets its native transport (PERF-02).
  return buildProvider(config, key, opts);
}

export interface ProviderTestResult {
  latencyMs: number;
  reply: string;
  /** Local servers only: what the server reports about itself. */
  probe?: ProviderProbe;
}

/**
 * Round-trip check used by the Settings "Test connection" button. With a config,
 * a local server is probed first; if it is unreachable or lacks the model, no
 * chat request is sent.
 */
export async function testProvider(provider: ModelProvider, config?: Pick<ModelProviderConfig, 'baseUrl' | 'model'>, fetchFn?: ProbeFetch): Promise<ProviderTestResult> {
  let probe: ProviderProbe | undefined;
  if (config && detectLocalProvider(config.baseUrl)) {
    probe = await probeProvider(config, fetchFn);
    if (!probe.reachable || probe.modelAvailable === false) return { latencyMs: 0, reply: '(not sent)', probe };
  }
  const t = Date.now();
  const res = await provider.complete({ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxTokens: 10 });
  const c = res.message.content;
  return { latencyMs: Date.now() - t, reply: (typeof c === 'string' ? c : '').trim().slice(0, 100) || '(empty reply)', ...(probe && { probe }) };
}

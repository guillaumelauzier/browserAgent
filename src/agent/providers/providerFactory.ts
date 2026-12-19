import { AgentError } from '../../shared/types/results';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import type { ProviderStore } from './ProviderStore';
import type { ModelProvider, ModelProviderConfig } from '../types';
import { detectLocalProvider, probeProvider, type ProbeFetch, type ProviderProbe } from './localProviders';
import { localOnlyRefusal } from './ProviderHealth';
import { withRequestPolicy } from './requestPolicy';

/**
 * Builds a provider from stored settings, or fails with PROVIDER_NOT_CONFIGURED.
 * There is exactly one provider: a failure is reported, never answered by
 * another (cloud) provider. With local-only on, a non-local base URL is refused.
 */
export async function createProvider(store: Pick<ProviderStore, 'getConfig' | 'getCredential'>, opts: { extensionOrigin?: string; maxRetries?: number } = {}): Promise<ModelProvider> {
  const [config, key] = await Promise.all([store.getConfig(), store.getCredential()]);
  if (!config.baseUrl || !config.model) {
    throw new AgentError('PROVIDER_NOT_CONFIGURED', 'Configure a model provider (base URL and model) in Settings → Model provider.');
  }
  const local = detectLocalProvider(config.baseUrl);
  if (config.localOnly && !local) throw new AgentError('PROVIDER_NOT_CONFIGURED', localOnlyRefusal(config.baseUrl));
  // Local servers (Ollama, llama.cpp) keep generating after a timeout: never resend a timed-out request to them.
  // Each request gets the limits and reasoning of its phase (#144).
  return withRequestPolicy(new OpenAICompatibleProvider(config, key, undefined, opts.maxRetries ?? 2, !local, opts.extensionOrigin), config);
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

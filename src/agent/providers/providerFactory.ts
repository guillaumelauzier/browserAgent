import { AgentError } from '../../shared/types/results';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import type { ProviderStore } from './ProviderStore';
import type { ModelProvider } from '../types';

/** Builds a provider from stored settings, or fails with PROVIDER_NOT_CONFIGURED. */
export async function createProvider(store: ProviderStore): Promise<ModelProvider> {
  const [config, key] = await Promise.all([store.getConfig(), store.getCredential()]);
  if (!config.baseUrl || !config.model) {
    throw new AgentError('PROVIDER_NOT_CONFIGURED', 'Configure a model provider (base URL and model) in Settings → Model provider.');
  }
  return new OpenAICompatibleProvider(config, key);
}

/** Round-trip check used by the Settings "Test connection" button. */
export async function testProvider(provider: ModelProvider): Promise<{ latencyMs: number; reply: string }> {
  const t = Date.now();
  const res = await provider.complete({ messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxTokens: 10 });
  const c = res.message.content;
  return { latencyMs: Date.now() - t, reply: (typeof c === 'string' ? c : '').trim().slice(0, 100) || '(empty reply)' };
}

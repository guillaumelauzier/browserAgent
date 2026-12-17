import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { ModelProviderConfig, ProviderConfigView } from '../types';
import { normalizeNavigableUrl } from '../../shared/util/url';
import { AgentError } from '../../shared/types/results';

const CONFIG_KEY = 'provider.config';
const KEY_KEY = 'provider.apiKey';

export const DEFAULT_PROVIDER_CONFIG: ModelProviderConfig = { baseUrl: '', model: '', supportsVision: false, timeoutMs: 60_000 };

export interface ProviderConfigPatch extends Partial<ModelProviderConfig> {
  /** undefined: keep; '': remove; other: replace. */
  apiKey?: string;
}

/**
 * Provider settings in chrome.storage.local (never sync). The API key is a
 * separate entry that is never returned to UI code: views carry only a hint.
 */
export class ProviderStore {
  constructor(private readonly area: KeyValueArea) {}

  async getConfig(): Promise<ModelProviderConfig> {
    const raw = (await this.area.get(CONFIG_KEY))[CONFIG_KEY] as Partial<ModelProviderConfig> | undefined;
    return { ...DEFAULT_PROVIDER_CONFIG, ...raw };
  }

  async getApiKey(): Promise<string | undefined> {
    const k = (await this.area.get(KEY_KEY))[KEY_KEY];
    return typeof k === 'string' && k ? k : undefined;
  }

  async view(): Promise<ProviderConfigView> {
    const [config, key] = await Promise.all([this.getConfig(), this.getApiKey()]);
    const v: ProviderConfigView = { ...config, hasApiKey: !!key, configured: !!(config.baseUrl && config.model) };
    if (key) v.apiKeyHint = `••••${key.slice(-4)}`;
    return v;
  }

  async update(patch: ProviderConfigPatch): Promise<ProviderConfigView> {
    const { apiKey, ...rest } = patch;
    const next = { ...(await this.getConfig()), ...rest };
    if (next.baseUrl) {
      const normalized = normalizeNavigableUrl(next.baseUrl);
      if (!normalized) throw new AgentError('INVALID_ACTION', `"${next.baseUrl}" is not a valid http(s) URL.`);
      next.baseUrl = normalized.replace(/\/+$/, '');
    }
    next.model = next.model.trim();
    next.timeoutMs = Math.min(300_000, Math.max(5_000, next.timeoutMs || DEFAULT_PROVIDER_CONFIG.timeoutMs));
    const items: Record<string, unknown> = { [CONFIG_KEY]: next };
    if (apiKey !== undefined) items[KEY_KEY] = apiKey.trim();
    await this.area.set(items);
    return this.view();
  }
}

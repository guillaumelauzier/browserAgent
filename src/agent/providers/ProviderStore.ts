import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { ModelProviderConfig, ProviderConfigView } from '../types';
import { normalizeNavigableUrl } from '../../shared/util/url';
import { AgentError } from '../../shared/types/results';
import { checkEndpoint, readStoredCredential, type BoundCredential } from '../../security/credentials';
import { detectLocalProvider } from './localProviders';
import { localOnlyRefusal } from './ProviderHealth';

const CONFIG_KEY = 'provider.config';
const KEY_KEY = 'provider.apiKey';

export const DEFAULT_PROVIDER_CONFIG: ModelProviderConfig = { baseUrl: '', model: '', supportsVision: false, timeoutMs: 60_000 };

export interface ProviderConfigPatch extends Partial<ModelProviderConfig> {
  /** undefined: keep; '': remove; other: replace. */
  apiKey?: string;
}

const originOf = (baseUrl: string) => {
  const c = baseUrl ? checkEndpoint(baseUrl) : undefined;
  return c && 'origin' in c ? c.origin : undefined;
};

/**
 * Provider settings in chrome.storage.local (never sync). The API key is a
 * separate entry that is never returned to UI code: views carry only a hint.
 *
 * The key is bound to the origin of the base URL it was saved with (#26): it is
 * returned only while the configured base URL has that origin, and changing the
 * origin without entering a new key removes it, so a key is never sent to a
 * provider it was not entered for. Keys saved before #26 (a bare string) are
 * bound to the base URL configured at the time they are first read.
 */
export class ProviderStore {
  constructor(private readonly area: KeyValueArea) {}

  async getConfig(): Promise<ModelProviderConfig> {
    const raw = (await this.area.get(CONFIG_KEY))[CONFIG_KEY] as Partial<ModelProviderConfig> | undefined;
    return { ...DEFAULT_PROVIDER_CONFIG, ...raw };
  }

  private async stored(config?: ModelProviderConfig): Promise<BoundCredential | undefined> {
    const raw = (await this.area.get(KEY_KEY))[KEY_KEY];
    return readStoredCredential(raw, originOf((config ?? (await this.getConfig())).baseUrl));
  }

  /** The key with the origin it may be sent to, while that is the configured origin. */
  async getCredential(): Promise<BoundCredential | undefined> {
    const config = await this.getConfig();
    const cred = await this.stored(config);
    return cred && cred.origin === originOf(config.baseUrl) ? cred : undefined;
  }

  async getApiKey(): Promise<string | undefined> {
    return (await this.getCredential())?.secret;
  }

  async view(): Promise<ProviderConfigView> {
    const [config, cred] = await Promise.all([this.getConfig(), this.getCredential()]);
    const v: ProviderConfigView = { ...config, hasApiKey: !!cred, configured: !!(config.baseUrl && config.model) };
    if (cred) v.apiKeyHint = `••••${cred.secret.slice(-4)}`;
    return v;
  }

  async update(patch: ProviderConfigPatch): Promise<ProviderConfigView> {
    const { apiKey, ...rest } = patch;
    const prev = await this.getConfig();
    const next = { ...prev, ...rest };
    if (next.baseUrl) {
      const normalized = normalizeNavigableUrl(next.baseUrl);
      if (!normalized) throw new AgentError('INVALID_ACTION', `"${next.baseUrl}" is not a valid http(s) URL.`);
      const checked = checkEndpoint(normalized);
      if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
      next.baseUrl = checked.url;
    }
    next.model = next.model.trim();
    if (next.localOnly && next.baseUrl && !detectLocalProvider(next.baseUrl)) throw new AgentError('INVALID_ACTION', localOnlyRefusal(next.baseUrl));
    if (next.reasoning !== undefined && next.reasoning !== 'default' && next.reasoning !== 'off' && next.reasoning !== 'auto') next.reasoning = 'auto';
    // Per-phase limits (#144): each 5–300 s, or unset (then the request timeout, or the default first-token/idle limit).
    if (next.timeouts) {
      const t: NonNullable<typeof next.timeouts> = {};
      for (const k of ['planningMs', 'inferenceMs', 'firstTokenMs', 'idleMs'] as const) {
        const v = Number(next.timeouts[k]);
        if (Number.isFinite(v) && v > 0) t[k] = Math.min(300_000, Math.max(5_000, Math.round(v)));
      }
      if (Object.keys(t).length) next.timeouts = t;
      else delete next.timeouts;
    }
    if (next.stream !== undefined) next.stream = next.stream !== false;
    if (next.reasoningBudgetChars !== undefined) {
      const b = Number(next.reasoningBudgetChars);
      next.reasoningBudgetChars = Number.isFinite(b) && b > 0 ? Math.min(100_000, Math.max(500, Math.round(b))) : 0;
    }
    if (next.localOnly !== undefined) next.localOnly = next.localOnly === true;
    next.timeoutMs = Math.min(300_000, Math.max(5_000, next.timeoutMs || DEFAULT_PROVIDER_CONFIG.timeoutMs));
    const origin = originOf(next.baseUrl);
    const items: Record<string, unknown> = { [CONFIG_KEY]: next };
    if (apiKey !== undefined) {
      const k = apiKey.trim();
      if (k && !origin) throw new AgentError('INVALID_ACTION', 'Enter the provider base URL before its API key.');
      items[KEY_KEY] = k && origin ? ({ secret: k, origin } satisfies BoundCredential) : '';
    } else {
      // Re-bind a pre-#26 key to the origin it was used with, or drop it when the origin changes.
      const cred = await this.stored(prev);
      if (cred) items[KEY_KEY] = cred.origin === origin ? cred : '';
    }
    await this.area.set(items);
    return this.view();
  }
}

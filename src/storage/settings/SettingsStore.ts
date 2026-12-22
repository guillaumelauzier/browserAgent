import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../shared/types/settings';
import { validatePerformance } from '../../agent/perf/profiles';

const KEY = 'settings';

/** Key/value backend so the store can be tested without chrome.storage. */
export interface KeyValueArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/**
 * Settings persisted in chrome.storage.local (never sync: they may contain
 * provider configuration). Reads are cached; the cache is refreshed on
 * external changes via `invalidate()`.
 */
export class SettingsStore {
  private cache: Settings | null = null;
  private readonly listeners = new Set<(s: Settings) => void>();

  constructor(private readonly area: KeyValueArea) {}

  async get(): Promise<Settings> {
    if (this.cache) return this.cache;
    const raw = (await this.area.get(KEY))[KEY] as SettingsPatch | undefined;
    const merged = raw ? mergeSettings(DEFAULT_SETTINGS, raw) : DEFAULT_SETTINGS;
    // Stored performance values are validated on load too: invalid ones fall back to the profile default, never throw.
    this.cache = { ...merged, performance: validatePerformance(merged.performance) };
    return this.cache;
  }

  async update(patch: SettingsPatch): Promise<Settings> {
    const next = sanitize(mergeSettings(await this.get(), patch));
    await this.area.set({ [KEY]: next });
    this.cache = next;
    for (const l of this.listeners) l(next);
    return next;
  }

  invalidate(): void {
    this.cache = null;
  }

  onChange(l: (s: Settings) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}

function cleanList(list: string[]): string[] {
  return [...new Set(list.map((d) => d.trim().toLowerCase()).filter(Boolean))];
}

export function sanitize(s: Settings): Settings {
  return {
    ...s,
    approvalTimeoutMs: clamp(s.approvalTimeoutMs, 10_000, 60 * 60_000),
    defaultActionTimeoutMs: clamp(s.defaultActionTimeoutMs, 1_000, 120_000),
    domainPolicy: { ...s.domainPolicy, allow: cleanList(s.domainPolicy.allow), block: cleanList(s.domainPolicy.block) },
    agent: {
      maxActionsPerTask: Math.round(clamp(s.agent.maxActionsPerTask, 5, 1000)),
      maxDecisionsPerStep: Math.round(clamp(s.agent.maxDecisionsPerStep, 3, 100)),
      maxModelCallsPerTask: Math.round(clamp(s.agent.maxModelCallsPerTask, 10, 2000)),
      maxTabsPerTask: Math.round(clamp(s.agent.maxTabsPerTask, 1, 20)),
      maxTaskMinutes: Math.round(clamp(s.agent.maxTaskMinutes, 1, 240)),
      // Delegation (M10 gate 4) is opt-in: anything but an explicit true is off.
      ...(s.agent.delegation?.enabled === true && { delegation: { enabled: true } }),
    },
    // Opt-in only: anything but an explicit true is off.
    memory: { enabled: s.memory?.enabled === true },
    // Performance profile (PERF-15): only known, valid profile parameters are kept.
    performance: validatePerformance(s.performance),
    // #157: focus and auto-resume default on (only an explicit false turns them off); notification and sound are opt-in.
    humanVerification: {
      focusTab: s.humanVerification?.focusTab !== false,
      systemNotification: s.humanVerification?.systemNotification === true,
      sound: s.humanVerification?.sound === true,
      autoResume: s.humanVerification?.autoResume !== false,
    },
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));

export function chromeLocalArea(): KeyValueArea {
  return {
    get: (key) => chrome.storage.local.get(key),
    set: (items) => chrome.storage.local.set(items),
  };
}

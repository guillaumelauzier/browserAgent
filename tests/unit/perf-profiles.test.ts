/**
 * Performance profiles (#174, PERF-15): defaults, legacy settings, per-profile
 * overrides, validation bounds, and the guarantee that no profile or override
 * changes a security field. Synthetic settings only.
 */
import { describe, expect, it } from 'vitest';
import { PARAMETER_BOUNDS, PERFORMANCE_PROFILES, PROFILE_DEFAULTS, resolveProfile, validatePerformance } from '../../src/agent/perf/profiles';
import { DEFAULT_PERFORMANCE, DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import { SettingsStore, sanitize, type KeyValueArea } from '../../src/storage/settings/SettingsStore';

function memoryArea(init: Record<string, unknown> = {}): KeyValueArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...init };
  return { data, get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
}

/** A legacy stored settings object from before PERF-15 (no `performance`). */
const { performance: _omit, ...LEGACY } = DEFAULT_SETTINGS;
const LEGACY_STORED: SettingsPatch = { ...structuredClone(LEGACY), executionMode: 'assisted', domainPolicy: { mode: 'allowlist', allow: ['shop.example.test'], block: ['blocked.example.test'] } };

describe('profile defaults (spec §16, owner decisions on #174)', () => {
  it('Balanced is the default profile', () => {
    expect(DEFAULT_PERFORMANCE).toEqual({ profile: 'balanced' });
    expect(DEFAULT_SETTINGS.performance).toEqual({ profile: 'balanced' });
    expect(resolveProfile(DEFAULT_SETTINGS).profile).toBe('balanced');
    expect(resolveProfile(undefined).profile).toBe('balanced');
  });

  it('exact per-profile values', () => {
    expect(PROFILE_DEFAULTS.fast).toEqual({ keepAliveMinutes: 30, numCtx: 8192, reasoningBudgetChars: 2000, maxElementsPerDecision: 60, pruneTools: true, skipPlannerForSingleStep: true, completeVerifiedSteps: true, summaryFromLog: true, warmUpOnPanelOpen: true, routeModels: false });
    expect(PROFILE_DEFAULTS.balanced).toEqual({ keepAliveMinutes: 10, numCtx: 8192, reasoningBudgetChars: 4000, maxElementsPerDecision: 100, pruneTools: true, skipPlannerForSingleStep: true, completeVerifiedSteps: true, summaryFromLog: true, warmUpOnPanelOpen: true, routeModels: false });
    expect(PROFILE_DEFAULTS.advanced).toEqual({ keepAliveMinutes: 5, numCtx: 16384, reasoningBudgetChars: 6000, maxElementsPerDecision: 150, pruneTools: false, skipPlannerForSingleStep: false, completeVerifiedSteps: false, summaryFromLog: false, warmUpOnPanelOpen: false, routeModels: false });
    for (const p of PERFORMANCE_PROFILES) for (const [k, b] of Object.entries(PARAMETER_BOUNDS)) {
      const v = PROFILE_DEFAULTS[p][k as keyof typeof PARAMETER_BOUNDS];
      expect(v >= b.min && v <= b.max, `${p}.${k}`).toBe(true);
    }
  });
});

describe('mergeSettings and SettingsStore load', () => {
  it('mergeSettings defaults to Balanced when neither side has performance', () => {
    const base = structuredClone(LEGACY) as Settings;
    expect(mergeSettings(base, {}).performance).toEqual({ profile: 'balanced' });
    expect(mergeSettings(base, { executionMode: 'assisted' }).performance).toEqual({ profile: 'balanced' });
  });

  it('an empty store loads Balanced', async () => {
    const s = await new SettingsStore(memoryArea()).get();
    expect(s.performance).toEqual({ profile: 'balanced' });
    expect(resolveProfile(s).keepAliveMinutes).toBe(10);
  });

  it('legacy settings stored without performance load unchanged, as Balanced', async () => {
    const s = await new SettingsStore(memoryArea({ settings: LEGACY_STORED })).get();
    expect(s.performance).toEqual({ profile: 'balanced' });
    expect(s.executionMode).toBe('assisted');
    expect(s.domainPolicy).toEqual(LEGACY_STORED.domainPolicy);
    expect(s.privacy).toEqual(DEFAULT_SETTINGS.privacy);
  });

  it('stored invalid values fall back on load and never throw', async () => {
    for (const bad of [null, 7, 'fast', [], { profile: 'turbo' }, { profile: 'fast', overrides: 'x' }, { profile: 'fast', overrides: { fast: { keepAliveMinutes: 999, numCtx: 'big' } } }]) {
      const s = await new SettingsStore(memoryArea({ settings: { ...structuredClone(LEGACY), performance: bad } })).get();
      const r = resolveProfile(s);
      expect(['fast', 'balanced']).toContain(r.profile);
      expect(r).toEqual({ ...PROFILE_DEFAULTS[r.profile], profile: r.profile });
    }
  });

  it('saving a profile persists across a fresh store', async () => {
    const area = memoryArea();
    await new SettingsStore(area).update({ performance: { profile: 'fast', overrides: { fast: { keepAliveMinutes: 45 } } } });
    const s = await new SettingsStore(area).get();
    expect(s.performance).toEqual({ profile: 'fast', overrides: { fast: { keepAliveMinutes: 45 } } });
    expect(resolveProfile(s).keepAliveMinutes).toBe(45);
  });
});

describe('overrides', () => {
  it('apply only to their own profile', () => {
    const perf = { profile: 'balanced' as const, overrides: { fast: { keepAliveMinutes: 60, pruneTools: false }, advanced: { numCtx: 32768 } } };
    expect(resolveProfile({ performance: perf })).toEqual({ ...PROFILE_DEFAULTS.balanced, profile: 'balanced' });
    expect(resolveProfile({ performance: { ...perf, profile: 'fast' } })).toEqual({ ...PROFILE_DEFAULTS.fast, keepAliveMinutes: 60, pruneTools: false, profile: 'fast' });
    expect(resolveProfile({ performance: { ...perf, profile: 'advanced' } })).toEqual({ ...PROFILE_DEFAULTS.advanced, numCtx: 32768, profile: 'advanced' });
  });

  it('a patch replaces overrides, so a profile can be reset to its defaults', () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { performance: { profile: 'fast', overrides: { fast: { keepAliveMinutes: 60 }, advanced: { numCtx: 32768 } } } });
    const reset = mergeSettings(s, { performance: { profile: 'fast', overrides: { advanced: { numCtx: 32768 } } } });
    expect(resolveProfile(reset)).toEqual({ ...PROFILE_DEFAULTS.fast, profile: 'fast' });
    expect(reset.performance?.overrides).toEqual({ advanced: { numCtx: 32768 } });
  });
});

describe('validatePerformance bounds', () => {
  const keepAlive = (v: unknown) => resolveProfile({ performance: { profile: 'balanced', overrides: { balanced: { keepAliveMinutes: v as number } } } }).keepAliveMinutes;

  it('keep_alive accepts integers 0–120', () => {
    for (const v of [0, 1, 10, 30, 119, 120]) expect(keepAlive(v), String(v)).toBe(v);
  });

  it('keep_alive rejects 121, -1, 1.5, NaN, Infinity and non-numbers (falls back to the profile default)', () => {
    for (const v of [121, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '30', null, true]) expect(keepAlive(v), String(v)).toBe(10);
  });

  it('numCtx within 2048–131072, reasoning budget 500–100000 (the provider range), caps positive integers', () => {
    const r = (o: Record<string, unknown>) => resolveProfile({ performance: { profile: 'advanced', overrides: { advanced: o } } });
    expect(r({ numCtx: 2048 }).numCtx).toBe(2048);
    expect(r({ numCtx: 131_072 }).numCtx).toBe(131_072);
    expect(r({ numCtx: 2047 }).numCtx).toBe(16384);
    expect(r({ numCtx: 131_073 }).numCtx).toBe(16384);
    expect(r({ reasoningBudgetChars: 0 }).reasoningBudgetChars).toBe(6000);
    expect(r({ reasoningBudgetChars: -5 }).reasoningBudgetChars).toBe(6000);
    expect(r({ reasoningBudgetChars: 2.5 }).reasoningBudgetChars).toBe(6000);
    expect(r({ reasoningBudgetChars: 499 }).reasoningBudgetChars).toBe(6000);
    expect(r({ reasoningBudgetChars: 500 }).reasoningBudgetChars).toBe(500);
    expect(r({ maxElementsPerDecision: 0 }).maxElementsPerDecision).toBe(150);
    expect(r({ maxElementsPerDecision: 40 }).maxElementsPerDecision).toBe(40);
    expect(r({ pruneTools: 'yes' }).pruneTools).toBe(false);
    expect(r({ pruneTools: true }).pruneTools).toBe(true);
  });

  it('drops unknown keys and unknown profiles; omits empty overrides', () => {
    expect(validatePerformance({ profile: 'fast', overrides: { fast: { keepAliveMinutes: 200, executionMode: 'autonomous' }, turbo: { numCtx: 4096 } }, executionMode: 'autonomous' })).toEqual({ profile: 'fast' });
    expect(validatePerformance({ profile: 'advanced', overrides: { fast: { keepAliveMinutes: 0 } } })).toEqual({ profile: 'advanced', overrides: { fast: { keepAliveMinutes: 0 } } });
  });
});

describe('security fields are untouched by every profile and any override', () => {
  const SECURITY_KEYS = ['executionMode', 'approvalTimeoutMs', 'defaultActionTimeoutMs', 'domainPolicy', 'privacy', 'agent', 'memory'] as const;
  const securityFields = (s: Settings) => JSON.stringify(SECURITY_KEYS.map((k) => [k, s[k]]));

  const base: Settings = sanitize(
    mergeSettings(DEFAULT_SETTINGS, {
      executionMode: 'assisted',
      approvalTimeoutMs: 120_000,
      domainPolicy: { mode: 'allowlist', allow: ['shop.example.test'], block: ['blocked.example.test'] },
      privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false, allowLocalOcr: false },
      agent: { maxActionsPerTask: 40, maxDecisionsPerStep: 10, maxModelCallsPerTask: 60, maxTabsPerTask: 2, maxTaskMinutes: 15 },
      memory: { enabled: false },
    }),
  );

  const hostileOverride = { keepAliveMinutes: 120, numCtx: 131_072, reasoningBudgetChars: 100_000, maxElementsPerDecision: 1000, pruneTools: false, skipPlannerForSingleStep: false, completeVerifiedSteps: false, summaryFromLog: false, warmUpOnPanelOpen: false, executionMode: 'autonomous', privacy: { allowExternalModelScreenshots: true }, domainPolicy: { mode: 'open' }, approvalTimeoutMs: 1 };

  it.each(PERFORMANCE_PROFILES)('%s, with and without overrides, through mergeSettings and the store', async (profile) => {
    const before = securityFields(base);
    for (const performance of [
      { profile },
      { profile, overrides: { [profile]: { keepAliveMinutes: 0 } } },
      { profile, overrides: Object.fromEntries(PERFORMANCE_PROFILES.map((p) => [p, hostileOverride])) },
    ]) {
      const merged = sanitize(mergeSettings(base, { performance } as SettingsPatch));
      expect(securityFields(merged)).toBe(before);
      expect(merged.performance?.profile).toBe(profile);
      expect(JSON.stringify(merged.performance)).not.toMatch(/executionMode|privacy|domainPolicy|approval/);

      const area = memoryArea({ settings: base });
      const store = new SettingsStore(area);
      expect(securityFields(await store.update({ performance } as SettingsPatch))).toBe(before);
      expect(securityFields(await new SettingsStore(area).get())).toBe(before);
    }
  });

  it('resolveProfile output carries only performance parameters', () => {
    for (const profile of PERFORMANCE_PROFILES) {
      expect(Object.keys(resolveProfile({ performance: { profile, overrides: { [profile]: hostileOverride } } as Settings['performance'] })).sort()).toEqual([...Object.keys(PROFILE_DEFAULTS.fast), 'profile'].sort());
    }
  });
});

/**
 * Performance profiles (#174, PERF-15): the Fast / Balanced / Advanced
 * defaults of spec §16 (docs/PERFORMANCE-ARCHITECTURE.md), per-profile
 * overrides, and validation.
 *
 * Profiles change models, prompts and timing only. They never carry or
 * change approvals, execution mode, domain policy, read-only enforcement,
 * privacy, agent limits or memory: `validatePerformance` keeps only the
 * fields below, so nothing else can ride along in `Settings.performance`.
 *
 * This module only resolves values. Runtime consumers today (ExecutionOrchestrator,
 * resolved once per run): `reasoningBudgetChars` (PERF-03, per request),
 * `maxElementsPerDecision` (PERF-07 rankElements limit), `pruneTools` (PERF-05)
 * and `summaryFromLog` (PERF-24). Read per request by the Ollama native
 * transport (providerFactory `runtime`): `numCtx` (PERF-25) and
 * `keepAliveMinutes` (PERF-16); read on panel open: `warmUpOnPanelOpen`
 * (PERF-16, providers/warmUp.ts). Read per request by the routed provider
 * (providerFactory `routing`, PERF-04): `routeModels` with the imported
 * `qualification` record (`routingSettings`). Not consumed yet, because their features do
 * not exist: `skipPlannerForSingleStep` (PERF-10), `completeVerifiedSteps`
 * (PERF-09).
 */
import { validateQualification, type RoutingSettings } from '../providers/routing';
import { DEFAULT_PERFORMANCE, type PerformanceProfile, type PerformanceSettings, type ProfileParameters, type Settings } from '../../shared/types/settings';

export const PERFORMANCE_PROFILES: readonly PerformanceProfile[] = ['fast', 'balanced', 'advanced'];

export const PROFILE_DEFAULTS: Readonly<Record<PerformanceProfile, Readonly<ProfileParameters>>> = {
  fast: {
    keepAliveMinutes: 30,
    numCtx: 8192,
    reasoningBudgetChars: 2000,
    maxElementsPerDecision: 60,
    pruneTools: true,
    skipPlannerForSingleStep: true,
    completeVerifiedSteps: true,
    summaryFromLog: true,
    warmUpOnPanelOpen: true,
    routeModels: false,
  },
  balanced: {
    keepAliveMinutes: 10,
    numCtx: 8192,
    reasoningBudgetChars: 4000,
    maxElementsPerDecision: 100,
    pruneTools: true,
    skipPlannerForSingleStep: true,
    completeVerifiedSteps: true,
    summaryFromLog: true,
    warmUpOnPanelOpen: true,
    routeModels: false,
  },
  advanced: {
    keepAliveMinutes: 5,
    numCtx: 16384,
    reasoningBudgetChars: 6000,
    maxElementsPerDecision: 150,
    pruneTools: false,
    skipPlannerForSingleStep: false,
    completeVerifiedSteps: false,
    summaryFromLog: false,
    warmUpOnPanelOpen: false,
    routeModels: false,
  },
};

/** Inclusive bounds for the numeric parameters; values must be integers. */
export const PARAMETER_BOUNDS = {
  keepAliveMinutes: { min: 0, max: 120 },
  numCtx: { min: 2048, max: 131_072 },
  // Same range ProviderStore accepts for the provider's reasoning budget.
  reasoningBudgetChars: { min: 500, max: 100_000 },
  maxElementsPerDecision: { min: 1, max: 1000 },
} as const satisfies Partial<Record<keyof ProfileParameters, { min: number; max: number }>>;

type NumericKey = keyof typeof PARAMETER_BOUNDS;
type BooleanKey = Exclude<keyof ProfileParameters, NumericKey>;

const NUMERIC_KEYS = Object.keys(PARAMETER_BOUNDS) as NumericKey[];
const BOOLEAN_KEYS: BooleanKey[] = ['pruneTools', 'skipPlannerForSingleStep', 'completeVerifiedSteps', 'summaryFromLog', 'warmUpOnPanelOpen', 'routeModels'];

export const isPerformanceProfile = (v: unknown): v is PerformanceProfile => typeof v === 'string' && (PERFORMANCE_PROFILES as readonly string[]).includes(v);

/** True when `v` is a valid value for the numeric parameter `key`. */
export function isValidNumber(key: NumericKey, v: unknown): v is number {
  const b = PARAMETER_BOUNDS[key];
  return typeof v === 'number' && Number.isInteger(v) && v >= b.min && v <= b.max;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keeps only known, valid parameters; anything else is dropped (the profile default applies). */
function validateOverride(raw: unknown): Partial<ProfileParameters> {
  if (!isRecord(raw)) return {};
  const out: Partial<ProfileParameters> = {};
  for (const k of NUMERIC_KEYS) if (isValidNumber(k, raw[k])) out[k] = raw[k];
  for (const k of BOOLEAN_KEYS) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  return out;
}

/**
 * Returns a clean copy of stored performance settings. Never throws: an
 * unknown profile becomes Balanced, invalid or unknown override fields are
 * dropped (so the profile default applies), and empty overrides are omitted.
 */
export function validatePerformance(raw: unknown): PerformanceSettings {
  if (!isRecord(raw)) return { ...DEFAULT_PERFORMANCE };
  const profile = isPerformanceProfile(raw.profile) ? raw.profile : DEFAULT_PERFORMANCE.profile;
  const overrides: NonNullable<PerformanceSettings['overrides']> = {};
  if (isRecord(raw.overrides)) {
    for (const p of PERFORMANCE_PROFILES) {
      const o = validateOverride(raw.overrides[p]);
      if (Object.keys(o).length) overrides[p] = o;
    }
  }
  // PERF-04: the imported qualification record, cleaned (model names, roles, task ids, counts and a date only).
  const qualification = validateQualification(raw.qualification);
  return { profile, ...(Object.keys(overrides).length && { overrides }), ...(qualification && { qualification }) };
}

export type ResolvedProfile = ProfileParameters & { profile: PerformanceProfile };

/** The active profile's parameters: its defaults with its own valid overrides applied. */
export function resolveProfile(settings: Pick<Settings, 'performance'> | undefined): ResolvedProfile {
  const perf = validatePerformance(settings?.performance);
  return { ...PROFILE_DEFAULTS[perf.profile], ...perf.overrides?.[perf.profile], profile: perf.profile };
}

/**
 * PERF-04: what the routed provider reads per request: the active profile's `routeModels` (off by default in every
 * profile), its name, and the imported qualification record.
 */
export function routingSettings(settings: Pick<Settings, 'performance'> | undefined): RoutingSettings {
  const p = resolveProfile(settings);
  const q = validatePerformance(settings?.performance).qualification;
  return { enabled: p.routeModels, profile: p.profile, ...(q && { qualification: q }) };
}

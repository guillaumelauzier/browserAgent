/**
 * Owner-editable research scheduling settings (#36, item 63).
 *
 * The scheduler (./scheduler.ts) is pure and takes a `SchedulerConfig`; this
 * module stores the owner's choice in chrome.storage.local (key
 * {@link SCHEDULER_SETTINGS_KEY}, never sync) and validates it against fixed
 * bounds before anything is written or used. A stored value that is missing
 * or no longer valid falls back to {@link DEFAULT_SCHEDULER_CONFIG}: it never
 * throws and never widens a limit.
 *
 * What the settings can and cannot do:
 *  - they bound how much work starts at once (per project, per provider, per
 *    signed-in account) and how many starts each provider gets per hour;
 *  - they never lift a usage-limit hold: cooldowns recorded from a provider's
 *    quota notice are kept in the scheduler state and checked before any of
 *    these limits (planDispatch), whatever the settings say;
 *  - they never switch accounts, and the per-account cap only lowers the
 *    provider-wide one.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { RESEARCHER_PROVIDERS, type ResearcherProvider } from './registry';
import { DEFAULT_SCHEDULER_CONFIG, validateConfig, type ProviderBudget, type SchedulerConfig } from './scheduler';

/** chrome.storage.local key. Local only: it holds numbers, no private data. */
export const SCHEDULER_SETTINGS_KEY = 'research.schedulerConfig';

/** One hour: the window of the per-provider start budget the owner edits. */
export const HOURLY_WINDOW_MS = 60 * 60 * 1_000;

/**
 * Inclusive bounds of every editable value. The maximums are what the
 * performance suites cover (docs/RESEARCH-LOOP-PERFORMANCE.md); the minimums
 * keep the loop able to make progress.
 */
export const SCHEDULER_CONFIG_BOUNDS = {
  /** Researchers of one project running at once. */
  maxParallelPerProject: { min: 1, max: 32 },
  /** Running at once on one provider, across every project. */
  maxConcurrent: { min: 1, max: 16 },
  /** Starts per provider per hour, across every project. */
  maxPerWindow: { min: 1, max: 200 },
  /** Optional: running at once on one signed-in account of a provider. */
  maxConcurrentPerAccount: { min: 1, max: 16 },
  /** Starts in one scheduler step (all projects). */
  maxStartsPerTick: { min: 1, max: 64 },
  /** Research loops active at once (default 3; applied by the engine's project admission). */
  maxActiveProjects: { min: 1, max: 20 },
  /** Typing / Send actions in research conversations at once, all projects (default 4). */
  maxConcurrentBrowserActions: { min: 1, max: 16 },
  /** Read-only inspections of research conversations at once, all projects (default 8). */
  maxConcurrentInspections: { min: 1, max: 32 },
  /** Local model calls by research-layer code at once (default 1). */
  maxLocalInference: { min: 1, max: 4 },
} as const;

export type SchedulerSettingsResult = { ok: true; config: SchedulerConfig } | { ok: false; problems: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const LABEL: Record<ResearcherProvider, string> = { perplexity: 'Perplexity', gemini: 'Gemini' };

function int(raw: unknown, what: string, b: { min: number; max: number }, problems: string[]): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    problems.push(`${what} must be a whole number.`);
    return undefined;
  }
  if (raw < b.min || raw > b.max) {
    problems.push(`${what} must be between ${b.min} and ${b.max}.`);
    return undefined;
  }
  return raw;
}

/**
 * Validates an owner-supplied (or stored) scheduler configuration. Pure. Every
 * value must be a whole number within {@link SCHEDULER_CONFIG_BOUNDS}; the
 * per-account cap, when set, may not exceed its provider's cap. The window is
 * always one hour. Missing optional fields take the defaults.
 */
export function validateSchedulerSettings(raw: unknown): SchedulerSettingsResult {
  if (!isObj(raw)) return { ok: false, problems: ['The scheduling settings are not valid.'] };
  const B = SCHEDULER_CONFIG_BOUNDS;
  const problems: string[] = [];
  const perProject = int(raw.maxParallelPerProject, 'Researchers per project at once', B.maxParallelPerProject, problems);
  const activeProjects = raw.maxActiveProjects === undefined ? DEFAULT_SCHEDULER_CONFIG.maxActiveProjects! : int(raw.maxActiveProjects, 'Projects active at once', B.maxActiveProjects, problems);
  const opt = (k: 'maxConcurrentBrowserActions' | 'maxConcurrentInspections' | 'maxLocalInference', what: string) => (raw[k] === undefined ? DEFAULT_SCHEDULER_CONFIG[k]! : int(raw[k], what, B[k], problems));
  const browserActions = opt('maxConcurrentBrowserActions', 'Browser actions at once');
  const inspections = opt('maxConcurrentInspections', 'Page inspections at once');
  const localInference = opt('maxLocalInference', 'Local model calls at once');
  const perTick = raw.maxStartsPerTick === undefined ? DEFAULT_SCHEDULER_CONFIG.maxStartsPerTick : int(raw.maxStartsPerTick, 'Starts per step', B.maxStartsPerTick, problems);
  const budgetsRaw = isObj(raw.budgets) ? raw.budgets : {};
  const budgets = {} as Record<ResearcherProvider, ProviderBudget>;
  for (const p of RESEARCHER_PROVIDERS) {
    const b = isObj(budgetsRaw[p]) ? budgetsRaw[p] : {};
    const name = LABEL[p];
    const maxConcurrent = int(b.maxConcurrent, `${name}: running at once`, B.maxConcurrent, problems);
    const maxPerWindow = int(b.maxPerWindow, `${name}: starts per hour`, B.maxPerWindow, problems);
    const perAccount = b.maxConcurrentPerAccount === undefined || b.maxConcurrentPerAccount === null ? undefined : int(b.maxConcurrentPerAccount, `${name}: running at once per account`, B.maxConcurrentPerAccount, problems);
    if (perAccount !== undefined && maxConcurrent !== undefined && perAccount > maxConcurrent) problems.push(`${name}: the per-account cap cannot be higher than the provider cap (${maxConcurrent}).`);
    if (maxConcurrent !== undefined && maxPerWindow !== undefined) budgets[p] = { maxConcurrent, maxPerWindow, windowMs: HOURLY_WINDOW_MS, ...(perAccount !== undefined && { maxConcurrentPerAccount: perAccount }) };
  }
  if (browserActions !== undefined && inspections !== undefined && inspections < browserActions) problems.push('Page inspections at once cannot be lower than browser actions at once.');
  if (problems.length || perProject === undefined || perTick === undefined || activeProjects === undefined || browserActions === undefined || inspections === undefined || localInference === undefined) return { ok: false, problems: problems.length ? problems : ['The scheduling settings are not valid.'] };
  const config: SchedulerConfig = { budgets, maxParallelPerProject: perProject, maxStartsPerTick: perTick, maxActiveProjects: activeProjects, maxConcurrentBrowserActions: browserActions, maxConcurrentInspections: inspections, maxLocalInference: localInference };
  // The scheduler's own structural check, as a backstop.
  const structural = validateConfig(config);
  return structural.length ? { ok: false, problems: structural } : { ok: true, config };
}

/** What the settings form shows. */
export interface SchedulerSettingsView {
  config: SchedulerConfig;
  defaults: SchedulerConfig;
  bounds: typeof SCHEDULER_CONFIG_BOUNDS;
  /** True while the defaults are used (nothing stored). */
  isDefault: boolean;
  /** A stored value was not valid and the defaults are used instead. */
  storedInvalid?: boolean;
}

export type SchedulerSettingsSave = { ok: true; view: SchedulerSettingsView } | { ok: false; problems: string[] };

/** Stored owner settings for the scheduler, with change listeners (the engine reads the current value). */
export class SchedulerSettingsStore {
  private cache: SchedulerSettingsView | null = null;
  private readonly listeners = new Set<(c: SchedulerConfig) => void>();

  constructor(private readonly area: KeyValueArea) {}

  async view(): Promise<SchedulerSettingsView> {
    if (this.cache) return this.cache;
    const raw = (await this.area.get(SCHEDULER_SETTINGS_KEY))[SCHEDULER_SETTINGS_KEY];
    const base = { defaults: structuredClone(DEFAULT_SCHEDULER_CONFIG), bounds: SCHEDULER_CONFIG_BOUNDS };
    if (raw === undefined || raw === null) this.cache = { ...base, config: structuredClone(DEFAULT_SCHEDULER_CONFIG), isDefault: true };
    else {
      const r = validateSchedulerSettings(raw);
      this.cache = r.ok ? { ...base, config: r.config, isDefault: false } : { ...base, config: structuredClone(DEFAULT_SCHEDULER_CONFIG), isDefault: true, storedInvalid: true };
    }
    return this.cache;
  }

  async get(): Promise<SchedulerConfig> {
    return (await this.view()).config;
  }

  /** Validates, then stores. Nothing is written when a value is out of bounds. */
  async set(raw: unknown): Promise<SchedulerSettingsSave> {
    const r = validateSchedulerSettings(raw);
    if (!r.ok) return r;
    await this.area.set({ [SCHEDULER_SETTINGS_KEY]: r.config });
    this.cache = null;
    const view = await this.view();
    for (const l of this.listeners) l(view.config);
    return { ok: true, view };
  }

  /** Back to the built-in defaults. */
  async reset(): Promise<SchedulerSettingsView> {
    // null, not a removal: KeyValueArea has no remove, and null reads back as "use the defaults".
    await this.area.set({ [SCHEDULER_SETTINGS_KEY]: null });
    this.cache = { config: structuredClone(DEFAULT_SCHEDULER_CONFIG), defaults: structuredClone(DEFAULT_SCHEDULER_CONFIG), bounds: SCHEDULER_CONFIG_BOUNDS, isDefault: true };
    for (const l of this.listeners) l(this.cache.config);
    return this.cache;
  }

  /** Drops the cache (another extension page changed the stored value). */
  invalidate(): void {
    this.cache = null;
  }

  onChange(l: (c: SchedulerConfig) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}

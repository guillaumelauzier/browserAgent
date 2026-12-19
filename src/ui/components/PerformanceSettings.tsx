/**
 * Settings → Model provider → Performance (#174, PERF-15). Profile choice
 * and the active profile's parameters. Kept apart from approval, domain and
 * privacy settings: this card only ever writes `Settings.performance`.
 *
 * Runtime consumers of these values arrive in later PERF items; today the
 * card stores the choice.
 */
import type { PerformanceProfile, PerformanceSettings as PerfSettings, ProfileParameters } from '../../shared/types/settings';
import { PARAMETER_BOUNDS, PERFORMANCE_PROFILES, PROFILE_DEFAULTS, isValidNumber, resolveProfile, validatePerformance } from '../../agent/perf/profiles';
import { useBackground } from '../hooks/useBackground';
import { Button, Card, Field, Input, Select, Toggle } from './primitives';

export const PROFILE_INFO: Record<PerformanceProfile, { title: string; desc: string }> = {
  fast: { title: 'Fast', desc: 'Smallest models and shortest reasoning; keeps models loaded 30 min.' },
  balanced: { title: 'Balanced', desc: 'Default. Mid-size models with short reasoning; keeps models loaded 10 min.' },
  advanced: { title: 'Advanced', desc: 'Largest models, more reasoning and page context; unloads after 5 min.' },
};

type NumKey = keyof typeof PARAMETER_BOUNDS;
type BoolKey = Exclude<keyof ProfileParameters, NumKey>;

const NUMBER_FIELDS: { key: NumKey; label: string; hint: string }[] = [
  { key: 'keepAliveMinutes', label: 'Keep model loaded (minutes)', hint: 'keep_alive sent to a local server. 0 unloads after each call; at most 120.' },
  { key: 'numCtx', label: 'Context window (tokens)', hint: 'num_ctx requested from a local server.' },
  { key: 'reasoningBudgetChars', label: 'Reasoning budget (characters)', hint: 'Model reasoning allowed per call.' },
  { key: 'maxElementsPerDecision', label: 'Page elements per decision', hint: 'Elements sent to the model for each decision.' },
];

const BOOLEAN_FIELDS: { key: BoolKey; label: string }[] = [
  { key: 'pruneTools', label: 'Send only the tools a step can use' },
  { key: 'skipPlannerForSingleStep', label: 'Skip the planner for single-step tasks' },
  { key: 'completeVerifiedSteps', label: 'Complete verified steps without a model call' },
  { key: 'summaryFromLog', label: 'Summarize from the verified log when possible' },
  { key: 'warmUpOnPanelOpen', label: 'Warm up the model when the panel opens (local servers only)' },
];

export function PerformanceSettings() {
  const { settings, updateSettings } = useBackground();
  if (!settings) return null;
  const perf = validatePerformance(settings.performance);
  const active = resolveProfile(settings);
  // Always sends `overrides` (possibly {}): a patch replaces the stored overrides, and empty ones are dropped on save.
  const save = (next: PerfSettings) => void updateSettings({ performance: { profile: next.profile, overrides: next.overrides ?? {} } });

  const setOverride = <K extends keyof ProfileParameters>(key: K, value: ProfileParameters[K]) => {
    const own = { ...perf.overrides?.[perf.profile] };
    if (value === PROFILE_DEFAULTS[perf.profile][key]) delete own[key];
    else own[key] = value;
    const overrides = { ...perf.overrides, [perf.profile]: own };
    if (!Object.keys(own).length) delete overrides[perf.profile];
    save({ profile: perf.profile, overrides });
  };

  const reset = () => {
    const overrides = { ...perf.overrides };
    delete overrides[perf.profile];
    save({ profile: perf.profile, overrides });
  };

  const customized = Object.keys(perf.overrides?.[perf.profile] ?? {}).length > 0;

  return (
    <Card title="Performance">
      <div data-testid="performance-settings">
        <Field label="Profile" hint={PROFILE_INFO[perf.profile].desc}>
          <Select aria-label="Performance profile" value={perf.profile} onChange={(e) => save({ ...perf, profile: e.target.value as PerformanceProfile })}>
            {PERFORMANCE_PROFILES.map((p) => (
              <option key={p} value={p}>
                {PROFILE_INFO[p].title}: {PROFILE_INFO[p].desc}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid-2">
          {NUMBER_FIELDS.map((f) => (
            <Field key={`${perf.profile}-${f.key}-${active[f.key]}`} label={f.label} hint={f.hint}>
              <Input
                type="number"
                step={1}
                min={PARAMETER_BOUNDS[f.key].min}
                max={PARAMETER_BOUNDS[f.key].max}
                defaultValue={active[f.key]}
                aria-label={f.label}
                onBlur={(e) => {
                  // An empty field (or text a number input discards) is not 0.
                  const v = e.target.value.trim() === '' ? Number.NaN : Number(e.target.value);
                  // Invalid input is not saved; the field shows the current value again.
                  if (!isValidNumber(f.key, v)) e.target.value = String(active[f.key]);
                  else if (v !== active[f.key]) setOverride(f.key, v);
                }}
              />
            </Field>
          ))}
        </div>
        {BOOLEAN_FIELDS.map((f) => (
          <Toggle key={f.key} checked={active[f.key]} onChange={(v) => setOverride(f.key, v)} label={f.label} />
        ))}
        <div className="row end">
          {customized && <span className="muted small">Edited for {PROFILE_INFO[perf.profile].title}</span>}
          <Button size="sm" variant="ghost" disabled={!customized} onClick={reset}>
            Reset to profile defaults
          </Button>
        </div>
        <div className="muted small">
          Profiles change models, prompts and timing only. They never change approvals, execution mode, site rules or privacy. These values are stored now; the agent starts using them in later updates.
        </div>
      </div>
    </Card>
  );
}

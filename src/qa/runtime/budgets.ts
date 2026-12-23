/**
 * Compares repeated lab samples with a budget set by the owner (#352). There
 * are no default limits, and the result says "inconclusive" rather than guess.
 */
import { median } from '../../agent/perf/performanceSummary';
import { METRICS, type MetricName, type ProfileName, type RuntimeSample } from './contract';

export interface Budget {
  metric: MetricName;
  profile: ProfileName;
  /** In the unit of the metric. Set by the owner. */
  limit: number;
}

/** Fewer samples than this never give a verdict. */
export const MIN_SAMPLES = 5;

export type LikelyContributor = { name: string; /** Samples it took part in. */ samples: number; /** Median share in those samples. */ amount: number; confidence: 'medium' | 'low' };

export interface BudgetResult {
  label: 'lab observation';
  budget: Budget;
  verdict: 'within' | 'over' | 'inconclusive';
  /** Why there is no verdict; empty otherwise. */
  reason: string;
  samples: number;
  median?: number;
  /** The middle half of the samples. */
  spread?: { from: number; to: number };
  unit: 'ms' | 'score';
  /** Measured steps of the largest content paint, slowest first. */
  slowSteps: { name: string; ms: number }[];
  likely: LikelyContributor[];
  /** The result in words. Never names a cause that was not measured. */
  explanation: string;
}

/** Linear interpolation between the two nearest samples. */
export function quantile(values: readonly number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  const at = (s.length - 1) * q;
  const low = Math.floor(at);
  return s[low]! + (s[Math.min(low + 1, s.length - 1)]! - s[low]!) * (at - low);
}

const conditions = (s: RuntimeSample) => JSON.stringify([s.build, s.route, s.viewport.width, s.viewport.height, s.profile.how]);

export function compareWithBudget(budget: Budget, all: readonly RuntimeSample[]): BudgetResult {
  const { unit, label } = METRICS[budget.metric];
  const digits = unit === 'score' ? 3 : 0;
  const show = (n: number) => `${n.toFixed(digits)}${unit === 'ms' ? ' ms' : ''}`;
  const samples = all.filter((s) => s.profile.name === budget.profile);
  const measured = samples.flatMap((s) => s.values.filter((v) => v.metric === budget.metric));
  const base = { label: 'lab observation' as const, budget, unit, samples: measured.length };
  const undecided = (reason: string, more: Partial<BudgetResult> = {}): BudgetResult => ({
    ...base,
    slowSteps: [],
    likely: [],
    ...more,
    verdict: 'inconclusive',
    reason,
    explanation: `Lab observation, ${budget.profile} load: no verdict on the ${label}. ${reason}`,
  });

  if (!Number.isFinite(budget.limit) || budget.limit <= 0) return undecided('The budget is not a positive number.');
  if (new Set(samples.map(conditions)).size > 1) return undecided('The samples come from different builds, pages, window sizes or load set-ups.');
  if (measured.length < MIN_SAMPLES) {
    const absent = samples.flatMap((s) => s.missing.filter((m) => m.metric === budget.metric))[0]?.reason;
    return undecided(`${measured.length} of at least ${MIN_SAMPLES} samples have a value.${absent ? ` ${absent}` : ''}`);
  }

  const values = measured.map((v) => v.value);
  const mid = median(values)!;
  const spread = { from: quantile(values, 0.25), to: quantile(values, 0.75) };
  const stats = { median: mid, spread };
  const slowSteps =
    budget.metric === 'lcp'
      ? [...new Set(samples.flatMap((s) => s.steps.map((x) => x.name)))]
          .map((name) => ({ name, ms: median(samples.map((s) => s.steps.find((x) => x.name === name)?.ms ?? 0))! }))
          .filter((s) => s.ms > 0)
          .sort((a, b) => b.ms - a.ms)
      : [];
  const seen = new Map<string, number[]>();
  for (const s of samples) for (const c of s.contributors) if (c.metric === budget.metric) seen.set(c.name, [...(seen.get(c.name) ?? []), c.amount]);
  const likely = [...seen]
    .map(([name, amounts]): LikelyContributor => ({ name, samples: amounts.length, amount: median(amounts)!, confidence: amounts.length * 3 >= samples.length * 2 ? 'medium' : 'low' }))
    .sort((a, b) => b.samples - a.samples || b.amount - a.amount)
    .slice(0, 5);

  if (spread.from <= budget.limit && spread.to > budget.limit) {
    return undecided(`The middle half of ${values.length} samples, ${show(spread.from)} to ${show(spread.to)}, lies on both sides of the budget of ${show(budget.limit)}.`, { ...stats, slowSteps, likely });
  }
  const over = mid > budget.limit;
  if (!over && measured.some((v) => v.lowerBound)) return undecided('Some entries were not kept, so the real value may be higher.', { ...stats, slowSteps, likely });

  const parts = [`Lab observation, ${budget.profile} load: the median ${label} is ${show(mid)} over ${values.length} samples (middle half ${show(spread.from)} to ${show(spread.to)}), ${over ? 'over' : 'within'} the budget of ${show(budget.limit)}.`];
  if (over) {
    if (slowSteps[0]) parts.push(`Slowest measured step: ${slowSteps[0].name}, ${show(slowSteps[0].ms)}.`);
    parts.push(likely.length ? `Likely contributors: ${likely.map((c) => `${c.name} (${c.confidence} confidence, in ${c.samples} of ${samples.length} samples)`).join('; ')}. The cause was not measured.` : 'No contributor could be named.');
  }
  return { ...base, ...stats, verdict: over ? 'over' : 'within', reason: '', slowSteps, likely, explanation: parts.join(' ') };
}

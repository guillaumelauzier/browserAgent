/**
 * How long pictures take, against a limit set by the owner (#352, #371). There is no default limit. One slow load can be
 * the network, so a page over the limit is loaded again: a picture is slow when it was over the limit in two loads.
 */
import type { RawObservation } from '../findings/contract';
import type { RuntimeSample } from './contract';
import { contextText, type RunContext } from './observations';
import { assetName } from './sample';

/** The first load included. */
export const MAX_LOADS = 3;
const SLOW_LOADS = 2;

type State = 'slow' | 'within' | 'open' | 'unmeasured';
interface Timed { name: string; times: { ms: number; waiting: boolean }[]; state: State }

function timed(samples: readonly RuntimeSample[], limitMs: number): Timed[] {
  const found = new Map<string, Timed['times']>();
  for (const s of samples) {
    /** Addresses are kept without identifiers, so several pictures can share a name. The slowest counts. */
    const slowest = new Map<string, { ms: number; waiting: boolean }>();
    for (const p of s.pictures) {
      const name = assetName(p.asset);
      if (!found.has(name)) found.set(name, []);
      // A picture from the browser's own store, or one that was waited for less than the limit, shows no time.
      if (p.stored || (p.waiting && p.ms <= limitMs)) continue;
      if (p.ms > (slowest.get(name)?.ms ?? -1)) slowest.set(name, { ms: p.ms, waiting: p.waiting === true });
    }
    for (const [name, t] of slowest) found.get(name)!.push(t);
  }
  return [...found].map(([name, times]) => {
    const over = times.filter((t) => t.ms > limitMs).length;
    const within = times.length - over;
    return { name, times, state: !times.length ? 'unmeasured' : over >= SLOW_LOADS ? 'slow' : over && within < SLOW_LOADS ? 'open' : 'within' };
  });
}

/** Whether another load, without the browser's stored files, could decide more. */
export function needsAnotherLoad(samples: readonly RuntimeSample[], limitMs: number): boolean {
  if (samples.length >= MAX_LOADS || samples.some((s) => s.hidden)) return false;
  return timed(samples, limitMs).some((p) => p.state === 'open' || (p.state === 'unmeasured' && samples.length === 1));
}

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(2))} s`;
const listed = (all: readonly Timed[]) => all.slice(0, 5).map((p) => `${p.name}${p.times.length ? ` (${p.times.map((t) => (t.waiting ? `not there after ${seconds(t.ms)}` : seconds(t.ms))).join(', ')})` : ''}`).join('; ') + (all.length > 5 ? ` and ${all.length - 5} more` : '');

/** One result per page, or undefined when the page shows no picture. `samples`: the loads of the page, in order. */
export function pictureObservation(samples: readonly RuntimeSample[], limitMs: number, ctx: RunContext): RawObservation | undefined {
  const last = samples.at(-1);
  const all = timed(samples, limitMs);
  if (!last || !all.length) return undefined;
  const slow = all.filter((p) => p.state === 'slow');
  const undecided = all.filter((p) => p.state === 'open' || p.state === 'unmeasured');
  const hidden = samples.some((s) => s.hidden);
  const actual = hidden ? 'The page was in the background during the check, where loading can take longer.'
    : slow.length ? `Over the limit of ${seconds(limitMs)} in ${SLOW_LOADS} or more of ${samples.length} loads: ${listed(slow)}.`
    : undecided.length ? `Could not be timed often enough: ${listed(undecided)}.`
    : `Every picture arrived within ${seconds(limitMs)}, or was late only once in ${MAX_LOADS} loads.`;
  const expected = `Every picture arrives within ${seconds(limitMs)}, the limit set by the owner`;
  return {
    id: `${ctx.checkId}-pictures`,
    runId: ctx.runId,
    projectKey: ctx.projectKey,
    basis: 'observed',
    component: ctx.area,
    rule: 'image-in-time',
    failureCondition: 'A picture takes longer than the owner allows',
    title: 'Picture loads slowly',
    build: last.build,
    url: ctx.url,
    viewport: last.viewport,
    ...(ctx.locale ? { locale: ctx.locale } : {}),
    userState: ctx.userState,
    expected,
    actual,
    steps: ['Open the page', 'Load it again without the stored files of the browser', 'Measure how long each picture takes from its request to its end'],
    attempts: hidden || (!slow.length && undecided.length) ? 0 : 1,
    failures: !hidden && slow.length ? 1 : 0,
    audience: ctx.audience,
    severity: { level: 'medium', rationale: 'Visitors wait for the picture longer than the owner allows' },
    impact: { blocksCriticalPath: false, accessibilityBarrier: false },
    confidence: 'medium',
    acceptanceTest: `${expected}, in a repeated check of the same page`,
    observedAt: last.observedAt,
    evidence: [{ kind: 'text', ref: 'runtime-context', text: contextText(last) }],
  };
}

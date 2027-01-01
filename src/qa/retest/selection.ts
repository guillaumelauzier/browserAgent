/** Which checks a retest replays (#357): the shortest failing path first, then related checks, within the limit. */
import type { RedactedFinding } from '../findings/group';
import type { RedactedObservation } from '../findings/redact';
import { pinsOf, type RunConditions } from './pins';
import type { ReplayItem } from './runner';

/** Failures by where and for whom they happened: the same check on another device is another path. */
function byPlace(observations: readonly RedactedObservation[], conditions: RunConditions | undefined): RedactedObservation[][] {
  const places = new Map<string, RedactedObservation[]>();
  for (const o of observations) {
    const place = JSON.stringify([o.route, o.viewport.width, o.viewport.height, o.locale ?? conditions?.locale ?? '', o.userState, o.audience.label,
      o.journey?.id, o.journey?.version, o.journey?.digest]);
    const existing = places.get(place);
    if (existing) existing.push(o);
    else places.set(place, [o]);
  }
  return [...places.values()];
}

/** One item for each place where the finding failed, shortest path first. */
export function failingItems(f: RedactedFinding, conditions: RunConditions | undefined): ReplayItem[] {
  return byPlace(f.occurrences.filter((o) => o.basis === 'observed' && o.failures > 0), conditions)
    .map((group): ReplayItem => {
      const newest = group.reduce((a, b) => b.observedAt >= a.observedAt ? b : a);
      const shortest = group.filter((o) => o.build === newest.build)
        .reduce((a, b) => b.steps.length < a.steps.length ? b : a, newest);
      return {
        fingerprint: f.fingerprint,
        title: f.title,
        component: f.component,
        rule: f.rule,
        route: newest.route,
        audienceLabel: newest.audience.label,
        steps: shortest.steps,
        expected: newest.expected,
        acceptanceTest: newest.acceptanceTest,
        before: pinsOf(newest, conditions),
        intermittent: f.state === 'intermittent',
        ...(newest.journey && { journey: newest.journey }),
      };
    })
    .sort((a, b) => a.steps.length - b.steps.length);
}

/** Names an item without the build, so the same check has the same name after a new report. A journey with other content is another check. */
export const itemId = ({ fingerprint, route, audienceLabel, journey, before: { locale, viewport, userState } }: ReplayItem): string => JSON.stringify([fingerprint, route, viewport, locale, userState, audienceLabel, ...(journey ? [journey.version, journey.digest] : [])]);

export interface LeftOut {
  fingerprint: string;
  title: string;
  why: 'limit' | 'unrelated' | 'not-replayable';
  /** Why it cannot be replayed. */
  reason?: string;
}
export interface Selection {
  items: ReplayItem[];
  /** Conditions of the chosen finding that did not fit or cannot be replayed. It cannot count as fixed then. */
  cut: number;
  leftOut: LeftOut[];
}

/**
 * `defects` are the confirmed and intermittent findings of a run, most urgent
 * first. Without a `target` all of them are candidates. A related finding is
 * replayed under all its conditions or not at all. `refused` says why an item
 * cannot be replayed.
 */
export function selectChecks(defects: readonly RedactedFinding[], conditions: RunConditions | undefined, limit: number, target?: string, refused: (item: ReplayItem) => string | undefined = () => undefined): Selection {
  const chosen = defects.find((f) => f.fingerprint === target);
  const all = chosen ? failingItems(chosen, conditions) : [];
  const refusedOwn = all.map((item) => ({ item, reason: refused(item) }));
  const own = refusedOwn.filter(({ reason }) => !reason).map(({ item }) => item);
  const items = own.slice(0, limit);
  const out: Selection = { items, cut: all.length - items.length, leftOut: [] };
  const no = refusedOwn.find(({ reason }) => reason)?.reason;
  if (chosen && no) out.leftOut.push({ fingerprint: chosen.fingerprint, title: chosen.title, why: 'not-replayable', reason: no });
  const rank = (f: RedactedFinding): number => {
    if (chosen && f.component === chosen.component) return 0;
    if (chosen && f.routes.some((r) => chosen.routes.includes(r))) return 1;
    return f.impact.blocksCriticalPath ? 2 : chosen ? -1 : 3;
  };
  const others = defects.filter((f) => f !== chosen);
  for (const f of [...others].sort((a, b) => rank(a) - rank(b))) {
    const items = failingItems(f, conditions);
    const reason = items.map(refused).find(Boolean);
    const why = rank(f) < 0 ? 'unrelated' : reason ? 'not-replayable' : out.items.length + items.length > limit ? 'limit' : undefined;
    if (why) out.leftOut.push({ fingerprint: f.fingerprint, title: f.title, why, ...(why === 'not-replayable' && { reason: reason! }) });
    else out.items.push(...items);
  }
  return out;
}

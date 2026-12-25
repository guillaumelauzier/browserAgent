/** The facts of a capability run (#370) for the QA reports (#355). */
import type { FindingSnapshot } from '../qa/findings/group';
import type { CoverageItem, RawRunFacts } from '../qa/report/contract';
import type { RunMeta } from './store';
import type { Capability } from './types';
import { itemView, type ItemResult, type StoredRun } from './view';

export function reportFacts(meta: RunMeta, stored: StoredRun, snapshot: FindingSnapshot, report: NonNullable<Capability['report']>): RawRunFacts {
  const routes = stored.items.flatMap((r): CoverageItem[] => {
    const { url: name, state, message } = itemView(r);
    if (state === 'completed') return (r.result as ItemResult | undefined)?.coverage ?? [{ area: 'route', name, outcome: 'tested' }];
    if (state === 'blocked' || state === 'failed') return [{ area: 'route', name, outcome: 'blocked', reason: message ?? 'The page could not be checked.' }];
    return [{ area: 'route', name, outcome: 'not-run' }];
  });
  const sizes = [...new Set(snapshot.observations.map((o) => `${o.viewport.width}x${o.viewport.height}`))];
  return {
    id: meta.evidenceRunId,
    startedAt: meta.startedAt!,
    // From the record, so that saving again after an interruption gives the same report.
    endedAt: Math.max(meta.startedAt!, stored.run.updatedAt),
    status: stored.run.status === 'completed' ? 'completed' : 'partial',
    coverage: [...routes, ...sizes.map((s): CoverageItem => ({ area: 'device', name: `Browser window ${s}`, outcome: 'tested' })), ...(meta.background ? [{ area: 'device', name: 'Content that loads only on a visible page', outcome: 'unsupported', reason: 'The pages were opened in background tabs, which the browser does not draw.' } as CoverageItem] : []), ...report.notCovered.map((c): CoverageItem => ({ ...c, outcome: 'unsupported' }))],
  };
}

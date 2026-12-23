/**
 * One row per project (#357). Every number comes with what it is a part of,
 * and there is no order of merit: projects with other plans cannot be compared.
 */
import { AREAS } from '../report/contract';
import type { QaRun } from '../report/run';
import { projectOf } from './compare';
import type { HistoryEntry } from './history';
import type { RetestOutcome } from './outcome';
import { isKnownBuild, type RunConditions } from './pins';

/** What the portfolio needs of a run. Runs never change, so it is made once. */
export interface RunDigest {
  runId: string;
  startedAt: number;
  projectKey?: string;
  builds: string[];
  coverage: { planned: number; tested: number; blocked: number; notRun: number; unsupported: number };
  /** Equal for two runs that planned the same and tested under the same conditions. */
  scope: string;
  defects: { fingerprint: string; title: string; blocker: boolean }[];
}

export function digestRun(run: QaRun): RunDigest {
  const { coverage, id, startedAt } = run.facts;
  const { observations, defects } = run.snapshot;
  const n = (o: (typeof coverage)[number]['outcome']) => coverage.filter((c) => c.outcome === o).length;
  const distinct = (xs: string[]) => [...new Set(xs)].sort();
  const projectKey = projectOf(run);
  return {
    runId: id,
    startedAt,
    ...(projectKey && { projectKey }),
    builds: distinct(observations.map((o) => o.build)),
    coverage: { planned: coverage.length, tested: n('tested'), blocked: n('blocked'), notRun: n('not-run'), unsupported: n('unsupported') },
    scope: JSON.stringify([AREAS.map((a) => distinct(coverage.filter((c) => c.area === a).map((c) => c.name))), distinct(observations.map((o) => JSON.stringify([o.viewport.width, o.viewport.height, o.locale ?? '', o.userState, o.audience.label])))]),
    defects: defects.map((f) => ({ fingerprint: f.fingerprint, title: f.title, blocker: f.impact.blocksCriticalPath })),
  };
}

export interface PortfolioRow {
  projectKey: string;
  name?: string;
  /** The report behind the numbers. */
  runId: string;
  startedAt: number;
  builds: string[];
  /** The conditions of the run are recorded, so it can be compared. */
  comparable: boolean;
  /** Later runs that are not used because their conditions are not recorded. */
  laterRuns: number;
  coverage: RunDigest['coverage'];
  defects: number;
  blockers: number;
  topBlockers: string[];
  /** Latest retest since the run of each of its defects, by outcome. */
  retests: Partial<Record<RetestOutcome, number>>;
  notRetested: number;
  /** The run before it with the same plan and conditions. */
  trend?: { runId: string; startedAt: number; tested: number; defects: number };
}
const TOP = 3;

const comparable = (d: RunDigest, c: RunConditions | undefined): boolean => !!c && d.builds.length === 1 && isKnownBuild(d.builds[0]!) && d.coverage.planned > 0;
const conditionsText = (c: RunConditions): string => JSON.stringify([c.environment, c.origin, c.audienceId, c.audienceVersion, c.testVersion, c.locale]);

/** `history` is newest first. */
export function portfolio(runs: readonly (RunDigest & { conditions?: RunConditions })[], names: ReadonlyMap<string, string>, history: ReadonlyMap<string, readonly HistoryEntry[]>): PortfolioRow[] {
  const keys = [...new Set(runs.flatMap((r) => r.projectKey ?? []))];
  return keys
    .map((projectKey): PortfolioRow => {
      const own = runs.filter((r) => r.projectKey === projectKey).sort((a, b) => b.startedAt - a.startedAt);
      const usable = own.filter((r) => comparable(r, r.conditions));
      const run = usable[0] ?? own[0]!;
      const earlier = usable.slice(1).find((r) => r.scope === run.scope && conditionsText(r.conditions!) === conditionsText(run.conditions!));
      const blockers = run.defects.filter((d) => d.blocker);
      const retests: PortfolioRow['retests'] = {};
      let notRetested = 0;
      for (const d of run.defects) {
        const last = history.get(projectKey)?.find((e) => e.fingerprint === d.fingerprint && e.testedAt > run.startedAt);
        if (last) retests[last.outcome] = (retests[last.outcome] ?? 0) + 1;
        else notRetested++;
      }
      const name = names.get(projectKey);
      return {
        projectKey,
        ...(name && { name }),
        runId: run.runId,
        startedAt: run.startedAt,
        builds: run.builds,
        comparable: usable.length > 0,
        laterRuns: usable.length ? own.indexOf(run) : 0,
        coverage: run.coverage,
        defects: run.defects.length,
        blockers: blockers.length,
        topBlockers: blockers.slice(0, TOP).map((d) => d.title),
        retests,
        notRetested,
        ...(earlier && { trend: { runId: earlier.runId, startedAt: earlier.startedAt, tested: earlier.coverage.tested, defects: earlier.defects.length } }),
      };
    })
    .sort((a, b) => (a.name ?? a.projectKey).localeCompare(b.name ?? b.projectKey));
}

/** Retests (#357) on a synthetic site: one state per build, no browser and no network. */
import type { RawObservation } from '../../../src/qa/findings/contract';
import type { RunConditions } from '../../../src/qa/retest/pins';
import type { ProjectInput } from '../../../src/qa/retest/project';
import { RetestService } from '../../../src/qa/retest/RetestService';
import { RetestStore, openQaRetestsDatabase } from '../../../src/qa/retest/RetestStore';
import type { ReplayRequest, ReplayResult, ReplayRunner } from '../../../src/qa/retest/runner';
import type { RawRunFacts } from '../../../src/qa/report/contract';
import { QaReportStore, openQaDatabase } from '../../../src/qa/store/QaReportStore';
import { PROJECT, kept } from './observations';
import { makeRun } from './reportRun';

export const ORIGIN = 'https://staging.example.test';
export const START = Date.UTC(2026, 0, 10, 12, 0, 0);
/** When the run with the findings was made. */
export const FOUND = Date.UTC(2026, 0, 5, 9, 0, 0);

export const CONDITIONS: RunConditions = { environment: 'staging', origin: ORIGIN, audienceId: 'buyers', audienceVersion: '2', testVersion: 't1', locale: 'en-GB', buildConfirmed: true };
export const SETUP: ProjectInput = { name: 'Synthetic shop', environment: 'staging', origin: ORIGIN, audienceId: 'buyers', audienceVersion: '2', testVersion: 't1', marker: 'build', checksPerRun: 10, runsPerDay: 5, everyHours: 0, onBuild: true };

const log = (id: string) => [{ kind: 'text' as const, ref: `log-${id}`, text: 'Order list read after the reload' }];
export const observation = (over: Partial<RawObservation> = {}) => kept({ observedAt: FOUND + 1000, evidence: log(over.id ?? 'obs-1'), ...over });
export const savedRun = (id: string, startedAt: number, observations: Partial<RawObservation>[], over: Partial<RawRunFacts> = {}) =>
  makeRun(
    { id, startedAt, endedAt: startedAt + 60_000, status: 'completed', coverage: [{ area: 'route', name: '/checkout', outcome: 'tested' }, { area: 'journey', name: 'Buy an item', outcome: 'tested' }], ...over },
    observations.map((o, i) => observation({ id: `obs-${i + 1}`, runId: id, observedAt: startedAt + 1000 + i, ...o })),
  );

type Site = {
  /** What the site shows in its meta tag. */
  build: string | undefined;
  /** Which attempts fail, by build: a pattern such as `F`, `P` or `PF`, repeated. */
  behaviour: Record<string, string>;
  change: (r: ReplayResult, request: ReplayRequest) => unknown;
};

let databases = 0;

export async function retestHarness(observations: Partial<RawObservation>[] = [{}], setup: Partial<ProjectInput> = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const n = ++databases;
  const qaDb = openQaDatabase(`retest-qa-${n}`);
  const db = openQaRetestsDatabase(`retests-${n}`);
  const runs = new QaReportStore({ getDb: () => qaDb, now });
  const store = new RetestStore(() => db);
  const site: Site = { build: 'build-41', behaviour: { 'build-41': 'F' }, change: (r) => r };
  const requests: ReplayRequest[] = [];
  const looks: string[] = [];
  /** Set to hold every replay until `release` is called. */
  const gate: { held?: Promise<void>; release: () => void } = { release: () => undefined };
  const hold = () => (gate.held = new Promise((resolve) => (gate.release = () => ((gate.held = undefined), resolve()))));
  const runner: ReplayRunner = {
    review: async (_p, items) => ({ refused: items.map(() => undefined) }),
    busy: () => undefined,
    readBuild: async (t) => (looks.push(t.origin), site.build),
    replay: async (request) => {
      requests.push(request);
      const pattern = site.behaviour[site.build ?? ''] ?? 'P';
      await gate.held;
      const { build: _b, origin: _o, ...ran } = request.pins;
      const attempts = Array.from({ length: request.attempts }, (_, i) => {
        const actedAt = (clock.now += 1000);
        return { passed: pattern[i % pattern.length] === 'P', actedAt, evidence: [{ ref: `seen-${i}`, observedAt: actedAt + 1 }] };
      });
      return site.change({ address: `${request.origin}${request.item.route}`, ...(site.build && { build: site.build }), ran, attempts }, request) as ReplayResult;
    },
  };
  /** A new service on the same storage is what a restarted worker has. */
  const start = (over: { runner?: ReplayRunner | undefined; runMs?: number } = {}) => {
    const use = 'runner' in over ? over.runner : runner;
    return new RetestService({ runs, store, ...(use && { runner: use }), ...(over.runMs && { runMs: over.runMs }), loadPrivateAddresses: async () => undefined, now });
  };
  const service = start();
  const run = await savedRun('run-1', FOUND, observations);
  await runs.saveRun(run);
  await service.saveConditions('run-1', CONDITIONS);
  await service.saveProject('run-1', { ...SETUP, ...setup });
  const fingerprint = run.snapshot.defects[0]!.fingerprint;

  /** Deploys a build, then plans, starts and waits. Gives the newest result. */
  const retest = async (build: string, behaviour?: string, s = service) => {
    clock.now += 60_000;
    site.build = build;
    if (behaviour) site.behaviour[build] = behaviour;
    const input = { runId: 'run-1', fingerprint, build };
    const r = await s.start(input, (await s.plan(input)).digest);
    if (r.status !== 'started') throw new Error(`not started: ${r.status}`);
    await s.idle();
    return (await store.history(PROJECT, fingerprint))[0]!;
  };
  const noted = async (fp = fingerprint, runId = 'run-1') => (await runs.getRun(runId)).annotations.find((a) => a.fingerprint === fp)?.retest?.status;
  return { clock, runs, store, site, requests, looks, hold, gate, runner, start, service, run, fingerprint, retest, noted, db, qaDb };
}
export type RetestHarness = Awaited<ReturnType<typeof retestHarness>>;

/**
 * Runs retests and keeps their results (#357).
 *
 *   plan ─▶ owner starts it ─┐
 *   new build seen or sent ──┴▶ claim (saved first) ─▶ runner ─▶ decide ─▶ history, notes
 *
 * A run is claimed on disk before anything is opened, so a repeated
 * notification, a double click or a restarted worker starts nothing twice.
 * One run at a time; the stop switch ends it and blocks every trigger until
 * the owner allows retests again, also after a restart.
 */
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import { AgentError } from '../../shared/types/results';
import type { QaRun } from '../report/run';
import type { QaReportStore } from '../store/QaReportStore';
import { compareRuns, projectOf, type ComparedRun, type Comparison } from './compare';
import { NOTE_STATUS, judgeFinding, newestFirst, retestedBuild, type HistoryEntry, type Measured } from './history';
import { isOnOrigin } from './origin';
import { OUTCOME_LABELS, passesNeeded } from './outcome';
import { audiencePin, isBuildName, isKnownBuild, journeyTestVersion, pinProblems, pinText, sameBuild, type PinName, type Pins, type RunConditions } from './pins';
import { digestRun, portfolio, type PortfolioRow, type RunDigest } from './portfolio';
import { checkConditions, checkProject, type ProjectInput, type RetestProject } from './project';
import { PROBLEMS, REPORTABLE, RUNTIME_TEST_VERSION, type Problem, type ReplayAttempt, type ReplayItem, type ReplayRequest, type ReplayResult, type ReplayRunner } from './runner';
import { failingItems, itemId, selectChecks, type LeftOut } from './selection';
import type { RetestRun, RetestStore, Trigger } from './RetestStore';

/** A run that takes longer is stopped. */
export const RUN_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
const MAX_ATTEMPTS = 50;

export interface PlanInput {
  /** The saved run with the findings. */
  runId: string;
  build: string;
  /** Without it, all defects of the run are candidates. */
  fingerprint?: string;
}
export interface PlannedItem extends ReplayItem {
  id: string;
  attempts: number;
}
export interface RetestPlan {
  digest: string;
  projectKey: string;
  build: string;
  origin: string;
  environment: string;
  items: PlannedItem[];
  /** Conditions of the chosen finding that did not fit or cannot be replayed. */
  cut: number;
  leftOut: LeftOut[];
  /** Journeys that may change data on the site. The owner confirms that at the start. */
  changes: string[];
  /** Earlier runs of exactly this plan. */
  round: number;
  /** Why the results could not be compared; such a plan cannot be started. */
  problem?: string;
  /** Why the runner cannot carry it out; such a plan cannot be started either. */
  blocked?: string;
}
export type StartResult = { status: 'started' | 'duplicate'; id: string } | { status: 'ignored'; reason: string };

export interface OwnerResult {
  build: string;
  /** Items the owner tested, by ID. */
  tested: readonly string[];
  /** In each of them. */
  passes: number;
  failures: number;
  problem?: Problem;
  /** The owner saw the build on the site. */
  buildSeen: boolean;
  /** Conditions that were not the same. */
  differs: readonly PinName[];
}

export interface RetestState {
  canRun: boolean;
  stopped: boolean;
  running?: Pick<RetestRun, 'id' | 'projectKey' | 'build' | 'trigger' | 'startedAt'>;
}
export interface RetestDetail {
  projectKey: string;
  project?: RetestProject;
  conditions?: RunConditions;
  findings: { fingerprint: string; title: string; items: (ReplayItem & { id: string })[]; history: HistoryView[] }[];
}
/** `missingRuns`: reports it rests on that are not saved here any more. */
export type HistoryView = HistoryEntry & { missingRuns: string[] };

export interface RetestServiceDeps {
  runs: Pick<QaReportStore, 'listRuns' | 'getRun' | 'runsWith' | 'annotate'>;
  store: RetestStore;
  /** Without one nothing can be started. */
  runner?: ReplayRunner;
  loadPrivateAddresses: () => Promise<unknown>;
  now?: () => number;
  runMs?: number;
}

const refuse = (code: 'INVALID_ACTION' | 'INVALID_STATE' | 'APPROVAL_STALE', message: string): never => {
  throw new AgentError(code, message, false);
};
const NO_RUNNER = 'A retest cannot be started: this version has no test runner. You can enter a result yourself or compare two saved runs.';

/** Ends when `signal` does, even if the work does not. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error('aborted'));
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Turns what a runner returned into facts. Nothing in it is taken on trust. */
export function measureReplay(request: ReplayRequest, result: ReplayResult | undefined, since: number): Measured {
  const { item, pins } = request;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const attempts: readonly ReplayAttempt[] = Array.isArray(result?.attempts) ? result.attempts.slice(0, MAX_ATTEMPTS) : [];
  const fresh = (a: ReplayAttempt) => (Array.isArray(a.evidence) ? (a.evidence as ReplayAttempt['evidence']).filter((e) => a.actedAt >= since && e?.observedAt >= a.actedAt && typeof e.ref === 'string') : []);
  const passed = attempts.filter((a) => a?.passed === true);
  const reported = result?.problem;
  const problem: Problem | undefined = !result || !result.ran || !Array.isArray(result.attempts) ? 'not-read' : reported !== undefined ? (Object.hasOwn(PROBLEMS, reported) ? reported : 'not-read') : isOnOrigin(result.address, request.origin) ? undefined : 'wrong-origin';
  const ran = result?.ran;
  return {
    route: item.route,
    before: item.before,
    after: { build: pins.build, origin: pins.origin, environment: text(ran?.environment), locale: text(ran?.locale), viewport: text(ran?.viewport), audience: text(ran?.audience), userState: text(ran?.userState), testVersion: text(ran?.testVersion) },
    intermittent: item.intermittent,
    confirmed: isBuildName(result?.build) && sameBuild(result.build, pins.build),
    ...(problem && { problem }),
    passes: passed.filter((a) => fresh(a).length).length,
    unproven: passed.filter((a) => !fresh(a).length).length,
    failures: attempts.length - passed.length,
    evidence: attempts.flatMap((a) => (a ? fresh(a).map((e) => e.ref.slice(0, 200)) : [])),
  };
}

export class RetestService {
  /** Set before anything is awaited, and kept until the runner itself has ended. */
  private active: AbortController | undefined;
  /** The switch was used in this worker. It counts even if it could not be saved. */
  private halted = false;
  private work: Promise<unknown> = Promise.resolve();
  private recovered: Promise<void> | undefined;
  private readonly digests = new Map<string, RunDigest>();

  constructor(private readonly d: RetestServiceDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** What other work in the browser is told while a retest uses it. */
  activeLabel = (): string | undefined => (this.active ? 'A QA retest is running. Wait for it or stop it in the QA tab first.' : undefined);

  /** Resolves when the run under way has ended. */
  idle = (): Promise<unknown> => this.work;

  /** Closes what an earlier worker left open. Nothing is started again. Called at every worker start and awaited by every trigger. */
  recover(): Promise<void> {
    return (this.recovered ??= (async () => {
      for (const run of await this.d.store.runs()) {
        if (run.status === 'running') {
          const cut = run.items.map((item): Measured => ({ route: item.route, before: item.before, after: { ...item.before, build: run.build }, intermittent: item.intermittent, confirmed: false, problem: 'interrupted', passes: 0, failures: 0, unproven: 0, evidence: [] }));
          await this.finish(run, 'interrupted', cut);
        } else if (!run.noted) await this.note(run);
      }
    })().catch((e: unknown) => {
      this.recovered = undefined;
      throw e;
    }));
  }

  async state(): Promise<RetestState> {
    await this.recover();
    const running = (await this.d.store.runs()).find((r) => r.status === 'running');
    return {
      canRun: !!this.d.runner,
      stopped: this.halted || (await this.d.store.stopped()),
      ...(running && { running: { id: running.id, projectKey: running.projectKey, build: running.build, trigger: running.trigger, startedAt: running.startedAt } }),
    };
  }

  /** The stop switch. */
  async stop(): Promise<void> {
    this.halted = true;
    this.active?.abort();
    await this.d.store.setStopped(true, this.now());
  }
  /** Only from the owner. */
  async allow(): Promise<void> {
    await this.d.store.setStopped(false, this.now());
    this.halted = false;
  }

  private async load(runId: string): Promise<ComparedRun & { projectKey: string }> {
    await this.d.loadPrivateAddresses();
    const [{ run }, conditions] = await Promise.all([this.d.runs.getRun(runId), this.d.store.conditions(runId)]);
    return { run, projectKey: projectOf(run) ?? refuse('INVALID_STATE', 'This run has no checks.'), ...(conditions && { conditions }) };
  }

  async detail(runId: string): Promise<RetestDetail> {
    const { run, conditions, projectKey } = await this.load(runId);
    const [project, history, saved] = await Promise.all([this.d.store.project(projectKey), this.d.store.history(projectKey), this.d.runs.listRuns()]);
    const here = new Set(saved.map((r) => r.id));
    const view = (e: HistoryEntry): HistoryView => ({ ...e, missingRuns: [e.runId, ...(e.afterRunId ? [e.afterRunId] : [])].filter((id) => !here.has(id)) });
    return {
      projectKey,
      ...(project && { project }),
      ...(conditions && { conditions }),
      findings: run.snapshot.defects.map((f) => ({
        fingerprint: f.fingerprint,
        title: f.title,
        items: failingItems(f, conditions).map((i) => ({ ...i, id: itemId(i) })),
        history: history.filter((e) => e.fingerprint === f.fingerprint).map(view),
      })),
    };
  }

  /** The project comes from the saved run, the rest from the owner's form. */
  async saveProject(runId: string, input: ProjectInput): Promise<void> {
    await this.d.store.saveProject(checkProject((await this.load(runId)).projectKey, input));
  }
  async saveConditions(runId: string, conditions: RunConditions): Promise<void> {
    await this.load(runId);
    await this.d.store.saveConditions(runId, checkConditions(conditions));
  }

  /** Name of the tag that shows the build on this page, if the owner set up retests for its site. */
  async markerFor(projectKey: string, url: string): Promise<string | undefined> {
    const p = await this.d.store.project(projectKey);
    return p && isOnOrigin(url, p.origin) ? p.marker : undefined;
  }
  /**
   * Conditions of a run the extension made itself. Every page has to have shown
   * its build: {@link markerFor} finds one only on the site of the setup, so the
   * setup says the rest. What the owner recorded stays.
   */
  async recordOwn(run: QaRun): Promise<void> {
    const ran = run.snapshot.observations.filter((o) => o.attempts > 0);
    const projectKey = projectOf(run);
    const p = projectKey && (await this.d.store.project(projectKey));
    if (!p || (p.testVersion !== RUNTIME_TEST_VERSION && ran.some((o) => !o.journey)) || !ran.length || !ran.every((o) => isKnownBuild(o.build)) || (await this.d.store.conditions(run.facts.id))) return;
    const { environment, origin, audienceId, audienceVersion, testVersion } = p;
    await this.d.store.saveConditions(run.facts.id, { environment, origin, audienceId, audienceVersion, testVersion, locale: '', buildConfirmed: true });
  }

  private pinsFor(item: ReplayItem, p: RetestProject, build: string): Pins {
    return { ...item.before, build, environment: p.environment, origin: p.origin, testVersion: item.journey ? journeyTestVersion(item.journey) : p.testVersion, audience: audiencePin(p, item.audienceLabel) };
  }

  private async prepare({ runId, build, fingerprint }: PlanInput, byOwner = true): Promise<{ plan: RetestPlan; project: RetestProject; key: string; maxMs?: number }> {
    if (!isBuildName(build)) refuse('INVALID_ACTION', 'Enter the build as the site shows it: letters, digits, dot, dash, plus or underscore, and not a word like "latest".');
    const { run, conditions, projectKey } = await this.load(runId);
    const project = (await this.d.store.project(projectKey)) ?? refuse('INVALID_STATE', 'Set up the retests of this project first.');
    const { defects } = run.snapshot;
    if (fingerprint !== undefined && !defects.some((f) => f.fingerprint === fingerprint)) refuse('INVALID_ACTION', 'Only confirmed and intermittent findings of this run can be retested.');
    const candidates = defects.flatMap((f) => failingItems(f, conditions));
    const review = await this.d.runner?.review(project, candidates, byOwner);
    const about = new Map(candidates.map((i, n) => [itemId(i), { cost: review?.cost?.[n] ?? { pages: 1, actions: 1 }, changes: review?.changes?.[n] }]));
    const refused = new Map(candidates.map((i, n) => [itemId(i), review?.refused[n]]));
    const { items, cut, leftOut } = selectChecks(defects, conditions, project.checksPerRun, fingerprint, (i) => refused.get(itemId(i)));
    const no = leftOut.find((l) => l.reason && (fingerprint === undefined || l.fingerprint === fingerprint));
    if (!items.length && !no) refuse('INVALID_STATE', defects.length ? 'No finding fits into the limit of checks per run.' : 'This run has no confirmed or intermittent finding.');
    const planned = items.map((i): PlannedItem => ({ ...i, id: itemId(i), attempts: passesNeeded(i.intermittent) }));
    const key = await sha256Hex(JSON.stringify(['qa-retest/1', projectKey, project.environment, project.origin, project.testVersion, planned.map((i) => i.id).sort()]));
    const round = (await this.d.store.runs()).filter((r) => r.key === key && sameBuild(r.build, build)).length;
    const problem = [...new Set(items.map((i) => pinText(pinProblems(i.before, this.pinsFor(i, project, build)))))].filter(Boolean).join(' ');
    const total = (of: 'pages' | 'actions') => planned.reduce((n, i) => n + i.attempts * about.get(i.id)!.cost[of], 0);
    const over = (of: 'pages' | 'actions', does: string) => (total(of) > (review?.limits?.[of] ?? Infinity) ? `This plan ${does} ${total(of)} ${of}, and the project allows ${review!.limits![of]} in one run.` : undefined);
    const changes = [...new Set(planned.flatMap((i) => about.get(i.id)!.changes ?? []))];
    const blocked =
      no && !items.some((i) => fingerprint === undefined || i.fingerprint === fingerprint)
        ? `${fingerprint === undefined ? 'No finding of this run can' : 'This finding cannot'} be replayed. ${no.reason}`
        : (review?.problem ?? over('pages', 'opens') ?? over('actions', 'takes'));
    const digest = await sha256Hex(JSON.stringify([key, runId, build, round, project, planned, cut, changes]));
    return { key, project, ...(review?.limits && { maxMs: review.limits.ms }), plan: { digest, projectKey, build, origin: project.origin, environment: project.environment, items: planned, cut, leftOut, changes, round, ...(problem && { problem }), ...(blocked && { blocked }) } };
  }

  /** What a retest would do. Opens nothing. */
  plan = async (input: PlanInput): Promise<RetestPlan> => (await this.prepare(input)).plan;

  /** Called for the owner's click on the plan with this digest. */
  start(input: PlanInput, digest: string, confirmChanges = false): Promise<StartResult> {
    return this.launch('manual', async () => {
      const p = await this.prepare(input);
      if (p.plan.digest !== digest) refuse('APPROVAL_STALE', 'Something changed since the plan was shown. Look at it again.');
      if (p.plan.changes.length && !confirmChanges) refuse('INVALID_ACTION', `This retest may change data on the site (${p.plan.changes.join(', ')}). Confirm that first.`);
      return { ...p, runId: input.runId };
    });
  }

  /**
   * A new build was announced. The message is untrusted: it may name a build
   * for a project the owner set up, and anything else in it refuses it.
   */
  async buildNotified(message: unknown): Promise<StartResult> {
    const m = message as { projectKey?: unknown; build?: unknown } | null;
    if (!m || typeof m !== 'object' || Object.keys(m).sort().join() !== 'build,projectKey' || typeof m.projectKey !== 'string' || !isBuildName(m.build)) return refuse('INVALID_ACTION', 'A build notification may only name a project and a build.');
    const project = await this.d.store.project(m.projectKey);
    if (!project?.onBuild) return { status: 'ignored', reason: 'Retests on a new build are off for this project.' };
    return this.automatic(project, m.build, 'build');
  }

  /** Looks for a new build where the owner turned that on and it is due. Called by the minute alarm. */
  async lookForBuilds(): Promise<void> {
    const { runner, store } = this.d;
    if (!runner || this.active || this.halted || runner.busy()) return;
    await this.recover();
    for (const p of await store.projects()) {
      if (!p.everyHours || this.active || this.halted || !(await store.takeLook(p.projectKey, p.everyHours * HOUR_MS, this.now()))) continue;
      const build = await this.exclusive((signal) => runner.readBuild({ origin: p.origin, marker: p.marker }, signal)).catch(() => undefined);
      // What the page says is no more than a build name, like a notification.
      if (isBuildName(build)) await this.automatic(p, build, 'schedule').catch(() => undefined);
    }
  }

  private automatic(project: RetestProject, build: string, trigger: Trigger): Promise<StartResult> {
    return this.launch(trigger, async () => {
      const baseline = (await this.runDigests()).filter((r) => r.projectKey === project.projectKey && r.conditions && r.defects.length).sort((a, b) => b.startedAt - a.startedAt)[0];
      if (!baseline) return 'There is no saved run with findings and recorded conditions.';
      if (baseline.builds.some((b) => sameBuild(b, build))) return 'The findings were made on this build.';
      return { ...(await this.prepare({ runId: baseline.runId, build }, false)), runId: baseline.runId };
    });
  }

  /** Holds the one place for work on a website. */
  private async exclusive<T>(work: (signal: AbortSignal) => Promise<T>, maxMs = Infinity): Promise<T> {
    if (this.halted) return refuse('INVALID_STATE', 'Retests are stopped. Allow them again first.');
    if (this.active) return refuse('INVALID_STATE', 'Another retest is running.');
    const active = (this.active = new AbortController());
    const timer = setTimeout(() => active.abort(), Math.min(this.d.runMs ?? RUN_MS, maxMs));
    let running: Promise<unknown> | undefined;
    try {
      running = work(active.signal);
      return (await untilAborted(running, active.signal)) as T;
    } finally {
      clearTimeout(timer);
      const free = () => {
        if (this.active === active) this.active = undefined;
      };
      if (running) void running.then(free, free);
      else free();
    }
  }

  private async launch(trigger: Trigger, prepare: () => Promise<string | { plan: RetestPlan; project: RetestProject; key: string; maxMs?: number; runId: string }>): Promise<StartResult> {
    const { runner, store } = this.d;
    if (!runner) return refuse('INVALID_STATE', NO_RUNNER);
    await this.recover();
    const p = await prepare();
    if (typeof p === 'string') return { status: 'ignored', reason: p };
    const { plan, project, key } = p;
    if (plan.problem) return refuse('INVALID_STATE', `The results could not be compared. ${plan.problem}`);
    if (plan.blocked) return refuse('INVALID_STATE', plan.blocked);
    const busy = runner.busy();
    if (busy) return refuse('INVALID_STATE', busy);
    const fingerprint = plan.items[0]!.fingerprint;
    const run: RetestRun = {
      id: crypto.randomUUID(),
      projectKey: plan.projectKey,
      trigger,
      key,
      build: plan.build,
      environment: project.environment,
      testVersion: project.testVersion,
      round: trigger === 'manual' ? plan.round : 0,
      baselineRunId: p.runId,
      items: plan.items,
      cut: plan.cut ? { [fingerprint]: plan.cut } : {},
      status: 'running',
      startedAt: this.now(),
      noted: false,
    };
    const claim = await store.claim(run, project.runsPerDay, () => !!this.active);
    if (claim.status === 'duplicate') return claim;
    this.work = this.execute(run, project, runner, trigger === 'manual' && plan.changes.length > 0, p.maxMs).catch(() => undefined);
    return { status: 'started', id: run.id };
  }

  private async execute(run: RetestRun, project: RetestProject, runner: ReplayRunner, mayChange: boolean, maxMs?: number): Promise<void> {
    const requests = run.items.map((item): ReplayRequest => ({ origin: project.origin, marker: project.marker, item, pins: this.pinsFor(item, project, run.build), attempts: passesNeeded(item.intermittent), mayChange }));
    const measured: Measured[] = [];
    const complete = await this.exclusive(async (signal) => {
      for (const request of requests) {
        const result = await runner.replay(request, signal).catch(() => undefined);
        if (signal.aborted) return false;
        measured.push(measureReplay(request, result, run.startedAt));
      }
      return true;
    }, maxMs).catch(() => false);
    const all = requests.map((r, i) => measured[i] ?? measureReplay(r, undefined, run.startedAt));
    await this.finish(run, complete ? 'finished' : 'interrupted', complete ? all : all.map((m) => ({ ...m, problem: 'interrupted' })));
  }

  /** Decides, and saves the results together with the end of the run. `measured` is in the order of the items. */
  private async finish(run: RetestRun, status: 'finished' | 'interrupted', measured: readonly Measured[]): Promise<void> {
    const at = this.now();
    const history = await this.d.store.history(run.projectKey);
    const entries = [...new Set(run.items.map((i) => i.fingerprint))].map((fingerprint): HistoryEntry => {
      const own = measured.filter((_, i) => run.items[i]!.fingerprint === fingerprint);
      return {
        id: `${run.id}-${fingerprint}`,
        projectKey: run.projectKey,
        fingerprint,
        title: run.items.find((i) => i.fingerprint === fingerprint)!.title,
        source: 'replay',
        runId: run.baselineRunId,
        ...judgeFinding(own, run.cut[fingerprint] ?? 0, history.filter((e) => e.fingerprint === fingerprint), at),
        testedAt: at,
        at,
      };
    });
    if (await this.d.store.close(run.id, status, at, entries)) await this.note(run);
  }

  private async note(run: RetestRun): Promise<void> {
    const entries = (await this.d.store.history(run.projectKey)).filter((e) => e.id.startsWith(`${run.id}-`));
    for (const e of entries) await this.annotate(e);
    await this.d.store.markNoted(run.id);
  }

  /** Whether something newer is known about the finding than this result. */
  private async superseded(e: HistoryEntry): Promise<boolean> {
    const [last] = await this.d.store.history(e.projectKey, e.fingerprint);
    return (last !== undefined && last.id !== e.id) || (await this.d.runs.runsWith(e.fingerprint)).some((r) => r.startedAt > e.testedAt);
  }

  /** Shows the result on the notes of the finding, if a saved run still has it. */
  private async annotate(e: HistoryEntry): Promise<void> {
    const [run] = await this.d.runs.runsWith(e.fingerprint);
    if (!run || (await this.superseded(e))) return;
    const noted = (await this.d.runs.getRun(run.id)).annotations.find((a) => a.fingerprint === e.fingerprint)?.retest;
    // The owner wrote something later than this test.
    if (noted && noted.at > e.testedAt) return;
    const status = NOTE_STATUS[e.outcome];
    const build = retestedBuild(e);
    if (status) await this.d.runs.annotate(e.fingerprint, { retest: { status, note: `${build ? `Build ${build}: ` : ''}${OUTCOME_LABELS[e.outcome]}. ${e.reason}`, at: e.testedAt } });
    // An earlier pass must not stay as the last word.
    else if (noted?.status === 'passed') await this.d.runs.annotate(e.fingerprint, { retest: { status: 'not-retested' } });
  }

  private async add(entries: readonly HistoryEntry[]): Promise<number> {
    const added = await this.d.store.addHistory(entries);
    for (const e of entries) if (added.includes(e.id)) await this.annotate(e);
    return added.length;
  }

  /** `requestId` is made when the form opens, so sending it twice saves one result. */
  async record(runId: string, fingerprint: string, requestId: string, r: OwnerResult): Promise<HistoryEntry> {
    const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 1000;
    if (!/^[0-9a-f-]{36}$/.test(requestId) || !isBuildName(r.build) || !Array.isArray(r.tested) || !Array.isArray(r.differs) || !count(r.passes) || !count(r.failures) || (r.problem !== undefined && !(REPORTABLE as readonly Problem[]).includes(r.problem))) refuse('INVALID_ACTION', 'Enter the build and how often it passed and failed.');
    const { run, conditions, projectKey } = await this.load(runId);
    const finding = run.snapshot.defects.find((f) => f.fingerprint === fingerprint) ?? refuse('INVALID_ACTION', 'Only confirmed and intermittent findings of this run can be retested.');
    const items = failingItems(finding, conditions);
    const tested = items.filter((i) => r.tested.includes(itemId(i)));
    const at = this.now();
    const measured = tested.map((item): Measured => ({
      route: item.route,
      before: item.before,
      after: { ...item.before, ...Object.fromEntries(r.differs.filter((p) => p !== 'build' && p in item.before).map((p) => [p, `not ${item.before[p]}`])), build: r.build },
      intermittent: item.intermittent,
      confirmed: r.buildSeen === true,
      ...(r.problem && { problem: r.problem }),
      passes: r.passes,
      failures: r.failures,
      unproven: 0,
      evidence: [],
    }));
    const entry: HistoryEntry = {
      id: `owner-${requestId}`,
      projectKey,
      fingerprint,
      title: finding.title,
      source: 'owner',
      runId,
      ...judgeFinding(measured, items.length - tested.length, await this.d.store.history(projectKey, fingerprint), at),
      testedAt: at,
      at,
    };
    await this.add([entry]);
    return entry;
  }

  async compare(before: string, after: string): Promise<Comparison> {
    const [a, b] = [await this.load(before), await this.load(after)];
    return compareRuns(a, b, await this.d.store.history(a.projectKey));
  }
  /** Adds the comparison to the history. Says how many results were new. */
  async saveComparison(before: string, after: string): Promise<number> {
    const c = await this.compare(before, after);
    const at = this.now();
    const entries = await Promise.all(
      c.rows.map(async (r): Promise<HistoryEntry> => ({
        id: `compared-${await sha256Hex(JSON.stringify([before, after, r.fingerprint, r.conditions]))}`,
        projectKey: c.projectKey,
        fingerprint: r.fingerprint,
        title: r.title,
        source: 'comparison',
        runId: before,
        afterRunId: after,
        outcome: r.outcome,
        reason: r.reason,
        conditions: r.conditions,
        testedAt: Math.min(r.testedAt, at),
        at,
      })),
    );
    return this.add(entries);
  }

  private async runDigests(): Promise<(RunDigest & { conditions?: RunConditions })[]> {
    await this.d.loadPrivateAddresses();
    const out: (RunDigest & { conditions?: RunConditions })[] = [];
    for (const { id, savedAt } of await this.d.runs.listRuns()) {
      const key = `${id}/${savedAt}`;
      let digest = this.digests.get(key);
      if (!digest) this.digests.set(key, (digest = digestRun((await this.d.runs.getRun(id)).run)));
      const conditions = await this.d.store.conditions(id);
      out.push({ ...digest, ...(conditions && { conditions }) });
    }
    return out;
  }

  async portfolio(): Promise<PortfolioRow[]> {
    const runs = await this.runDigests();
    const names = new Map((await this.d.store.projects()).map((p) => [p.projectKey, p.name]));
    const keys = [...new Set(runs.flatMap((r) => r.projectKey ?? []))];
    return portfolio(runs, names, new Map(await Promise.all(keys.map(async (k) => [k, await this.d.store.history(k)] as const))));
  }

  /** The last result of a finding, for a comment. None when something newer is known. */
  async latest(projectKey: string, fingerprint: string): Promise<HistoryEntry | undefined> {
    const [last] = (await this.d.store.history(projectKey, fingerprint)).sort(newestFirst);
    return last && !(await this.superseded(last)) ? last : undefined;
  }
}

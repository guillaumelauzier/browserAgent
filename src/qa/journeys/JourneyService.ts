/**
 * The owner's journeys (#349) as a feature: saved per project, reviewed, run
 * inside an approved project run (#344), and kept as a QA report (#355) whose
 * findings name the journey, its version and the step (#357).
 *
 * One at a time, in a tab of its own. A worker that is stopped in the middle
 * never repeats a step: the run is closed as it was, and the owner is told.
 */
import type { PreviewInput, ProjectService } from '../../projects/ProjectService';
import type { ProjectRunRef, RunPreview, ScopeAction } from '../../projects/types';
import { sha256Hex } from '../../research/orchestration/promptLibrary';
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError, toActionError, type ActionResult, type TabInfo } from '../../shared/types/results';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { renderText } from '../../workflows/inputs';
import { canonicalJson } from '../../workflows/schema';
import { buildSnapshot, type FindingSnapshot } from '../findings/group';
import { LOCALE_RE, redactObservation, type RedactedObservation } from '../findings/redact';
import type { RawRunFacts } from '../report/contract';
import { isKnownBuild, sameBuild } from '../retest/pins';
import type { QaOutcome, QaScope } from '../types';
import { checkBaseUrl, JourneyRunner, type ExecuteExtras, type JourneyPorts } from './JourneyRunner';
import { journeyCoverage, journeyObservations } from './observations';
import { mutates, scopeActions, validateJourney, type JourneyProblem } from './schema';
import type { JourneyLibrary, JourneyStore, StoredJourney } from './store';
import type { JourneyDefinition, JourneyReport } from './types';

const KEY = 'qaJourneys';
const BUILD_NOT_STATED = 'not stated';
/** Run records with their test data. The reports are kept elsewhere. */
const KEEP_RUNS = 20;
const MAX_JOURNEYS = 200;
const MAX_JSON = 200_000;

export interface PageReading {
  build?: string;
  locale?: string;
  viewport: { width: number; height: number };
}

export interface JourneyServiceDeps {
  projects: Pick<ProjectService, 'list' | 'preview' | 'approve' | 'start' | 'end' | 'authorize'>;
  /** The random name of a project in findings. */
  projectKey(projectId: string): Promise<string>;
  library: JourneyLibrary;
  store: JourneyStore;
  /** What was reviewed, what is running and how the last run ended. */
  area: KeyValueArea;
  /** The browser controller with initiator `workflow`: policy, approvals and audit apply. */
  execute(action: BrowserAction, options?: ExecuteExtras): Promise<ActionResult>;
  getTab(tabId: number): Promise<TabInfo | undefined>;
  readCanvases?: JourneyPorts['readCanvases'];
  probe?: JourneyPorts['probe'];
  /** An empty tab in front. No site is contacted. */
  openTab(): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  /** Window size, language and the build, if the owner said where the site shows it. */
  readPage(page: { projectKey: string; tabId: number; url: string }): Promise<PageReading | undefined>;
  saveReport(facts: RawRunFacts, snapshot: FindingSnapshot, leftOut: number): Promise<void>;
  otherWork(): string | undefined;
  cancelApprovals(): void;
  /** Keeps the worker running. Returns how to let go. */
  keepAlive?: () => () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface JourneySummary {
  key: string;
  projectId: string;
  id: string;
  version: number;
  name: string;
  goal: string;
  role?: string;
  steps: string[];
  /** Runs may change data on the site. */
  changesData: boolean;
  teardown: boolean;
  savedAt: number;
}
export type JourneySaved = { ok: true; key: string; added: boolean } | { ok: false; problems: JourneyProblem[] };

export interface JourneyReviewInput {
  key: string;
  environmentId: string;
  /** The site under test, `{{baseUrl}}` in the definition. */
  baseUrl: string;
}
export interface JourneyReview {
  preview: RunPreview;
  journey: JourneySummary;
  notes: string[];
}
export interface JourneyEnd {
  key: string;
  name: string;
  version: number;
  outcome: QaOutcome;
  summary: string;
  /** What became of the test data, when that needs attention. */
  teardown?: string;
  report: { saved: true; runId: string } | { saved: false; reason: string };
  endedAt: number;
}
export interface JourneyState {
  journeys: JourneySummary[];
  running?: { key: string; name: string; version: number; startedAt: number };
  last?: JourneyEnd;
}

/** One run of a saved journey for a retest. The caller judges the page; nothing is saved here. */
export interface JourneyReplayInput {
  key: string;
  digest: string;
  environmentId: string;
  baseUrl: string;
  /** The owner confirmed that the retest may change data. */
  mayChange: boolean;
  signal: AbortSignal;
  /** Looks at the start page as soon as it opened. False ends the journey before its first step. */
  started(tabId: number): Promise<boolean>;
  /** Looks at the start page again, after the journey and its teardown. */
  ended(tabId: number): Promise<void>;
}

interface Run {
  name: string;
  ref?: ProjectRunRef;
  tabId?: number;
  stop: AbortController;
  done: Promise<void>;
  free: () => void;
  /** Called once, when the start page opened. */
  opened?: () => Promise<void>;
}

interface Reviewed extends ProjectRunRef {
  key: string;
  journeyDigest: string;
  baseUrl: string;
}
interface Stored {
  reviewed?: Reviewed;
  active?: { key: string; name: string; version: number; planId: string; startedAt: number };
  last?: JourneyEnd;
}

const refuse = (code: 'INVALID_ACTION' | 'INVALID_STATE' | 'NOT_FOUND' | 'APPROVAL_STALE', message: string): never => {
  throw new AgentError(code, message, false);
};

/** Content address of a definition. The order of its keys does not matter. */
export const journeyDigest = async (def: JourneyDefinition): Promise<string> => (await sha256Hex(canonicalJson(def))).slice(0, 32);
const keyOf = (projectId: string, def: Pick<JourneyDefinition, 'id' | 'version'>) => `${projectId}:${def.id}:${def.version}`;
const allSteps = (def: JourneyDefinition) => [...def.steps, ...(def.teardown ?? [])];
export const changesData = (def: JourneyDefinition): boolean => allSteps(def).some(mutates);

export const summaryOf = ({ key, projectId, savedAt, definition: d }: StoredJourney): JourneySummary => ({
  key, projectId, id: d.id, version: d.version, name: d.name, goal: d.goal.description, ...(d.role && { role: d.role }),
  steps: d.steps.map((s) => s.title ?? s.id), changesData: changesData(d), teardown: d.teardown !== undefined, savedAt,
});

/** The first address, with the names filled in as far as they are known before a run. */
export const startOf = (def: JourneyDefinition, baseUrl: string): string => renderText(def.start, { ...def.data, baseUrl, runId: 'run' });

/** What the project run has to allow, and the least it takes when nothing is tried twice. */
export function journeyNeeds(def: JourneyDefinition, extraPages = 0): { actions: ScopeAction[]; pages: number; actionCount: number } {
  const asked = new Set<ScopeAction>(['observe', 'navigate', ...allSteps(def).flatMap(scopeActions)]);
  const loads = allSteps(def).filter((s) => ['navigate', 'reload', 'back', 'forward'].includes(s.action.type)).length;
  const pages = 1 + extraPages + loads + (def.goal.readBack ? 1 : 0);
  return { actions: [...asked], pages, actionCount: pages + allSteps(def).length - loads - allSteps(def).filter((s) => s.action.type === 'scroll').length + allSteps(def).reduce((n, s) => n + (s.quickAfter?.length ?? 0), 0) };
}

export class JourneyService {
  private readonly now: () => number;
  private readonly runner: JourneyRunner;
  /** Set from the start until the report is saved. */
  private current: Run | undefined;

  constructor(private readonly d: JourneyServiceDeps) {
    this.now = d.now ?? Date.now;
    this.runner = new JourneyRunner({
      scope: this.scope,
      executeAction: async (action, options) => {
        const r = await d.execute(action, options);
        const run = this.current;
        if (r.success && action.type === 'navigate' && run?.opened) {
          const { opened } = run;
          delete run.opened;
          await opened();
        }
        return r;
      },
      getTab: d.getTab,
      ...(d.readCanvases && { readCanvases: d.readCanvases }),
      ...(d.probe && { probe: d.probe }),
      store: d.store,
      cancelApprovals: d.cancelApprovals,
      ...(d.now && { now: d.now }),
      ...(d.sleep && { sleep: d.sleep }),
    });
  }

  /** What other work on the browser is told. */
  activeLabel(): string | undefined {
    return this.current && `A QA journey is running (${this.current.name}). Wait for it or cancel it first.`;
  }

  /* ---------------- The library ---------------- */

  async state(): Promise<JourneyState> {
    const { active, last } = await this.read();
    const journeys = await this.saved();
    return { journeys: journeys.map(summaryOf), ...(this.current && active && { running: { key: active.key, name: active.name, version: active.version, startedAt: active.startedAt } }), ...(last && { last }) };
  }

  async save(projectId: string, json: string): Promise<JourneySaved> {
    if (json.length > MAX_JSON) refuse('INVALID_ACTION', 'The journey is too large.');
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      return { ok: false, problems: [{ path: '', message: 'This is not JSON.' }] };
    }
    const v = validateJourney(raw);
    if (!v.ok) return v;
    if (!(await this.d.projects.list()).projects.some((p) => p.id === projectId)) refuse('NOT_FOUND', 'Project not found.');
    const { definition } = v;
    const key = keyOf(projectId, definition);
    const digest = await journeyDigest(definition);
    const known = await this.d.library.get(key);
    if (known && known.digest !== digest) return { ok: false, problems: [{ path: 'version', message: `Version ${definition.version} is saved with other content. Findings refer to it, so give this one a higher version.` }] };
    if (!known) {
      if ((await this.d.library.list()).length >= MAX_JOURNEYS) refuse('INVALID_STATE', `At most ${MAX_JOURNEYS} journeys are kept. Delete some first.`);
      await this.d.library.put({ key, projectId, digest, savedAt: this.now(), definition });
    }
    return { ok: true, key, added: !known };
  }

  async remove(key: string): Promise<void> {
    if ((await this.read()).active?.key === key && this.current) refuse('INVALID_STATE', 'This journey is running.');
    await this.d.library.delete(key);
  }

  /** Without those of deleted projects, which are removed. */
  private async saved(): Promise<StoredJourney[]> {
    const [all, { projects }] = await Promise.all([this.d.library.list(), this.d.projects.list()]);
    const ids = new Set(projects.map((p) => p.id));
    for (const j of all) if (!ids.has(j.projectId)) await this.d.library.delete(j.key);
    return all.filter((j) => ids.has(j.projectId));
  }

  /* ---------------- Running ---------------- */

  /** The project run a journey needs. `extraPages`: opened around it. */
  private async prepare(input: JourneyReviewInput, extraPages = 0) {
    const stored = (await this.saved()).find((j) => j.key === input.key) ?? refuse('NOT_FOUND', 'This journey is not saved here.');
    const { definition: def } = stored;
    const baseUrl = checkBaseUrl(input.baseUrl);
    const project = (await this.d.projects.list()).projects.find((p) => p.id === stored.projectId)!;
    const role = def.role && project.config.roles.find((r) => [r.id, r.label].some((n) => n.toLowerCase() === def.role!.toLowerCase()));
    const needs = journeyNeeds(def, extraPages);
    const start = startOf(def, baseUrl);
    const request: PreviewInput = { projectId: stored.projectId, environmentId: input.environmentId, startUrls: [start], actions: needs.actions, useModel: false, ...(role && { roleId: role.id }) };
    const preview = await this.d.projects.preview(request);
    const { limits } = preview.plan;
    if (needs.pages > limits.maxPages || needs.actionCount > limits.maxActions) refuse('INVALID_STATE', `This journey needs at least ${needs.pages} pages and ${needs.actionCount} actions. The project allows ${limits.maxPages} and ${limits.maxActions}. Raise the limits in Settings.`);
    return { stored, def, baseUrl, start, role, preview };
  }

  /** What one run will do. Nothing is opened. */
  async review(input: JourneyReviewInput): Promise<JourneyReview> {
    const { stored, def, baseUrl, role, preview } = await this.prepare(input);
    await this.update((s) => (s.reviewed = { planId: preview.plan.id, digest: preview.plan.digest, key: stored.key, journeyDigest: stored.digest, baseUrl }));
    return {
      preview,
      journey: summaryOf(stored),
      notes: [
        ...(def.role && !role ? [`The project has no test role "${def.role}". Only the page itself shows whether you are signed in with it.`] : []),
        ...(changesData(def) && !def.teardown ? ['This journey clears nothing up: its test data stays on the site.'] : []),
        ...(!def.goal.checks ? ['The goal has no check, so the best result is "to judge".'] : []),
      ],
    };
  }

  /** Runs exactly what was reviewed. Returns once it is on its way. */
  async start(ref: ProjectRunRef, confirmChanges: boolean): Promise<JourneyState> {
    const run = this.take(this.d.otherWork());
    let begun = false;
    try {
      await this.recovered.catch(() => undefined);
      const { reviewed } = await this.read();
      if (!reviewed || reviewed.planId !== ref.planId || reviewed.digest !== ref.digest) return refuse('APPROVAL_STALE', 'This is not the run that was reviewed last. Review it again.');
      const stored = await this.d.library.get(reviewed.key);
      if (!stored || stored.digest !== reviewed.journeyDigest) return refuse('APPROVAL_STALE', 'The journey is no longer saved as it was reviewed.');
      await this.d.projects.approve(ref, confirmChanges);
      await this.update((s) => {
        delete s.reviewed;
        delete s.last;
      });
      await this.begin(run, ref, stored);
      begun = true;
      void this.drive(run, ref, stored, reviewed.baseUrl).finally(() => this.release(run));
      return await this.state();
    } finally {
      if (!begun) this.release(run);
    }
  }

  /**
   * Runs a saved journey once for a retest (#357), in a project run of its own
   * with the same limits, scope and guard. The retest holds the browser, so
   * the caller has asked about other work.
   */
  async replay(input: JourneyReplayInput): Promise<JourneyReport> {
    const run = this.take();
    let begun = false;
    try {
      await this.recovered.catch(() => undefined);
      const { stored, def, baseUrl, start, preview } = await this.prepare(input, 1);
      if (stored.digest !== input.digest) return refuse('APPROVAL_STALE', 'The journey is no longer saved as the finding names it.');
      const ref = { planId: preview.plan.id, digest: preview.plan.digest };
      // Refuses a run that may change data without the owner's word.
      await this.d.projects.approve(ref, input.mayChange);
      await this.begin(run, ref, stored);
      begun = true;
      const stop = () => run.stop.abort();
      input.signal.addEventListener('abort', stop, { once: true });
      if (input.signal.aborted) stop();
      const letGo = this.d.keepAlive?.();
      try {
        const tabId = await this.open(run, ref);
        run.opened = async () => {
          if (!(await input.started(tabId))) stop();
        };
        const r = await this.runner.run({ definition: def, baseUrl, tabId, signal: run.stop.signal, executeOptions: { projectRun: ref } });
        if (!run.stop.signal.aborted && (await this.d.execute({ type: 'navigate', url: start, tabId }, { projectRun: ref })).success) await input.ended(tabId);
        return r;
      } finally {
        input.signal.removeEventListener('abort', stop);
        letGo?.();
      }
    } finally {
      if (begun) await this.close(run).catch(() => undefined);
      this.release(run);
    }
  }

  /** The saved journey a finding names, whatever its content is now. */
  find(projectId: string, journey: Pick<JourneyDefinition, 'id' | 'version'>): Promise<StoredJourney | undefined> {
    return this.d.library.get(keyOf(projectId, journey));
  }

  /** Ends the run after the step in progress. The teardown still runs. */
  async cancel(): Promise<JourneyState> {
    const run = this.current;
    run?.stop.abort();
    await run?.done;
    return this.state();
  }

  /** Resolves when nothing is running. */
  async idle(): Promise<void> {
    await this.current?.done;
  }

  /** After a worker start: a run that was cut off is closed, never continued. */
  recover(): Promise<void> {
    return (this.recovered = this.closeInterrupted());
  }
  /** A start waits for this, so that the two never touch the same record. */
  private recovered: Promise<void> = Promise.resolve();

  private async closeInterrupted(): Promise<void> {
    const reports = await this.runner.recover();
    const { active } = await this.read();
    if (!active) return;
    await this.d.projects.end(active.planId, 'cancelled').catch(() => undefined);
    const r = reports.find((x) => x.startedAt >= active.startedAt);
    await this.update((s) => {
      delete s.active;
      s.last = {
        key: active.key, name: active.name, version: active.version, outcome: r?.outcome ?? 'untested', summary: `The run was cut off when Chrome stopped the extension. ${r?.summary ?? 'Nothing was done on the page.'}`,
        ...(r?.teardown.state === 'pending' && { teardown: 'The test data was not cleared. Clear it on the site, or run the journey again.' }),
        report: { saved: false, reason: 'A run that was cut off gets no report.' }, endedAt: this.now(),
      };
    });
  }

  /** Holds the browser before the first wait, so that a double click finds it busy. */
  private take(other?: string): Run {
    const busy = this.activeLabel() ?? other;
    if (busy) refuse('INVALID_STATE', busy);
    let free!: () => void;
    const done = new Promise<void>((r) => (free = r));
    return (this.current = { name: 'starting', stop: new AbortController(), done, free });
  }
  private release(run: Run): void {
    this.current = undefined;
    run.free();
  }
  /** Noted before anything opens, so that a stopped worker leaves its trace. */
  private async begin(run: Run, ref: ProjectRunRef, { key, definition: { name, version } }: StoredJourney): Promise<void> {
    run.name = name;
    run.ref = ref;
    await this.update((s) => {
      s.active = { key, name, version, planId: ref.planId, startedAt: this.now() };
    });
  }
  private async open(run: Run, ref: ProjectRunRef): Promise<number> {
    run.tabId = await this.d.openTab();
    await this.d.projects.start(ref, run.tabId);
    return run.tabId;
  }
  /** Ends the project run, closes the tab and drops old run records. */
  private async close(run: Run, last?: JourneyEnd): Promise<void> {
    if (run.ref) await this.d.projects.end(run.ref.planId, run.stop.signal.aborted ? 'cancelled' : 'finished').catch(() => undefined);
    if (run.tabId !== undefined) await this.d.closeTab(run.tabId).catch(() => undefined);
    await this.update((s) => {
      delete s.active;
      if (last) s.last = last;
    });
    for (const old of (await this.d.store.list()).slice(KEEP_RUNS)) await this.d.store.delete(old.id);
  }

  /** Never rejects. */
  private async drive(run: Run, ref: ProjectRunRef, stored: StoredJourney, baseUrl: string): Promise<void> {
    const letGo = this.d.keepAlive?.();
    const { definition: def, key } = stored;
    const end: Pick<JourneyEnd, 'key' | 'name' | 'version'> = { key, name: def.name, version: def.version };
    let last: Omit<JourneyEnd, 'endedAt'>;
    try {
      const projectKey = await this.d.projectKey(stored.projectId);
      const tabId = await this.open(run, ref);
      let first: PageReading | undefined;
      run.opened = async () => void (first = await this.look(projectKey));
      const r = await this.runner.run({ definition: def, baseUrl, tabId, signal: run.stop.signal, executeOptions: { projectRun: ref } });
      // The page must show the same build at the end; otherwise it changed in the middle.
      const after = first && (await this.look(projectKey));
      const steady = isKnownBuild(first?.build ?? '') && (!after?.build || sameBuild(after.build, first!.build!));
      last = {
        ...end, outcome: r.outcome, summary: r.summary,
        ...((r.teardown.state === 'failed' || r.teardown.state === 'refused') && { teardown: r.teardown.message }),
        report: await this.report(stored, r, projectKey, first ?? after, steady ? first!.build! : BUILD_NOT_STATED, run.stop.signal.aborted),
      };
    } catch (e) {
      last = { ...end, outcome: 'untested', summary: toActionError(e).message, report: { saved: false, reason: 'The journey did not start.' } };
    }
    try {
      await this.close(run, { ...last, endedAt: this.now() });
    } catch {
      // The browser is free again; what could not be noted is closed at the next start of the worker.
    } finally {
      letGo?.();
    }
  }

  private async report(stored: StoredJourney, r: JourneyReport, projectKey: string, page: PageReading | undefined, build: string, stopped: boolean): Promise<JourneyEnd['report']> {
    if (!r.steps.some((s) => s.outcome !== 'untested')) return { saved: false, reason: 'No step could be tested.' };
    if (!page) return { saved: false, reason: 'The size of the window could not be read.' };
    try {
      const runId = crypto.randomUUID();
      const { definition: def, digest } = stored;
      const kept: RedactedObservation[] = [];
      let leftOut = 0;
      for (const o of journeyObservations(def, r, { projectKey, runId, digest, build, viewport: page.viewport, ...(page.locale && LOCALE_RE.test(page.locale) && { locale: page.locale }) })) {
        const x = redactObservation(o);
        if (x.ok) kept.push(x.value);
        else leftOut++;
      }
      await this.d.saveReport({ id: runId, startedAt: r.startedAt, endedAt: r.endedAt, status: stopped ? 'partial' : 'completed', coverage: journeyCoverage(def, r, page.viewport) }, await buildSnapshot(kept), leftOut);
      return { saved: true, runId };
    } catch (e) {
      return { saved: false, reason: toActionError(e).message };
    }
  }

  /** The page in the tab of the run, if the project lets the run read it. */
  private async look(projectKey: string): Promise<PageReading | undefined> {
    const tabId = this.current?.tabId;
    const url = tabId === undefined ? undefined : (await this.d.getTab(tabId).catch(() => undefined))?.url;
    if (tabId === undefined || !url || !(await this.scope.check({ url, action: 'observe' })).ok) return undefined;
    return this.d.readPage({ projectKey, tabId, url }).catch(() => undefined);
  }

  /** The project run as the scope of a journey. The controller asks and counts again when the action is sent. */
  private readonly scope: QaScope = {
    check: async ({ url, action }) => {
      const run = this.current;
      if (!run?.ref || run.tabId === undefined) return { ok: false, code: 'NO_SCOPE', reason: 'no project run is active' };
      const r = await this.d.projects.authorize({ run: run.ref, tabId: run.tabId, action, ...(action === 'navigate' && { url }), dryRun: true });
      return r.ok ? { ok: true } : r;
    },
  };

  /* ---------------- Stored state ---------------- */

  private queue: Promise<unknown> = Promise.resolve();
  private async read(): Promise<Stored> {
    const v = (await this.d.area.get(KEY))[KEY];
    return typeof v === 'object' && v !== null ? structuredClone(v as Stored) : {};
  }
  private update(change: (s: Stored) => void): Promise<void> {
    const work = this.queue.then(async () => {
      const s = await this.read();
      change(s);
      await this.d.area.set({ [KEY]: s });
    });
    this.queue = work.catch(() => undefined);
    return work;
  }
}

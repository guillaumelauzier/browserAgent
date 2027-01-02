/**
 * Runs a registered feature over the pages of an approved project run (#370).
 *
 * The background decides everything again: the panel names a plan and the
 * digest it was shown, and the feature, the settings and the pages come from
 * what was stored at the review. A plan is started at most once, so a second
 * click, a second panel or a repeated message gets the run that exists.
 */
import { scopeError, type ActiveProject, type ProjectService } from '../projects/ProjectService';
import type { ProjectRunRef, RunPlan } from '../projects/types';
import { ItemRun, type ItemContext as RecoveryContext, type ItemRecord, type RecoveryItem, type RecoveryPlan, type RecoveryRepository } from '../recovery';
import { buildSnapshot, type FindingSnapshot } from '../qa/findings/group';
import type { RawRunFacts } from '../qa/report/contract';
import type { MapOwner } from '../qa/discovery/MapStore';
import { driveRun, ReadScheduler, scheduledPorts, type Pressure, type RunAccess, type ScheduledPorts } from '../scheduling';
import type { SessionArea } from '../browser/tabs/TabManager';
import { promptFingerprint } from '../research/loop/dispatch';
import { AgentError } from '../shared/types/results';
import { MAX_GOAL, parseGoal } from './goal';
import type { CapabilityStore, RunMeta } from './store';
import { CAPABILITY_IDS, CAPABILITY_LABELS, isCapabilityId, type AnyCapability, type Availability, type Capability, type CapabilityId, type CapabilityItem, type CapabilityOverview, type CapabilityReview, type CapabilityRunView, type GoalReading, type RecordCapability } from './types';
import { reportFacts } from './report';
import { observationsOf, preparedView, runView, type ItemResult } from './view';

export interface CapabilityRunsDeps {
  projects: Pick<ProjectService, 'list' | 'resolveActive' | 'preview' | 'approve' | 'start' | 'end' | 'plans' | 'covers'>;
  /** Features with a working adapter. Any other id is shown as unavailable. */
  capabilities: readonly AnyCapability[];
  store: CapabilityStore;
  repo: RecoveryRepository;
  /** Unique per worker instance. */
  holder: string;
  browserSession: () => Promise<string>;
  emit: (run: CapabilityRunView) => void;
  /** Saves a finished run for the QA page. Saving the same run twice does nothing. */
  saveReport?: (facts: RawRunFacts, snapshot: FindingSnapshot, leftOut: number) => Promise<void>;
  /** Other work that holds the browser, as a sentence; undefined when free. */
  otherWork?: () => string | undefined;
  /** Opens and closes the background tabs of runs that check several pages at once (#347). Without it such a run is refused. */
  background?: BackgroundTabs;
  /** Deletes what a feature keeps elsewhere for deleted projects, by their random names. */
  forgetProjects?(projectKeys: readonly string[]): Promise<void>;
  /** Wakes the worker at this time, or never. Then call `wake`. */
  wakeAt?: (at: number | undefined) => void;
  now?: () => number;
  /** Tests only. */
  runOptions?: { sleep?: (ms: number, signal: AbortSignal) => Promise<void>; random?: () => number; maxInlineWaitMs?: number };
}

export interface BackgroundTabs {
  /** An empty tab in the background. */
  open(): Promise<number>;
  close(tabId: number): Promise<void>;
  /** Survives a restarted worker, not a restarted browser. */
  ledger?: SessionArea;
  pressure?: () => Pressure;
}

export interface ReviewInput {
  capability: unknown;
  projectId: string;
  environmentId: string;
  roleId?: string;
  startUrls: unknown;
  settings: unknown;
}

const NOT_INSTALLED: Availability = { ok: false, reason: 'not_installed', message: 'Not available in this version.' };
/** These runs only read. The project guard checks the signed-in account where the chosen role has one to compare (#344). */
const ACCOUNT = 'not-checked';
/** While a run works: brings the worker back if Chrome stopped it. */
const WATCHDOG_MS = 60_000;
/** Longer than a page load and the longest watch time together. */
const READ_MS = 90_000;
/** Refusals that hold for every page of the run, so trying the next one is pointless. */
const RUN_IS_OVER = new Set(['PLAN_NOT_FOUND', 'PLAN_NOT_APPROVED', 'PLAN_STALE', 'PLAN_ENDED', 'PLAN_EXPIRED', 'LIMIT_REACHED', 'ACCOUNT_CHANGED', 'TAB_NOT_IN_RUN']);

const invalid = (message: string) => new AgentError('INVALID_ACTION', message, false);
const state = (message: string) => new AgentError('INVALID_STATE', message, false);

const ownerOf = (m: RunMeta): MapOwner => ({ projectId: m.projectId, environmentId: m.environmentId, ...(m.roleId !== undefined && { roleId: m.roleId }) });
/** Tabs and results stay inside one run: the project guard ties a tab to it. */
const accessOf = (m: RunMeta): RunAccess<CapabilityItem> => ({ scope: { projectId: m.projectId, environmentId: m.environmentId, account: m.roleId ?? '', run: m.planId }, grant: m.planId });

const SOURCE_CHANGED = 'The records this run works on were changed after the review. Review the run again.';
/** The parts that only features for pages have. */
const pages = (c: AnyCapability | undefined): Capability | undefined => (c && !c.records ? c : undefined);
/** The run needs the tab the owner chose. */
const ownersTab = (m: RunMeta): boolean => !m.background && !m.source;

const seriesOf = (m: RunMeta): string | undefined => m.source?.series ?? m.source?.key;

interface Live {
  run: ItemRun<CapabilityItem>;
  /** Settles when the run is finished, waits or was stopped, and is no longer held. */
  driving: Promise<void>;
}

export class CapabilityRuns {
  private readonly now: () => number;
  private readonly live = new Map<string, Live>();
  private queue: Promise<unknown> = Promise.resolve();
  private restored: Promise<void> | undefined;
  private readonly pendingViews = new Set<string>();
  /** When each run needs the worker again. */
  private readonly wakes = new Map<string, number>();
  /** Runs that would go on by themselves, and the other work they wait for. */
  private readonly yielding = new Map<string, string>();
  /** A run is being started or resumed. */
  private taking = false;
  /** Shared by all background runs, so their limits hold together. */
  private readonly scheduler: ReadScheduler | undefined;
  private readonly refs = new Map<string, ProjectRunRef>();

  constructor(private readonly d: CapabilityRunsDeps) {
    this.now = d.now ?? Date.now;
    const { background } = d;
    this.scheduler = background && new ReadScheduler({
      now: this.now, timeoutMs: READ_MS, ...(background.ledger && { tabLedger: background.ledger }), ...(background.pressure && { pressure: background.pressure }), ...(d.runOptions?.random && { random: d.runOptions.random }),
      authorize: ({ grant, url }) => this.covered(grant, url),
      tabs: {
        open: async ({ run }) => {
          const ref = this.refs.get(run ?? '');
          if (!ref) throw state('This run has ended.');
          const tabId = await background.open();
          try {
            // The project guard holds the tab to this run before it shows anything.
            await d.projects.start(ref, tabId);
          } catch (e) {
            await background.close(tabId).catch(() => undefined);
            throw e;
          }
          return tabId;
        },
        close: (tabId) => background.close(tabId),
      },
    });
  }

  /** The answer for the scheduler, from the stored plan. A run that is over is stopped, whichever page noticed it. */
  private async covered(planId: string, url: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const ref = this.refs.get(planId);
    const a = ref ? await this.d.projects.covers(ref, url) : undefined;
    if (a?.ok) return a;
    if (a && RUN_IS_OVER.has(a.code)) void this.stop(planId, a.reason).catch(() => undefined);
    return { ok: false, reason: a?.reason ?? 'This run has ended.' };
  }

  /** What other work in the browser is told while a run works. A paused or waiting run holds nothing. */
  activeLabel = (): string | undefined => (this.taking || this.live.size ? 'A check in the run panel is working. Wait for it, or pause or stop it first.' : undefined);

  /* ---------------- For the panel ---------------- */

  async overview(): Promise<CapabilityOverview> {
    await this.ready();
    const { projects } = await this.d.projects.list();
    const gone = await this.d.store.prune(new Set(projects.map((p) => p.id)), this.now());
    if (gone.projectKeys.length) await this.d.forgetProjects?.(gone.projectKeys).catch(() => undefined);
    for (const id of gone.runs) {
      await this.d.repo.delete(id, this.now()).catch(() => false);
      for (const c of this.d.capabilities) await c.forget?.(id).catch(() => undefined);
    }
    const [s, capabilities] = await Promise.all([this.d.store.read(), Promise.all(CAPABILITY_IDS.map(async (id) => ({ id, label: CAPABILITY_LABELS[id], description: this.find(id)?.description ?? '', availability: await this.availability(id), ...(this.find(id)?.records && { records: true as const }) })))]);
    return {
      capabilities,
      saved: projects.flatMap((p) => s.saved[p.id] ?? []),
      runs: await Promise.all(s.runs.filter((r) => r.startedAt !== undefined).sort((a, b) => b.startedAt! - a.startedAt!).map((r) => this.view(r, s.runs))),
    };
  }

  /** Reads a goal and finds the project it is about. Starts nothing. */
  async goal(text: unknown, projectId?: string): Promise<GoalReading> {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_GOAL) throw invalid(`Describe the goal in 1–${MAX_GOAL} characters.`);
    const g = parseGoal(text);
    const notes = [...g.notes];
    if (g.capability) {
      const a = await this.availability(g.capability);
      if (!a.ok) notes.unshift(`${CAPABILITY_LABELS[g.capability]}: ${a.message}`);
    }
    // Pages named in the goal are resolved by the review; otherwise "this site" is the active tab.
    const active: ActiveProject | undefined = g.urls.length ? undefined : await this.d.projects.resolveActive(projectId);
    if (active && !active.ok) notes.unshift(`The active page was not used. ${active.reason}`);
    return {
      ...(g.capability && { capability: g.capability }), startUrls: g.urls, ...(g.audience && { audience: g.audience }), notes,
      ...(active?.ok && { projectId: active.projectId, environmentId: active.environmentId }),
    };
  }

  /** The exact plan to approve. Nothing runs, and the settings are kept for next time. */
  async review(input: ReviewInput): Promise<CapabilityReview> {
    const c = await this.usable(input.capability);
    const settings = this.settings(c, input.settings);
    const background = pages(c)?.background?.(settings) === true;
    if (background && !this.scheduler) throw state('Background tabs are not available.');
    const preview = await this.d.projects.preview({ projectId: input.projectId, environmentId: input.environmentId, ...(input.roleId !== undefined && { roleId: input.roleId }), startUrls: input.startUrls, actions: [...c.actions, ...(pages(c)?.moreActions?.(settings) ?? [])], useModel: false });
    const source = await c.records?.source(settings);
    const { plan } = preview;
    const projectKey = await this.d.store.projectKey(plan.projectId);
    await this.d.store.update((s) => {
      s.runs.push({
        planId: plan.id, digest: plan.digest, projectId: plan.projectId, projectName: preview.projectName, environmentId: plan.environmentId, environmentLabel: preview.environment.label, ...(plan.roleId !== undefined && { roleId: plan.roleId }),
        capability: c.id, settings, startUrls: plan.startUrls, evidenceRunId: crypto.randomUUID(), projectKey, createdAt: this.now(), activeMs: 0, ...(background && { background }), ...(source && { source: { key: source.key, label: source.label, ...(source.series !== undefined && { series: source.series }) } }),
      });
      s.saved[plan.projectId] = [...(s.saved[plan.projectId] ?? []).filter((x) => x.capability !== c.id), { projectId: plan.projectId, capability: c.id, environmentId: plan.environmentId, ...(plan.roleId !== undefined && { roleId: plan.roleId }), startUrls: input.startUrls as string[], settings }];
    });
    return { preview, capability: c.id, plan: c.plan(settings), ...(source && { source: source.detail ? `${source.label}. ${source.detail}` : source.label }) };
  }

  /** Approves and starts what was reviewed, on this tab; a background run and work on records take no tab. Returns as soon as the run is recorded. */
  start(ref: ProjectRunRef, tabId?: number): Promise<CapabilityRunView> {
    return this.exclusive(async () => {
      const meta = (await this.d.store.read()).runs.find((r) => r.planId === ref.planId);
      if (!meta) throw new AgentError('NOT_FOUND', 'This run was not reviewed here. Review it again.', false);
      if (meta.digest !== ref.digest) throw new AgentError('APPROVAL_STALE', 'This is not the plan that was reviewed. Review it again.', false);
      if (meta.startedAt !== undefined) return this.view(meta);
      const c = await this.usable(meta.capability);
      const settings = this.settings(c, meta.settings);
      if (meta.source && (await c.records?.source(settings))?.key !== meta.source.key) throw new AgentError('APPROVAL_STALE', SOURCE_CHANGED, false);
      if (ownersTab(meta) && tabId === undefined) throw invalid('Choose the tab to run in.');
      return this.take(async () => {
        const plan = (await this.d.projects.plans(meta.projectId)).find((p) => p.id === ref.planId);
        let running = plan;
        if (running?.status !== 'running') {
          // Approved but not started: an earlier try on a wrong tab.
          if (plan?.status !== 'approved') await this.d.projects.approve(ref, false);
          running = await this.d.projects.start(ref, ownersTab(meta) ? tabId : undefined);
        }
        const started = await this.recordStarted(meta, running);
        if (!started) throw state('The starting tab or browser session is gone. Review the run again.');
        try {
          await this.proceed(started);
        } catch (e) {
          await this.stop(ref.planId, 'The run could not be started.');
          throw e;
        }
        return this.view(started);
      });
    });
  }

  pause(planId: string): Promise<CapabilityRunView> {
    return this.exclusive(async () => {
      await this.openMeta(planId);
      const live = this.live.get(planId);
      if (live) {
        await live.run.pause();
        await live.driving;
      } else {
        // Waiting for a retry: nobody holds the run now.
        const run = await this.open(await this.meta(planId));
        if (run.status === 'paused') await run.resume();
        await run.pause();
        await run.close();
        this.wakeFor(planId, undefined);
      }
      return this.latest(planId);
    });
  }

  resume(planId: string): Promise<CapabilityRunView> {
    return this.exclusive(async () => {
      const meta = await this.openMeta(planId);
      const live = this.live.get(planId);
      // A second click on Resume changes nothing.
      if (live?.run.status !== 'running') {
        await live?.driving;
        await this.take(() => this.proceed(meta));
      }
      return this.latest(planId);
    });
  }

  cancel(planId: string): Promise<CapabilityRunView> {
    return this.exclusive(async () => {
      if ((await this.meta(planId)).endedAt === undefined) await this.stop(planId);
      return this.latest(planId);
    });
  }

  /** Called when the worker starts and by its alarm: continues what was running. */
  wake(): Promise<void> {
    // The first scan is itself what exclusive operations wait for.
    return this.restored ? this.exclusive(() => this.scan()) : this.ready();
  }

  /* ---------------- Running ---------------- */

  /** Once per worker, before anything else: runs of the worker before this one. */
  private ready(): Promise<void> {
    return (this.restored ??= this.scan().catch((e: unknown) => {
      this.restored = undefined;
      throw e;
    }));
  }

  private async scan(): Promise<void> {
    // Tabs that an earlier worker left open.
    await this.scheduler?.recoverTabs().catch(() => undefined);
    const plansByProject = new Map<string, RunPlan[]>();
    for (const saved of (await this.d.store.read()).runs) {
      if (saved.endedAt !== undefined) continue;
      let meta = saved;
      if (meta.startedAt === undefined) {
        let plans = plansByProject.get(meta.projectId);
        if (!plans) {
          plans = await this.d.projects.plans(meta.projectId);
          plansByProject.set(meta.projectId, plans);
        }
        const plan = plans.find((p) => p.id === meta.planId);
        // The project ledger is authoritative if the worker stopped after
        // acquiring the tab but before copying the start into panel storage.
        if (plan?.status !== 'running') continue;
        const started = await this.recordStarted(meta, plan);
        if (!started) continue;
        meta = started;
      }
      if (this.live.has(meta.planId)) {
        this.wakeFor(meta.planId, this.now() + WATCHDOG_MS);
        continue;
      }
      const before = (await this.d.repo.load(meta.planId))?.run;
      if (meta.activeSince !== undefined) {
        // The time after the last saved step is not known, so it is not counted.
        const worked = Math.max(0, (before?.updatedAt ?? meta.activeSince) - meta.activeSince);
        await this.d.store.patch(meta.planId, (m) => {
          m.activeMs += worked;
          delete m.activeSince;
        });
      }
      if (before?.status === 'completed' || before?.status === 'cancelled') {
        // Stopped after the last step and before the end was noted: the tab is still taken.
        await this.finish(meta.planId, before.status === 'completed' ? 'finished' : 'cancelled');
        continue;
      }
      // Only reads, and the project run is checked again for every page, so work that was cut off continues by itself.
      // Without a record the worker stopped before the first step.
      if (before && before.status !== 'running' && !(before.status === 'paused' && before.pauseReason === 'restart')) continue;
      if (meta.browserSession !== undefined && meta.browserSession !== (await this.d.browserSession())) {
        await this.stop(meta.planId, 'The browser was restarted. Review the run again.');
        continue;
      }
      const busy = this.d.otherWork?.();
      if (busy) {
        // Nobody asked for this now, so it is not refused: it looks again later.
        this.wakeFor(meta.planId, this.now() + WATCHDOG_MS);
        this.yielding.set(meta.planId, busy);
        this.show(meta.planId);
        continue;
      }
      await this.take(() => this.proceed(meta)).catch((e: unknown) => this.stop(meta.planId, e instanceof Error ? e.message : 'The run could not be continued.'));
    }
  }

  private async recordStarted(meta: RunMeta, plan: RunPlan): Promise<RunMeta | undefined> {
    const session = await this.d.browserSession();
    const tabId = plan.tabIds[0];
    if (plan.digest !== meta.digest || plan.browserSession !== undefined && plan.browserSession !== session ||
        ownersTab(meta) && (tabId === undefined || plan.tabIds.length !== 1)) {
      await this.d.projects.end(plan.id, 'cancelled');
      return undefined;
    }
    const where = ownersTab(meta) ? { tabId: tabId! } : { browserSession: session };
    return this.d.store.patch(meta.planId, (m) => Object.assign(m, { startedAt: plan.startedAt ?? this.now(), ...where }));
  }

  /** Refuses while other work holds the browser. Holds it from here on, so that nothing starts in between. */
  private async take<T>(work: () => Promise<T>): Promise<T> {
    const busy = this.d.otherWork?.();
    if (busy) throw state(busy);
    this.taking = true;
    try {
      return await work();
    } finally {
      this.taking = false;
    }
  }

  /** Takes the run and works on it. It is held only while it works, so a pause can last as long as it wants. */
  private async proceed(meta: RunMeta): Promise<void> {
    const run = await this.open(meta);
    if (run.status === 'paused' || run.status === 'handoff') await run.resume();
    const live: Live = { run, driving: Promise.resolve() };
    this.live.set(meta.planId, live);
    live.driving = this.drive(meta, run);
  }

  private async open(meta: RunMeta): Promise<ItemRun<CapabilityItem>> {
    const c = await this.usable(meta.capability);
    const settings = this.settings(c, meta.settings);
    const ref = { planId: meta.planId, digest: meta.digest };
    const read = (item: RecoveryItem<CapabilityItem>, ctx: RecoveryContext, tab: () => Promise<number>) => this.item(c, settings, meta, ref, item, ctx, tab);
    const rest: Omit<ScheduledPorts<CapabilityItem>, 'read'> = {
      account: async () => ACCOUNT,
      write: () => Promise.reject(state('This run only reads.')),
      reconcile: async () => ({ landed: 'unknown', reason: 'This run only reads.' }),
      release: async () => undefined,
    };
    if (meta.background && !this.scheduler) throw state('Background tabs are not available.');
    const opened = await ItemRun.open<CapabilityItem>(
      {
        repo: this.watched(), holder: this.d.holder, browserSession: await this.d.browserSession(), now: this.now, ...this.d.runOptions,
        ports: meta.background
          ? scheduledPorts<CapabilityItem>({ ...rest, read: (item, ctx) => read(item, ctx, ctx.tab) }, this.scheduler!, accessOf(meta))
          : { ...rest, read: (item, ctx) => read(item, ctx, async () => meta.tabId!) },
      },
      this.plan(meta, settings),
      // Chrome runs one worker of an extension, so a lease that is still there belongs to one that is gone.
      { previousWorkerGone: true },
    );
    if (!opened.ok) throw state(opened.reason === 'held' ? 'Another worker still holds this run.' : opened.error);
    return opened.run;
  }

  private async item(c: AnyCapability, settings: unknown, meta: RunMeta, run: ProjectRunRef, item: RecoveryItem<CapabilityItem>, ctx: RecoveryContext, tab: () => Promise<number>): Promise<ItemResult> {
    try {
      if (c.records) return await this.prepare(c, settings, meta, run, ctx.signal);
      const tabId = await tab();
      return await c.runItem(item.payload, settings, { run, evidence: { projectKey: meta.projectKey, runId: meta.evidenceRunId }, tabId, background: meta.background === true, signal: ctx.signal, owner: ownerOf(meta), progress: () => this.show(meta.planId) });
    } catch (e) {
      // A background tab that was closed costs only its own page, which is tried again in another one.
      if (meta.background && e instanceof AgentError && e.details?.['scopeCode'] === 'TAB_NOT_IN_RUN') throw new AgentError('TAB_NOT_FOUND', 'The background tab was closed.', true);
      const tabGone = ownersTab(meta) && e instanceof AgentError && e.code === 'TAB_NOT_FOUND';
      const over = e instanceof AgentError && (tabGone || (meta.source !== undefined && e.code === 'APPROVAL_STALE') || RUN_IS_OVER.has(String(e.details?.['scopeCode'])));
      // Not awaited: stopping waits for this item to end.
      if (over) void this.stop(meta.planId, tabGone ? 'The tab of this run was closed.' : e.message).catch(() => undefined);
      throw e;
    }
  }

  /** Work on records. No page guard sees it, so the approved plan is checked here. */
  private async prepare(c: RecordCapability, settings: unknown, meta: RunMeta, run: ProjectRunRef, signal: AbortSignal): Promise<ItemResult> {
    const may = await this.d.projects.covers(run, meta.startUrls[0]!);
    if (!may.ok) throw scopeError(may);
    const reviewed = meta.source?.key;
    if (reviewed === undefined || (await c.records.source(settings)).key !== reviewed) throw new AgentError('APPROVAL_STALE', SOURCE_CHANGED, false);
    signal.throwIfAborted();
    const { counts } = await c.records.prepare(settings, { signal, source: reviewed });
    return { observations: [], leftOut: 0, counts };
  }

  /** Never rejects. */
  private async drive(meta: RunMeta, run: ItemRun<CapabilityItem>): Promise<void> {
    const { planId } = meta;
    let next: number | undefined;
    try {
      await this.d.store.patch(planId, (m) => (m.activeSince ??= this.now()));
      this.wakeFor(planId, this.now() + WATCHDOG_MS);
      if (meta.background) this.refs.set(planId, { planId, digest: meta.digest });
      const { sleep, maxInlineWaitMs } = this.d.runOptions ?? {};
      const report = meta.background
        ? await driveRun(run, this.scheduler!, accessOf(meta), { now: this.now, ...(sleep && { sleep: (ms: number) => sleep(ms, new AbortController().signal) }), ...(maxInlineWaitMs !== undefined && { maxInlineWaitMs }) })
        : await run.drive();
      next = report.nextAttemptAt;
      if (report.status === 'completed') await this.finish(planId, 'finished');
    } catch {
      // The lease is gone or storage failed. The records are safe; the next wake opens the run again.
      next = this.now() + WATCHDOG_MS;
    }
    await run.close().catch(() => undefined);
    await this.d.store
      .patch(planId, (m) => {
        if (m.activeSince !== undefined) m.activeMs += Math.max(0, this.now() - m.activeSince);
        delete m.activeSince;
      })
      .catch(() => undefined);
    this.live.delete(planId);
    this.refs.delete(planId);
    this.wakeFor(planId, next);
    this.show(planId);
  }

  /** One alarm for all runs: the earliest time. */
  private wakeFor(planId: string, at: number | undefined): void {
    this.yielding.delete(planId);
    if (at === undefined) this.wakes.delete(planId);
    else this.wakes.set(planId, at);
    this.d.wakeAt?.(this.wakes.size ? Math.min(...this.wakes.values()) : undefined);
  }

  private async stop(planId: string, reason?: string): Promise<void> {
    const live = this.live.get(planId);
    // First of all, so that no other page is opened.
    const cancelled = live?.run.cancel();
    if (reason) await this.d.store.patch(planId, (m) => (m.stopReason ??= reason));
    if (live) {
      await cancelled;
      await live.driving;
    } else {
      // A run whose feature is gone cannot be opened; it ends all the same.
      const run = await this.open(await this.meta(planId, false)).catch(() => undefined);
      await run?.cancel();
      await run?.close();
    }
    await this.finish(planId, 'cancelled');
    this.wakeFor(planId, undefined);
    this.show(planId);
  }

  /** Before the end is noted, so that a worker stopped in between does it again. */
  private async saveReport(planId: string): Promise<void> {
    const meta = await this.meta(planId, false);
    const kind = pages(this.find(meta.capability))?.report;
    if (!kind || !this.d.saveReport || meta.report) return;
    const stored = await this.d.repo.load(planId);
    if (!stored?.items.some((i) => i.state === 'confirmed')) return;
    let report: RunMeta['report'];
    try {
      const { observations, leftOut } = observationsOf(stored.items);
      const snapshot = await buildSnapshot(observations);
      await this.d.saveReport(reportFacts(meta, stored, snapshot, kind), snapshot, leftOut);
      report = { saved: true };
    } catch (e) {
      report = { saved: false, reason: e instanceof Error ? e.message : 'The report could not be saved.' };
    }
    await this.d.store.patch(planId, (m) => (m.report = report));
  }

  /** Also frees the tab. A plan that is stale or already ended needs nothing. */
  private async finish(planId: string, how: 'finished' | 'cancelled'): Promise<void> {
    await this.saveReport(planId);
    try {
      await this.d.projects.end(planId, how);
    } catch (error) {
      if (!(error instanceof AgentError) || error.code !== 'NOT_FOUND') throw error;
    }
    await this.d.store.patch(planId, (m) => (m.endedAt ??= this.now()));
  }

  /* ---------------- Small parts ---------------- */

  private plan(meta: RunMeta, settings: unknown): RecoveryPlan<CapabilityItem> {
    const item = (payload: CapabilityItem): RecoveryItem<CapabilityItem> => ({ id: payload.id, kind: 'read', destination: payload.url, contentDigest: promptFingerprint(JSON.stringify([meta.capability, settings, ...(payload.urls ?? [payload.url])])), payload });
    const items = meta.source ? [item({ id: 'records-1', url: meta.startUrls[0]! })]
      : pages(this.find(meta.capability))?.oneItem ? [item({ id: 'site-1', url: meta.startUrls[0]!, urls: meta.startUrls })]
      : meta.startUrls.map((url, i) => item({ id: `page-${i + 1}`, url }));
    return { runId: meta.planId, projectId: meta.projectId, revision: meta.digest, account: ACCOUNT, items };
  }

  /** Shows the run again after each saved step. */
  private watched(): RecoveryRepository {
    const { repo } = this.d;
    return {
      lease: (id, decide) => repo.lease(id, decide), load: (id) => repo.load(id), list: () => repo.list(), delete: (id, now) => repo.delete(id, now),
      commit: async (req) => {
        await repo.commit(req);
        this.show(req.runId);
      },
    };
  }

  /** Several steps close together are shown once. */
  private show(planId: string): void {
    if (this.pendingViews.has(planId)) return;
    this.pendingViews.add(planId);
    setTimeout(() => {
      this.pendingViews.delete(planId);
      void this.latest(planId).then(this.d.emit).catch(() => undefined);
    }, 50);
  }

  private async view(meta: RunMeta, all?: readonly RunMeta[]): Promise<CapabilityRunView> {
    const runs = all ?? (await this.d.store.read()).runs;
    const before = runs
      .filter((r) => r.planId !== meta.planId && r.projectId === meta.projectId && r.environmentId === meta.environmentId && r.roleId === meta.roleId && r.background === meta.background && r.capability === meta.capability && seriesOf(r) === seriesOf(meta) && r.endedAt !== undefined && r.startedAt! < meta.startedAt!)
      .sort((a, b) => b.startedAt! - a.startedAt!);
    let previous: { meta: RunMeta; items: readonly ItemRecord[] } | undefined;
    for (const m of before) {
      const stored = await this.d.repo.load(m.planId);
      if (stored?.run.status !== 'completed') continue;
      previous = { meta: m, items: stored.items };
      break;
    }
    const c = this.find(meta.capability);
    const parsed = c?.parseSettings(meta.settings);
    const stored = await this.d.repo.load(meta.planId);
    const v = await runView(meta, stored, c && parsed?.ok ? c.itemMs(parsed.settings) : 0, this.now(), previous);
    if (meta.source) v.prepared = { ...preparedView(meta.source.label, stored?.items ?? [], previous?.items), ...(c?.records && { open: c.records.open }) };
    const mapper = pages(c);
    const map = mapper?.mapOf && parsed?.ok ? await mapper.mapOf(meta.planId, parsed.settings, ownerOf(meta)) : undefined;
    if (map) v.map = map;
    const busy = this.yielding.get(meta.planId);
    return busy ? { ...v, status: 'waiting', message: busy, nextAttemptAt: this.wakes.get(meta.planId)! } : v;
  }

  private async latest(planId: string): Promise<CapabilityRunView> {
    return this.view(await this.meta(planId));
  }

  private async meta(planId: string, wait = true): Promise<RunMeta> {
    if (wait) await this.ready();
    const m = (await this.d.store.read()).runs.find((r) => r.planId === planId && r.startedAt !== undefined);
    if (!m) throw new AgentError('NOT_FOUND', 'Run not found.', false);
    return m;
  }

  private async openMeta(planId: string): Promise<RunMeta> {
    const m = await this.meta(planId);
    if (m.endedAt !== undefined) throw state('This run has ended.');
    return m;
  }

  private find(id: CapabilityId): AnyCapability | undefined {
    return this.d.capabilities.find((c) => c.id === id);
  }

  private async availability(id: CapabilityId): Promise<Availability> {
    return (await this.find(id)?.availability()) ?? NOT_INSTALLED;
  }

  private async usable(id: unknown): Promise<AnyCapability> {
    if (!isCapabilityId(id)) throw invalid('Unknown kind of run.');
    const a = await this.availability(id);
    if (!a.ok) throw state(`${CAPABILITY_LABELS[id]}: ${a.message}`);
    return this.find(id)!;
  }

  private settings(c: AnyCapability, input: unknown): unknown {
    const r = c.parseSettings(input);
    if (!r.ok) throw invalid(r.errors.join(' '));
    return r.settings;
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.ready()).then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

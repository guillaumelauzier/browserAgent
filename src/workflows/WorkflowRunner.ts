/**
 * The workflow engine (M5 phase 5.1, issue #4).
 *
 * Runs a published, pinned definition version step by step in one tab:
 *  - action steps are deterministic: templates are filled from the run's
 *    inputs and loop items, and each action goes through the same browser
 *    controller as everything else (domain rules, approvals, verification,
 *    audit). The model is not involved;
 *  - agent steps and `if` conditions are handed to the agent as a task with a
 *    fixed one-step plan (the path table jobs use), limited to the run's tab
 *    and the workflow's allowedDomains;
 *  - pauseForUser steps wait for the person.
 *
 * Every step is recorded with the checkpoint rules of ./checkpoints.ts:
 * intent before the side effect, outcome after. Steps already completed are
 * never run again on resume. A step that may or may not have happened (a
 * timeout after dispatch, a change that could not be verified, an agent step
 * that ended early, a restart mid-step) pauses the run until a person marks
 * it done, repeats it or stops the run. Nothing is retried blindly: automatic
 * retries need an idempotent step, a retry rule and an error that proves the
 * action did not run, or a step declared idempotent.
 */
import type { Plan, TaskRecord, TaskSpec, WorkflowTaskLimits } from '../agent/types';
import { TERMINAL_STATUSES } from '../agent/types';
import { needsWholeValue } from '../agent/deterministic/primitives';
import type { BrowserAction } from '../shared/types/actions';
import { NOT_PERFORMED } from '../shared/constants/notPerformed';
import { AgentError, type ActionResult, type TabInfo } from '../shared/types/results';
import type { Settings } from '../shared/types/settings';
import { newId } from '../shared/util/id';
import { awaitUser, beginStep, continueAfterUser, finishStep, finishUncertain, isTerminal, latestByStep, MAX_RUN_LOG_ENTRIES, settledSteps, stepKey, type RunUpdate, type StepRef, type UncertainDecision } from './checkpoints';
import { baselineTargets, describeCheck, evaluateChecks, matching, needsSnapshot, type CheckOutcome, type PageView } from './checks';
import { stepAtPath } from './steps';
import { checkInputs, clipOutput, itemsOf, renderAction, renderChecks, renderText, RUN_LIMITS, withinDomains } from './inputs';
import { validateWorkflowDefinition } from './schema';
import type { WorkflowDefinitionRepository } from './WorkflowDefinitionRepository';
import { WorkflowRunLedger, type WorkflowRunRepository } from './WorkflowRunRepository';
import type { DomainProfile, StepCheck, WorkflowCheckpoint, WorkflowDefinition, WorkflowRun, WorkflowRunUsage, WorkflowStep } from './types';
import type { PageSnapshot } from '../shared/types/results';

/** The agent surface the engine needs (kept narrow for tests). */
export interface WorkflowTaskPort {
  startPrepared(input: {
    instruction: string;
    spec: TaskSpec;
    plan: Plan;
    variables: Record<string, unknown>;
    tabId?: number;
    workflowRunId?: string;
    allowedDomains?: string[];
    domainProfiles?: DomainProfile[];
    /** What is left of the run's budget; the task fails before going past it. */
    workflowLimits?: WorkflowTaskLimits;
    rowLabel: string;
  }): Promise<TaskRecord>;
  get(id: string): Promise<TaskRecord>;
  pause(id: string): Promise<TaskRecord>;
  resume(id: string): Promise<TaskRecord>;
  stop(id: string): Promise<TaskRecord>;
  busy(): boolean;
  onUpdate(fn: (task: TaskRecord) => void): () => void;
}

export interface WorkflowRunnerDeps {
  definitions: WorkflowDefinitionRepository;
  runs: WorkflowRunRepository;
  /** Runs one action through the controller; `domainProfiles` (phase 5.4) are applied by the security policy. */
  executeAction: (action: BrowserAction, opts?: { domainProfiles?: readonly DomainProfile[]; signal?: AbortSignal; observation?: { scope: string } }) => Promise<ActionResult>;
  /** #346: page checks of one run share the observation the page holds for it, once checked. Absent or false: a scan per read. */
  pageObservation?: boolean;
  tasks: WorkflowTaskPort;
  getSettings: () => Promise<Settings>;
  getTab: (tabId: number) => Promise<TabInfo | undefined>;
  emit: (run: WorkflowRun) => void;
  /** Other work that holds the browser (e.g. a table job), as a short description; undefined when free. */
  otherWork?: () => string | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown to unwind a run after its state was saved (paused, stopped, waiting for a person). */
class Interrupt extends Error {}

interface Handle {
  pause: boolean;
  stop: boolean;
  done: Promise<void>;
  controller: AbortController;
}

interface RunState {
  run: WorkflowRun;
  cps: WorkflowCheckpoint[];
  def: WorkflowDefinition;
  h: Handle;
  /** When running time was last added to `usage.activeMs`. */
  mark: number;
}

export interface RunView {
  run: WorkflowRun;
  checkpoints: WorkflowCheckpoint[];
}

const lastId = (path: readonly string[]): string => path[path.length - 1] ?? '';

export class WorkflowRunner {
  private readonly handles = new Map<string, Handle>();
  private admitting: Promise<unknown> | undefined;
  private readonly ledger: WorkflowRunLedger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly taskWaiters = new Map<string, (task: TaskRecord) => void>();
  private readonly endListeners = new Set<(run: WorkflowRun) => void>();

  constructor(private readonly d: WorkflowRunnerDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.ledger = new WorkflowRunLedger(d.runs, this.now);
    d.tasks.onUpdate((task) => {
      if (task.workflowRunId) this.taskWaiters.get(task.id)?.(task);
    });
  }

  /* ------------------------------------------------------------ */
  /* Public API                                                     */
  /* ------------------------------------------------------------ */

  /** A short description of the active run, or undefined (the agent refuses new tasks while one runs). */
  activeLabel(): string | undefined {
    return this.admitting || this.handles.size ? 'A workflow run is in progress. Pause or stop it first.' : undefined;
  }

  async start(input: { workflowId: string; version?: number; inputs: Record<string, unknown>; tabId: number }): Promise<WorkflowRun> {
    const def = await this.d.definitions.get(input.workflowId, input.version);
    if (!def) throw new AgentError('NOT_FOUND', `Workflow ${input.workflowId}${input.version ? ` version ${input.version}` : ''} not found.`, false);
    const checked = checkInputs(def, input.inputs ?? {});
    if (!checked.ok) throw new AgentError('INVALID_ACTION', `Check the inputs: ${checked.problems.map((p) => `${p.name}: ${p.message}`).join(' ')}`, false, { problems: checked.problems });
    if (usesModel(def.steps) && !(await this.d.getSettings()).privacy.allowExternalModelText) {
      throw new AgentError('CONSENT_REQUIRED', 'This workflow has agent steps or conditions, which send page content to your model provider. Allow it in Settings → Privacy first.', false);
    }
    return this.begin(newId('wfr_'), def, checked.values, input.tabId);
  }

  /**
   * Repeats a table job's compiled row (PERF-12). The steps come with the call and are pinned on the run; they are
   * never published. The caller chooses the id, so it can save it before anything runs.
   */
  async startRow(input: { id: string; jobId: string; definition: WorkflowDefinition; inputs: Record<string, unknown>; tabId: number }): Promise<WorkflowRun> {
    const v = validateWorkflowDefinition(input.definition);
    if (!v.ok || usesModel(v.definition.steps)) throw new AgentError('INVALID_ACTION', 'The saved steps of this job are not valid.', false);
    const checked = checkInputs(v.definition, input.inputs);
    if (!checked.ok) throw new AgentError('INVALID_ACTION', `Check the row: ${checked.problems.map((p) => `${p.name}: ${p.message}`).join(' ')}`, false);
    return this.begin(input.id, v.definition, checked.values, input.tabId, { jobId: input.jobId, definition: v.definition });
  }

  /** Called when a run stops running, whatever its status: completed, failed, stopped, paused or waiting. */
  onEnd(fn: (run: WorkflowRun) => void): () => void {
    this.endListeners.add(fn);
    return () => this.endListeners.delete(fn);
  }

  private ended(run: WorkflowRun): void {
    for (const fn of this.endListeners) fn(run);
  }

  private definitionOf(run: WorkflowRun): Promise<WorkflowDefinition | undefined> {
    return run.definition ? Promise.resolve(run.definition) : this.d.definitions.get(run.workflowId, run.workflowVersion);
  }

  private async begin(id: string, def: WorkflowDefinition, inputs: Record<string, unknown>, tabId: number, row?: Pick<WorkflowRun, 'jobId' | 'definition'>): Promise<WorkflowRun> {
    return this.admit(async () => {
      const tab = await this.d.getTab(tabId);
      if (!tab) throw new AgentError('TAB_NOT_FOUND', 'The tab for this run is gone.', false);
      const t = this.now();
      const run: WorkflowRun = {
        id,
        ...row,
        workflowId: def.id,
        workflowVersion: def.version,
        inputs,
        status: 'running',
        cursor: { stepPath: [] },
        startedAt: t,
        updatedAt: t,
        tabId,
        stats: { steps: 0, actions: 0, agentTasks: 0 },
        usage: { agentActions: 0, pages: 0, activeMs: 0 },
        log: [{ at: t, stepId: '', level: 'info', message: `Started "${def.name}" version ${def.version}.` }],
      };
      await this.ledger.create(run);
      this.d.emit(run);
      this.launch(run.id);
      return run;
    });
  }

  async pause(runId: string): Promise<WorkflowRun> {
    const h = this.handles.get(runId);
    if (!h) throw new AgentError('INVALID_STATE', 'This run is not running.', false);
    h.pause = true;
    h.controller.abort();
    const run = await this.mustGet(runId);
    if (run.agentTaskId) await this.d.tasks.pause(run.agentTaskId).catch(() => undefined);
    await h.done;
    return this.mustGet(runId);
  }

  async resume(runId: string): Promise<WorkflowRun> {
    return this.admit(() => this.resumeAdmitted(runId));
  }

  private async resumeAdmitted(runId: string): Promise<WorkflowRun> {
    const run = await this.ledger.resume(runId);
    this.d.emit(run);
    this.launch(runId);
    return run;
  }

  async stop(runId: string): Promise<WorkflowRun> {
    if (this.admitting) await this.admitting.catch(() => undefined);
    const h = this.handles.get(runId);
    const run = await this.mustGet(runId);
    if (h) {
      // Signal before stopping the agent task, so its end is read as the run's stop.
      h.stop = true;
      h.controller.abort();
    }
    if (run.agentTaskId) await this.d.tasks.stop(run.agentTaskId).catch(() => undefined);
    if (h) {
      await h.done;
      return this.mustGet(runId);
    }
    if (isTerminal(run)) return run;
    const next: WorkflowRun = { ...run, status: 'stopped', updatedAt: this.now(), log: [...run.log] };
    delete next.pending;
    delete next.agentTaskId;
    this.addLog(next, '', 'info', 'Stopped by you.');
    await this.d.runs.commit({ run: next, checkpoints: [] });
    this.d.emit(next);
    this.ended(next);
    return next;
  }

  /** A person's decision about an uncertain step. "mark_done" and "repeat" continue the run. */
  async resolve(runId: string, decision: UncertainDecision): Promise<WorkflowRun> {
    if (decision === 'stop') {
      if (this.admitting) await this.admitting.catch(() => undefined);
      if (this.handles.has(runId)) throw new AgentError('INVALID_STATE', 'This run is running.', false);
      const run = await this.ledger.resolve(runId, decision);
      this.d.emit(run);
      this.ended(run);
      return run;
    }
    return this.admit(async () => {
      if (decision === 'verify') await this.assertVerifiable(runId);
      this.d.emit(await this.ledger.resolve(runId, decision));
      return this.resumeAdmitted(runId);
    });
  }

  /** "Check the page" needs something to check: the uncertain step must be an action step with postconditions. */
  private async assertVerifiable(runId: string): Promise<void> {
    const run = await this.mustGet(runId);
    const p = run.pending;
    if (p?.kind !== 'uncertain_step') return; // the ledger refuses it with the usual message
    const def = await this.definitionOf(run);
    const step = def && stepAtPath(def.steps, p.stepPath);
    if (step?.type !== 'action' || !step.expect?.length) {
      throw new AgentError('INVALID_ACTION', `Step "${lastId(p.stepPath)}" has no expected result to check on the page. Check it yourself, then mark it done, repeat it, or stop the run.`, false);
    }
  }

  /** The person finished a pauseForUser step. */
  async continue(runId: string): Promise<WorkflowRun> {
    return this.admit(async () => {
      const run = await this.mustGet(runId);
      const u = continueAfterUser(run, await this.d.runs.checkpoints(runId), this.now());
      await this.d.runs.commit(u);
      this.d.emit(u.run);
      this.launch(runId);
      return u.run;
    });
  }

  async list(): Promise<WorkflowRun[]> {
    return this.d.runs.listRuns();
  }

  async get(runId: string): Promise<RunView> {
    return { run: await this.mustGet(runId), checkpoints: await this.d.runs.checkpoints(runId) };
  }

  async remove(runId: string): Promise<void> {
    const run = await this.mustGet(runId);
    if (this.handles.has(runId) || !isTerminal(run)) throw new AgentError('INVALID_STATE', 'Stop the run before deleting it.', false);
    await this.d.runs.deleteRun(runId);
  }

  /** The run, its checkpoints and the exact definition version it ran, as one JSON document. */
  async export(runId: string): Promise<{ format: 'browser-agent-workflow-run'; formatVersion: 1; exportedAt: number; definition: WorkflowDefinition | null } & RunView> {
    const view = await this.get(runId);
    const def = (await this.definitionOf(view.run)) ?? null;
    return { format: 'browser-agent-workflow-run', formatVersion: 1, exportedAt: this.now(), definition: def, ...view };
  }

  /**
   * Service-worker start: runs that were running are paused, and a step that
   * was in progress becomes uncertain (or is repeated on resume if
   * idempotent). An agent task that was carrying out a step is stopped: its
   * step is now the person's to settle.
   */
  async recover(): Promise<string[]> {
    const before = new Map((await this.d.runs.listRuns()).map((r) => [r.id, r]));
    const changed = await this.ledger.reconcileAll();
    for (const id of changed) {
      const run = await this.d.runs.getRun(id);
      if (!run) continue;
      const taskId = before.get(id)?.agentTaskId ?? run.agentTaskId;
      if (taskId) {
        await this.d.tasks.stop(taskId).catch(() => undefined);
        const next = { ...run, log: [...run.log] };
        delete next.agentTaskId;
        await this.d.runs.commit({ run: next, checkpoints: [] });
      }
    }
    return changed;
  }

  /** For tests: resolves when the run's current execution ends. */
  async idle(runId: string): Promise<void> {
    await this.handles.get(runId)?.done;
  }

  /* ------------------------------------------------------------ */
  /* Execution                                                      */
  /* ------------------------------------------------------------ */

  /** Hold the browser slot from the first admission check through the durable launch. */
  private async admit<T>(prepare: () => Promise<T>): Promise<T> {
    if (this.admitting || this.handles.size) throw new AgentError('INVALID_STATE', 'Another workflow run is in progress. Pause or stop it first.', false);
    if (this.d.tasks.busy()) throw new AgentError('INVALID_STATE', 'An agent task is running. Pause or stop it first.', false);
    const other = this.d.otherWork?.();
    if (other) throw new AgentError('INVALID_STATE', other, false);
    const pending = Promise.resolve().then(prepare);
    this.admitting = pending;
    try {
      return await pending;
    } finally {
      this.admitting = undefined;
    }
  }

  private async mustGet(runId: string): Promise<WorkflowRun> {
    const run = await this.d.runs.getRun(runId);
    if (!run) throw new AgentError('NOT_FOUND', `Workflow run ${runId} not found.`, false);
    return run;
  }

  private launch(runId: string): void {
    const h: Handle = { pause: false, stop: false, done: Promise.resolve(), controller: new AbortController() };
    this.handles.set(runId, h);
    h.done = this.execute(runId, h).finally(() => this.handles.delete(runId));
    void h.done.then(async () => {
      if (!this.endListeners.size) return;
      const run = await this.d.runs.getRun(runId);
      if (run && !this.handles.has(runId)) this.ended(run);
    }).catch(() => undefined);
  }

  private async execute(runId: string, h: Handle): Promise<void> {
    let st: RunState | undefined;
    try {
      const run = await this.mustGet(runId);
      const def = await this.definitionOf(run);
      if (!def) throw new AgentError('NOT_FOUND', `The definition this run uses (${run.workflowId} version ${run.workflowVersion}) is gone.`, false);
      st = { run, cps: await this.d.runs.checkpoints(runId), def, h, mark: this.now() };
      await this.walk(st, def.steps, [], [], { ...run.inputs });
      await this.checkSignals(st);
      const done: WorkflowRun = { ...st.run, status: 'completed', updatedAt: this.now(), log: [...st.run.log] };
      delete done.error;
      this.addLog(done, '', 'info', `Completed: ${done.stats?.steps ?? 0} step(s), ${done.stats?.actions ?? 0} browser action(s), ${done.stats?.agentTasks ?? 0} agent task(s).`);
      await this.commit(st, { run: done, checkpoints: [] });
    } catch (e) {
      if (e instanceof Interrupt || !st) {
        if (!st) await this.failUnloaded(runId, e);
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      const failed: WorkflowRun = { ...st.run, status: 'failed', error: msg, updatedAt: this.now(), log: [...st.run.log] };
      delete failed.agentTaskId;
      this.addLog(failed, lastId(st.run.cursor.stepPath), 'error', `Failed: ${msg}`);
      await this.commit(st, { run: failed, checkpoints: [] }).catch(() => undefined);
    }
  }

  private async failUnloaded(runId: string, e: unknown): Promise<void> {
    if (e instanceof Interrupt) return;
    const run = await this.d.runs.getRun(runId).catch(() => undefined);
    if (!run || isTerminal(run)) return;
    const msg = e instanceof Error ? e.message : String(e);
    const failed: WorkflowRun = { ...run, status: 'failed', error: msg, updatedAt: this.now(), log: [...run.log] };
    this.addLog(failed, '', 'error', `Failed: ${msg}`);
    await this.d.runs.commit({ run: failed, checkpoints: [] }).catch(() => undefined);
    this.d.emit(failed);
  }

  private async commit(st: RunState, u: RunUpdate): Promise<void> {
    // Running time is added at every save, so it survives a worker restart and excludes time spent paused.
    const t = this.now();
    const usage = usageOf(u.run);
    u = { ...u, run: { ...u.run, usage: { ...usage, activeMs: usage.activeMs + Math.max(0, t - st.mark) } } };
    st.mark = t;
    await this.d.runs.commit(u);
    st.run = u.run;
    st.cps = [...st.cps, ...u.checkpoints];
    this.d.emit(u.run);
  }

  private async save(st: RunState, mutate: (run: WorkflowRun) => void): Promise<void> {
    const next: WorkflowRun = { ...st.run, log: [...st.run.log], updatedAt: this.now() };
    mutate(next);
    await this.commit(st, { run: next, checkpoints: [] });
  }

  private addLog(run: WorkflowRun, stepId: string, level: 'info' | 'warn' | 'error', message: string): void {
    run.log.push({ at: this.now(), stepId, level, message });
    if (run.log.length > MAX_RUN_LOG_ENTRIES) run.log.splice(0, run.log.length - MAX_RUN_LOG_ENTRIES);
  }

  /** Pauses or stops between steps when asked. */
  private async checkSignals(st: RunState): Promise<void> {
    if (st.h.stop) {
      await this.save(st, (r) => {
        r.status = 'stopped';
        delete r.agentTaskId;
        this.addLog(r, '', 'info', 'Stopped by you.');
      });
      throw new Interrupt();
    }
    if (st.h.pause) {
      await this.save(st, (r) => {
        r.status = 'paused';
        r.error = 'Paused by you. Press Resume to continue.';
        this.addLog(r, '', 'info', 'Paused by you.');
      });
      throw new Interrupt();
    }
  }

  /** Pauses the run with a message; the step can be tried again on resume. */
  private async pauseWith(st: RunState, path: readonly string[], message: string): Promise<never> {
    await this.save(st, (r) => {
      r.status = 'paused';
      r.error = message;
      delete r.agentTaskId;
      this.addLog(r, lastId(path), 'warn', message);
    });
    throw new Interrupt();
  }

  private async countStep(st: RunState): Promise<void> {
    const stats = st.run.stats ?? { steps: 0, actions: 0, agentTasks: 0 };
    if (stats.steps >= RUN_LIMITS.maxStepRuns) throw new AgentError('BUDGET_EXCEEDED', `A run may start at most ${RUN_LIMITS.maxStepRuns} steps.`, false);
    st.run = { ...st.run, stats: { ...stats, steps: stats.steps + 1 } };
  }

  /**
   * The workflow's budget (phase 5.4), checked before a step's intent is
   * saved: reaching a limit fails the run with nothing half-done. The pinned
   * version's budget cannot change, so a bigger budget needs a new version.
   */
  private checkBudget(st: RunState, stepId: string, pageLoad: boolean): void {
    const b = st.def.budget;
    if (!b) return;
    const u = usageOf(st.run);
    const over = (what: string): never => {
      throw new AgentError('BUDGET_EXCEEDED', `Step "${stepId}" was not started: ${what}. Publish a new version with a higher budget to allow more.`, false);
    };
    const actions = (st.run.stats?.actions ?? 0) + u.agentActions;
    if (b.maxActions !== undefined && actions >= b.maxActions) over(`this workflow's budget allows ${b.maxActions} browser action(s) per run and ${actions} were used`);
    if (pageLoad && b.maxPages !== undefined && u.pages >= b.maxPages) over(`this workflow's budget allows ${b.maxPages} page load(s) per run and ${u.pages} were used`);
    const activeMs = u.activeMs + Math.max(0, this.now() - st.mark);
    if (b.maxMinutes !== undefined && activeMs >= b.maxMinutes * 60_000) over(`this workflow's budget allows ${b.maxMinutes} minute(s) of running time per run`);
  }

  /**
   * What is left of the workflow's action and page budget, handed to an agent
   * step as its own limits so one agent step cannot go past the budget.
   */
  private remainingBudget(st: RunState): WorkflowTaskLimits | undefined {
    const b = st.def.budget;
    if (!b || (b.maxActions === undefined && b.maxPages === undefined)) return undefined;
    const u = usageOf(st.run);
    const limits: WorkflowTaskLimits = {};
    if (b.maxActions !== undefined) limits.maxActions = Math.max(0, b.maxActions - (st.run.stats?.actions ?? 0) - u.agentActions);
    if (b.maxPages !== undefined) limits.maxPages = Math.max(0, b.maxPages - u.pages);
    return limits;
  }

  private async walk(st: RunState, list: readonly WorkflowStep[], prefix: readonly string[], iterations: readonly number[], vars: Record<string, unknown>): Promise<void> {
    for (const step of list) {
      await this.checkSignals(st);
      const ref: StepRef = { stepPath: [...prefix, step.id], iterations: [...iterations] };
      const settled = settledSteps(st.cps).has(stepKey(ref));
      switch (step.type) {
        case 'action':
          if (!settled) await this.runAction(st, step, ref, vars);
          break;
        case 'agent':
          if (!settled) await this.runAgent(st, ref, renderText(step.instruction, vars), vars, 'act');
          break;
        case 'pauseForUser':
          if (!settled) {
            await this.countStep(st);
            await this.commit(st, awaitUser(st.run, st.cps, ref, renderText(step.message, vars), this.now()));
            throw new Interrupt();
          }
          break;
        case 'if': {
          let result = conditionOutput(latestByStep(st.cps).get(stepKey(ref)));
          if (result === undefined) result = await this.runAgent(st, ref, renderText(step.condition, vars), vars, 'condition');
          const branch = result ? step.then : step.else;
          if (!settled) this.addLog(st.run, step.id, 'info', `Condition "${clip(renderText(step.condition, vars), 120)}": ${result ? 'yes' : 'no'}.`);
          if (branch) await this.walk(st, branch, ref.stepPath, iterations, vars);
          break;
        }
        case 'forEach': {
          const items = itemsOf(vars[step.items.trim()]);
          for (let i = 0; i < items.length; i++) {
            await this.walk(st, step.body, ref.stepPath, [...iterations, i], { ...vars, [step.as]: items[i], [`${step.as}_index`]: i });
          }
          break;
        }
      }
    }
  }

  private async runAction(st: RunState, step: Extract<WorkflowStep, { type: 'action' }>, ref: StepRef, vars: Record<string, unknown>): Promise<void> {
    let action: BrowserAction;
    let require: StepCheck[] | undefined;
    let expect: StepCheck[] | undefined;
    try {
      action = renderAction(step.action, vars);
      require = step.require && renderChecks(step.require, vars);
      expect = step.expect && renderChecks(step.expect, vars);
    } catch (e) {
      throw new AgentError('INVALID_ACTION', `Step "${step.id}": ${e instanceof Error ? e.message : String(e)}`, false);
    }
    const domains = st.def.allowedDomains;
    if (action.type === 'navigate' || action.type === 'openTab') {
      if (!withinDomains(action.url, domains)) await this.pauseWith(st, ref.stepPath, `Step "${step.id}" would open ${action.url}, which is outside this workflow's allowed sites (${domains!.join(', ')}). Nothing was done.`);
    } else if (domains?.length && action.type !== 'listTabs' && action.type !== 'closeTab') {
      const url = st.run.tabId !== undefined ? (await this.d.getTab(st.run.tabId))?.url : undefined;
      if (!withinDomains(url, domains)) await this.pauseWith(st, ref.stepPath, `The run's tab is on ${url ?? 'an unknown page'}, outside this workflow's allowed sites (${domains.join(', ')}). Step "${step.id}" was not performed. Go back to an allowed page, then resume.`);
    }
    if (action.type !== 'openTab' && action.type !== 'listTabs' && st.run.tabId !== undefined) action = { ...action, tabId: st.run.tabId };

    const pageLoad = PAGE_LOADS.has(action.type);
    const profiles = st.def.domainProfiles?.length ? { domainProfiles: st.def.domainProfiles } : undefined;
    // The person chose "check the page" for an uncertain attempt (PERF-12): read only, never act again.
    if (latestByStep(st.cps).get(stepKey(ref))?.verifyOnly) return this.verifyInstead(st, step, ref, expect);
    // Preconditions (PERF-12): read from the page before the intent is saved, so a failure performs nothing.
    if (require) {
      const pre = await this.awaitChecks(st, require, new Map(), true);
      if (!pre.ok) await this.pauseWith(st, ref.stepPath, `Step "${step.id}" was not performed: its precondition is not met (${pre.failed}). Nothing was changed; bring the page to that state, then resume.`);
      this.addLog(st.run, step.id, 'info', `Precondition met: ${require.map(describeCheck).join('; ')}.`);
    }
    for (let attempt = 1; ; attempt++) {
      this.checkBudget(st, step.id, pageLoad);
      // Counts that a postcondition compares with ("1 new Delete button") are taken just before the action.
      const before = await this.baseline(st, expect);
      await this.countStep(st);
      await this.commit(st, beginStep(st.run, st.cps, { ...ref, idempotent: step.idempotent, baseline: Object.fromEntries(before) }, this.now()));
      const result = await this.d.executeAction(action, { ...profiles, signal: st.h.controller.signal }).catch((): ActionResult => ({
        action, success: false, timestamp: this.now(), durationMs: 0, verification: { status: 'not_applicable', evidence: [] },
        error: { code: 'INTERNAL', message: 'The browser connection ended before reporting the outcome.', retryable: false },
      }));
      const usage = usageOf(st.run);
      st.run = { ...st.run, stats: { ...st.run.stats!, actions: st.run.stats!.actions + 1 }, usage: { ...usage, pages: usage.pages + (pageLoad ? 1 : 0) } };
      const code = result.error?.code;
      const clean = result.success && (result.verification.status === 'verified' || result.verification.status === 'not_applicable' || (step.idempotent && result.verification.status === 'no_observable_change'));
      // A new tab is the run's tab from here on: its postconditions read that tab.
      const opened = (result.result as { id?: unknown } | undefined)?.id;
      if (result.success && action.type === 'openTab' && typeof opened === 'number') st.run = { ...st.run, tabId: opened };
      // Postconditions (PERF-12): an independent read of the page. The controller's report alone is not enough.
      let unmet: string | undefined;
      if (clean && expect) {
        const post = await this.awaitChecks(st, expect, before, false).catch((): CheckOutcome => ({
          ok: false, failed: 'the browser connection interrupted readback',
        }));
        if (!post.ok) unmet = post.failed;
        else this.addLog(st.run, step.id, 'info', `Verified on the page: ${expect.map(describeCheck).join('; ')}.`);
      }

      if (clean && !unmet) {
        const out = result.result as { text?: string; id?: number; url?: string } | undefined;
        await this.commit(st, finishStep(st.run, st.cps, ref, { ok: true, ...(action.type === 'extractText' && { output: clipOutput(out?.text ?? '') }) }, this.now()));
        if (action.type === 'openTab' && typeof out?.id === 'number') await this.save(st, (r) => (r.tabId = out.id));
        if ((action.type === 'navigate' || action.type === 'openTab') && typeof out?.url === 'string' && !withinDomains(out.url, domains)) {
          await this.pauseWith(st, ref.stepPath, `Step "${step.id}" landed on ${out.url}, outside this workflow's allowed sites. The run is paused; go back to an allowed page, then resume.`);
        }
        return;
      }

      const notPerformed = !unmet && !result.success && code !== undefined && NOT_PERFORMED.has(code);
      const why = unmet
        ? `its expected result is not on the page (${unmet})`
        : result.success
          ? `the change could not be confirmed (${result.verification.status.replace(/_/g, ' ')})`
          : `${code ?? 'error'}: ${result.error?.message ?? 'failed'}`;
      if (!notPerformed && !step.idempotent) {
        await this.commit(
          st,
          finishUncertain(st.run, st.cps, ref, { code: code ?? 'UNVERIFIED', message: why }, `Step "${step.id}" may or may not have happened: ${why}. Check the page, then mark it done, repeat it, or stop the run.`, this.now()),
        );
        throw new Interrupt();
      }
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: code ?? 'UNVERIFIED', message: why } }, this.now()));
      await this.checkSignals(st);
      const rule = step.retry;
      if (rule && step.idempotent && code && rule.retryOn.includes(code) && attempt < rule.maxAttempts) {
        this.addLog(st.run, step.id, 'info', `Retrying (attempt ${attempt + 1} of ${rule.maxAttempts}) after ${code}.`);
        await this.sleep(rule.backoffMs);
        await this.checkSignals(st);
        continue;
      }
      const hint = code === 'APPROVAL_REJECTED' ? ' You rejected it; resume to be asked again, or stop the run.' : ' Nothing was changed by it; fix the cause, then resume to try the step again.';
      await this.pauseWith(st, ref.stepPath, `Step "${step.id}" failed: ${why}.${notPerformed ? hint : ' The step is idempotent, so resuming runs it again.'}`);
    }
  }

  /**
   * Settles an uncertain step from the page instead of repeating it (PERF-12, exactly-once): its postconditions are
   * read, compared with the counts saved before the uncertain attempt. Met: the step is done and is not performed
   * again. Not met: it stays the person's decision. No browser action is dispatched either way.
   */
  private async verifyInstead(st: RunState, step: Extract<WorkflowStep, { type: 'action' }>, ref: StepRef, expect: StepCheck[] | undefined): Promise<void> {
    const key = stepKey(ref);
    const saved = [...st.cps].reverse().find((c) => stepKey(c) === key && c.state === 'intent' && c.baseline)?.baseline ?? {};
    // A read: the intent is idempotent, so an interruption here is simply read again on resume.
    await this.commit(st, beginStep(st.run, st.cps, { ...ref, idempotent: true }, this.now()));
    const post = expect?.length ? await this.awaitChecks(st, expect, new Map(Object.entries(saved)), false) : { ok: false as const, failed: 'the step has no expected result to check' };
    if (post.ok) {
      this.addLog(st.run, step.id, 'info', `Verified on the page after the uncertain attempt: ${expect!.map(describeCheck).join('; ')}. The step was not performed again.`);
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: true }, this.now()));
      return;
    }
    await this.commit(
      st,
      finishUncertain(st.run, st.cps, ref, { code: 'UNVERIFIED', message: post.failed }, `Step "${step.id}": its expected result is still not on the page (${post.failed}). It was not performed again. Mark it done, repeat it, or stop the run.`, this.now()),
    );
    throw new Interrupt();
  }

  /** The run's page: the tab record, and a DOM snapshot when the checks read elements or the title. Reads only. */
  private async readPage(st: RunState, checks: readonly StepCheck[]): Promise<PageView> {
    const tabId = st.run.tabId;
    const tab = tabId !== undefined ? await this.d.getTab(tabId).catch(() => undefined) : undefined;
    const view: PageView = { ...(tab?.url && { url: tab.url }), ...(tab?.title && { title: tab.title }) };
    if (!needsSnapshot(checks)) return view;
    // The usual snapshot cuts long values; one to compare with a long text is read whole.
    const whole = checks.some((c) => c.kind === 'element' && needsWholeValue(c.value));
    const read: BrowserAction = { type: 'snapshot', ...(tabId !== undefined && { tabId }), ...(whole && { includeHidden: true, maxElements: 2000 }) };
    const opts = { ...(st.def.domainProfiles?.length && { domainProfiles: st.def.domainProfiles }), ...(this.d.pageObservation === true && { observation: { scope: st.run.id } }) };
    const r = await (Object.keys(opts).length ? this.d.executeAction(read, opts) : this.d.executeAction(read)).catch(() => undefined);
    if (r?.success && r.result && typeof r.result === 'object') {
      const snapshot = r.result as PageSnapshot;
      return { ...view, snapshot, ...(snapshot.url && { url: snapshot.url }) };
    }
    return view;
  }

  /**
   * Checks until they hold or CHECK_WAIT_MS passes (bounded backoff, as web-first assertions do). Preconditions may
   * be interrupted by a pause or stop; postconditions are not, so an action's outcome is always written down.
   */
  private async awaitChecks(st: RunState, checks: readonly StepCheck[], before: ReadonlyMap<string, number>, interruptible: boolean): Promise<CheckOutcome> {
    let waited = 0;
    for (let i = 0; ; i++) {
      const out = evaluateChecks(checks, await this.readPage(st, checks), before);
      if (out.ok || waited >= CHECK_WAIT_MS) return out;
      const delay = CHECK_BACKOFF_MS[Math.min(i, CHECK_BACKOFF_MS.length - 1)]!;
      await this.sleep(delay);
      waited += delay;
      if (interruptible) await this.checkSignals(st);
    }
  }

  private async baseline(st: RunState, expect: readonly StepCheck[] | undefined): Promise<Map<string, number>> {
    const targets = baselineTargets(expect);
    const out = new Map<string, number>();
    if (!targets.length) return out;
    const page = await this.readPage(st, expect!);
    for (const t of targets) out.set(JSON.stringify(t), matching(page.snapshot, t).length);
    return out;
  }

  /**
   * Hands an agent step (`act`) or an `if` condition (`condition`) to the
   * agent as a task with a one-step plan, and waits for it. Conditions are
   * read-only, so an interrupted one is simply evaluated again.
   */
  private async runAgent(st: RunState, ref: StepRef, text: string, vars: Record<string, unknown>, kind: 'act' | 'condition'): Promise<boolean> {
    const id = lastId(ref.stepPath);
    const latest = latestByStep(st.cps).get(stepKey(ref));
    let task: TaskRecord | undefined;
    // Resuming a paused run whose agent task is still paused: continue that task instead of starting another.
    if (latest?.state === 'intent' && st.run.agentTaskId) {
      task = await this.d.tasks.get(st.run.agentTaskId).catch(() => undefined);
      if (task && task.status === 'paused') task = await this.d.tasks.resume(task.id);
      else if (!task || TERMINAL_STATUSES.includes(task.status)) task = task && TERMINAL_STATUSES.includes(task.status) ? task : undefined;
    }
    if (!task) {
      if (!(await this.d.getSettings()).privacy.allowExternalModelText) {
        await this.pauseWith(st, ref.stepPath, `Step "${id}" needs the agent, which sends page content to your model provider. Allow it in Settings → Privacy, then resume.`);
      }
      this.checkBudget(st, id, false);
      await this.countStep(st);
      await this.commit(st, beginStep(st.run, st.cps, { ...ref, idempotent: kind === 'condition' }, this.now()));
      const plan: Plan =
        kind === 'act'
          ? { steps: [{ id: 's1', kind: 'subgoal', description: text }], revision: 1 }
          : { steps: [{ id: 'c', kind: 'condition', description: `Check whether: ${text}`, when: text, then: [] }], revision: 1 };
      const spec: TaskSpec = {
        goal: kind === 'act' ? text : `Decide whether: ${text}`,
        inputs: {},
        constraints: st.def.allowedDomains?.length ? [`Stay on these sites: ${st.def.allowedDomains.join(', ')}.`] : [],
        successCriteria: [],
      };
      const limits = this.remainingBudget(st);
      try {
        task = await this.d.tasks.startPrepared({
          instruction: text,
          spec,
          plan,
          variables: Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined)),
          ...(st.run.tabId !== undefined && { tabId: st.run.tabId }),
          workflowRunId: st.run.id,
          ...(st.def.allowedDomains?.length && { allowedDomains: st.def.allowedDomains }),
          ...(st.def.domainProfiles?.length && { domainProfiles: st.def.domainProfiles }),
          ...(limits && { workflowLimits: limits }),
          rowLabel: `Workflow "${st.def.name}", step ${id}`,
        });
      } catch (e) {
        // The task never started, so nothing happened.
        const msg = e instanceof Error ? e.message : String(e);
        await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: e instanceof AgentError ? e.code : 'INTERNAL', message: msg } }, this.now()));
        return this.pauseWith(st, ref.stepPath, `Step "${id}" could not start the agent: ${msg}`);
      }
      await this.save(st, (r) => {
        r.agentTaskId = task!.id;
        r.stats = { ...r.stats!, agentTasks: r.stats!.agentTasks + 1 };
        this.addLog(r, id, 'info', kind === 'act' ? 'The agent is working on this step (see the Agent tab).' : 'The agent is checking the condition (see the Agent tab).');
      });
    }

    const final = await this.waitForTask(st, task);
    if (final.status === 'paused' && !TERMINAL_STATUSES.includes(final.status)) {
      // The run was paused: the task is paused with it, and resuming the run resumes the task.
      await this.save(st, (r) => {
        r.status = 'paused';
        r.error = 'Paused by you. Press Resume to continue.';
        this.addLog(r, id, 'info', 'Paused by you (the agent task is paused too).');
      });
      throw new Interrupt();
    }
    if (typeof final.tabId === 'number' && final.tabId !== st.run.tabId) await this.save(st, (r) => (r.tabId = final.tabId));
    // The task has ended: its browser actions and page loads count towards the run's budget.
    const used = usageOf(st.run);
    st.run = { ...st.run, usage: { ...used, agentActions: used.agentActions + (final.stats?.actions ?? 0), pages: used.pages + (final.pageLoads ?? 0) } };
    if (final.status === 'failed' && !st.h.stop && usedUpLimits(final)) {
      // The agent stopped at the limits the run gave it: the budget is spent, so the run fails like an action step past it would.
      const why = final.error ?? "the workflow's budget is used up";
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: 'BUDGET_EXCEEDED', message: why } }, this.now()));
      throw new AgentError('BUDGET_EXCEEDED', `Step "${id}" stopped at the workflow's budget (${why}). It may have done part of its work; check the page. Publish a new version with a higher budget to allow more.`, false);
    }

    if (final.status === 'completed') {
      const result = kind === 'condition' ? final.variables[`__cond:c`] : undefined;
      if (kind === 'condition' && typeof result !== 'boolean') {
        await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: 'MODEL_ERROR', message: 'The agent finished without deciding the condition.' } }, this.now()));
        return this.pauseWith(st, ref.stepPath, `Condition "${id}" was not decided. Resume to ask again.`);
      }
      const remembered = Object.fromEntries(Object.entries(final.variables).filter(([k]) => !k.startsWith('__') && !Object.hasOwn(vars, k)));
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: true, output: kind === 'condition' ? { result, taskId: final.id } : { taskId: final.id, ...(final.summary && { summary: clipOutput(final.summary) }), ...(Object.keys(remembered).length && { remembered: clipOutput(remembered) }) } }, this.now()));
      await this.save(st, (r) => delete r.agentTaskId);
      return result === true;
    }

    // Stopped or failed.
    if (st.h.stop) {
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: 'STOPPED', message: 'Stopped by you.' } }, this.now()));
      await this.checkSignals(st);
    }
    const why = final.error ?? `the agent task ended as ${final.status}`;
    if (kind === 'condition') {
      await this.commit(st, finishStep(st.run, st.cps, ref, { ok: false, error: { code: final.status.toUpperCase(), message: why } }, this.now()));
      return this.pauseWith(st, ref.stepPath, `Condition "${id}" was not decided: ${why}. Resume to check it again.`);
    }
    await this.commit(
      st,
      finishUncertain(st.run, st.cps, ref, { code: final.status.toUpperCase(), message: why }, `Agent step "${id}" ended without completing (${why}). It may have done part of the work. Check the page, then mark it done, repeat it, or stop the run.`, this.now()),
    );
    await this.save(st, (r) => delete r.agentTaskId);
    throw new Interrupt();
  }

  /** Resolves when the task ends, or when it is paused because the run was paused. */
  private waitForTask(st: RunState, task: TaskRecord): Promise<TaskRecord> {
    const done = (t: TaskRecord) => TERMINAL_STATUSES.includes(t.status) || (t.status === 'paused' && (st.h.pause || st.h.stop));
    if (done(task)) return Promise.resolve(task);
    return new Promise<TaskRecord>((resolve) => {
      let askedUser = false;
      const check = (t: TaskRecord) => {
        if (t.id !== task.id) return;
        if (t.status === 'awaiting_user' && !askedUser) {
          askedUser = true;
          void this.save(st, (r) => this.addLog(r, lastId(st.run.cursor.stepPath), 'info', 'The agent needs you: answer it in the Agent tab.')).catch(() => undefined);
        }
        if (t.status === 'paused' && st.h.stop) void this.d.tasks.stop(t.id).catch(() => undefined);
        if (done(t)) {
          this.taskWaiters.delete(task.id);
          resolve(t);
        }
      };
      this.taskWaiters.set(task.id, check);
      // The task may have moved on between start and subscription.
      void this.d.tasks.get(task.id).then(check, () => undefined);
    });
  }
}

/** Actions that load a page, counted against a budget's maxPages. */
const PAGE_LOADS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'openTab', 'back', 'forward', 'reload']);
/** How long a step check waits for the page (PERF-12), and the pauses between reads. */
const CHECK_WAIT_MS = 5_000;
const CHECK_BACKOFF_MS = [100, 250, 500, 1_000] as const;

/** The run's budget usage; zero for runs saved before usage was recorded. */
export function usageOf(run: WorkflowRun): WorkflowRunUsage {
  return run.usage ?? { agentActions: 0, pages: 0, activeMs: 0 };
}

/** Whether an agent task used up the limits a workflow run gave it. */
function usedUpLimits(task: TaskRecord): boolean {
  const l = task.workflowLimits;
  if (!l) return false;
  if (l.maxActions !== undefined && (task.stats?.actions ?? 0) >= l.maxActions) return true;
  // A page load refused at the limit is logged as a refused result.
  return l.maxPages !== undefined && (task.pageLoads ?? 0) >= l.maxPages && task.log.some((e) => e.kind === 'result' && e.outcome?.errorCode === 'BUDGET_EXCEEDED');
}

/** Whether any step needs the model (agent steps and conditions). */
export function usesModel(steps: readonly WorkflowStep[]): boolean {
  return steps.some((s) => s.type === 'agent' || s.type === 'if' || (s.type === 'forEach' && usesModel(s.body)));
}

function conditionOutput(cp: WorkflowCheckpoint | undefined): boolean | undefined {
  if (!cp || cp.state !== 'completed') return undefined;
  const r = (cp.output as { result?: unknown } | undefined)?.result;
  return typeof r === 'boolean' ? r : undefined;
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Workflow-wide limits the panel shows. */
export const WORKFLOW_RUN_LIMITS = RUN_LIMITS;


/**
 * Runs a user journey (#349). There is no second execution engine: every step is a one-step workflow run
 * (WorkflowRunner), so intent, exactly-once and uncertainty rules are the engine's, and every action goes through the
 * controller the caller passes in, with its policy, approvals, verification and audit. This class adds what a journey
 * needs around that: the project scope before every action and reading, expected and forbidden page states, budgets,
 * a verified goal with a read-back, teardown, and the report.
 *
 * A click that worked is not a result. A step passes when its expected state was read from the page; the journey
 * passes when the goal was. What could not be settled is `uncertain`, what could not run is `untested`.
 */
import { AgentError, toActionError, type ActionResult, type ErrorCode, type PageInspection, type PageSnapshot, type TabInfo } from '../../shared/types/results';
import type { BrowserAction, ClickAction, ElementTarget } from '../../shared/types/actions';
import { newId } from '../../shared/util/id';
import { hostnameOf, isRestrictedUrl, normalizeNavigableUrl } from '../../shared/util/url';
import { safeLinkHref } from '../../browser/dom/pageInspection';
import { describeTarget, needsSnapshot } from '../../workflows/checks';
import { renderAction, renderChecks, renderText, withinDomains } from '../../workflows/inputs';
import type { StepCheck } from '../../workflows/types';
import { WorkflowRunner, type WorkflowTaskPort } from '../../workflows/WorkflowRunner';
import { MemoryWorkflowRunRepository } from '../../workflows/WorkflowRunRepository';
import type { WorkflowDefinitionRepository } from '../../workflows/WorkflowDefinitionRepository';
import type { QaOutcome, QaScope, QaScopeAction } from '../types';
import { clean, countBefore, describeJourneyCheck, describeNever, evaluate, firstNever, missingTargets, needsCanvas, needsText, type JourneyView } from './checks';
import { CHANGES_NOT_ALLOWED } from '../../projects/scope';
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';
import { toCheckResults, withChecks, type Reading, type StepDraft } from './results';
import { asStepChecks, compileStep, compileWorkflow, JOURNEY_LIMITS, mutates, neverAsAbsent, scopeActions, validateJourney } from './schema';
import type { CanvasReading } from './canvas';
import { openedDialog, refusedRequest, type PageProbe, type ProbeAsk } from './probe';
import type { JourneyStore } from './store';
import type { JourneyAttempt, JourneyCheck, JourneyDefinition, JourneyEvidence, JourneyPhase, JourneyRecord, JourneyReport, JourneyStep, JourneyStepReport, NeverCheck } from './types';

/** Further controller options of one run (such as its project run), handed on with every action and never looked at. */
export type ExecuteExtras = Readonly<Record<string, unknown>>;

export interface JourneyPorts {
  /** The project scope (#344). Without one nothing runs. */
  scope?: QaScope;
  /** The browser controller, called with initiator `workflow` so that approvals apply. */
  executeAction: (action: BrowserAction, options?: ExecuteExtras) => Promise<ActionResult>;
  getTab: (tabId: number) => Promise<TabInfo | undefined>;
  /** What the drawing areas of the page at this address show. Undefined when it cannot be read. */
  readCanvases?: (tabId: number, url: string) => Promise<CanvasReading | undefined>;
  /** Refused requests, open dialogs and closed menus of the page at this address. Undefined when it cannot be read. */
  probe?: (tabId: number, url: string, ask: Omit<ProbeAsk, 'origin'>) => Promise<PageProbe | undefined>;
  store: JourneyStore;
  /** Other work that holds the browser, as a short description. */
  otherWork?: () => string | undefined;
  /** Declines approvals that are waiting, when the journey is cancelled. */
  cancelApprovals?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface JourneyInput {
  /** Untrusted JSON; validated here. */
  definition: unknown;
  /** The site under test. Templates use it as `{{baseUrl}}`. */
  baseUrl: string;
  tabId: number;
  signal?: AbortSignal;
  /** Try to shorten the reproduction of a failed step by running the journey again. Only for a resettable journey. */
  minimize?: boolean;
  executeOptions?: ExecuteExtras;
}

type Ended = NonNullable<JourneyReport['metrics']['abandonedAt']>['reason'];
type StepResult = { report: JourneyStepReport; ended?: Ended };

/** What happened to a step's action, before looking at the page. */
type Acted =
  /** `gapMs`: the longest time between two quick clicks, if the page reported it. */
  | { kind: 'performed'; gapMs?: number | 'unknown' }
  /** `dispatched`: it reached the page, only its effect was not confirmed. Otherwise it may not have happened at all. */
  | { kind: 'maybe'; dispatched: boolean; code: string; why: string }
  | { kind: 'refused'; code: string; why: string }
  | { kind: 'not_performed'; code: string; why: string };

interface Ctx {
  def: JourneyDefinition;
  vars: Record<string, string>;
  baseUrl: string;
  host: string;
  tabId: number;
  signal?: AbortSignal;
  record: JourneyRecord;
  executeOptions?: ExecuteExtras;
  /** Scope answers needed for the action being run; readings need `observe`. */
  asks: QaScopeAction[];
  refusal?: string;
  t0: number;
  approvalMs: number;
  approvals: number;
  budgetMs: number;
  /** A step's action reached the page, or may have: only then is there something to clean up. */
  touched: boolean;
  /** Page where the read-back checks already held before editing or writing. */
  readBackAlreadyMetAt?: string;
  /** Page where we sampled form values before preparing the write. */
  readBackFormBaselineAt?: string;
  /** Teardown goes on after a cancel. */
  cleanup: boolean;
  /** Re-runs for a reproduction are not part of the record's steps. */
  rerun: boolean;
}

/** Refused before dispatch by policy, a person or a missing permission: the journey could not be tested further. */
const REFUSED: ReadonlySet<string> = new Set<ErrorCode>(['POLICY_BLOCKED', 'APPROVAL_REJECTED', 'APPROVAL_STALE', 'PERMISSION_REQUIRED', 'RESTRICTED_PAGE', 'CONSENT_REQUIRED']);
/** Proven not performed, and worth another try: the page may still be rendering. */
const RECOVERABLE: ReadonlySet<string> = new Set<ErrorCode>(['TARGET_NOT_FOUND', 'TARGET_NOT_INTERACTABLE', 'TARGET_OCCLUDED', 'STALE_REF', 'NAVIGATION_FAILED']);
/** The browser, not the site, was the problem. */
const NO_PAGE: ReadonlySet<string> = new Set<ErrorCode>(['TAB_NOT_FOUND', 'CONTENT_SCRIPT_UNAVAILABLE', 'INTERNAL', 'INVALID_ACTION', 'INVALID_STATE', 'BUDGET_EXCEEDED']);
/** These say nothing about whether the browser got the request; every other refusal or error comes before it was sent. */
const NOT_SENT = (code: string): boolean => !['TIMEOUT', 'NAVIGATION_FAILED', 'CONTENT_SCRIPT_UNAVAILABLE', 'INTERNAL'].includes(code);
const POLL_MS = [100, 250, 500, 1_000] as const;
const TEARDOWN_BUDGET_MS = 60_000;
const MAX_RERUNS = 12;
const MAX_TEXT = 100_000;

/** Journeys have no model steps, so the runner's task port only has to exist. */
const NO_TASKS: WorkflowTaskPort = {
  startPrepared: () => Promise.reject(new AgentError('INVALID_ACTION', 'A journey has no agent steps.')),
  get: () => Promise.reject(new AgentError('TASK_NOT_FOUND', 'No task.')),
  pause: () => Promise.reject(new AgentError('TASK_NOT_FOUND', 'No task.')),
  resume: () => Promise.reject(new AgentError('TASK_NOT_FOUND', 'No task.')),
  stop: () => Promise.reject(new AgentError('TASK_NOT_FOUND', 'No task.')),
  busy: () => false,
  onUpdate: () => () => undefined,
};

export class JourneyRunner {
  private active: string | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly p: JourneyPorts) {
    this.now = p.now ?? Date.now;
    this.sleep = p.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** What the agent and workflow runs should be told while a journey holds the browser. */
  activeLabel(): string | undefined {
    return this.active && `A QA journey is running (${this.active}). Wait for it or cancel it first.`;
  }

  /** Runs one journey to its report. Throws only when it cannot start: an invalid definition or address, or a busy browser. */
  async run(input: JourneyInput): Promise<JourneyReport> {
    const v = validateJourney(input.definition);
    if (!v.ok) throw new AgentError('INVALID_ACTION', `The journey is not valid. ${v.problems.map((x) => `${x.path}: ${x.message}`).join(' ')}`, false, { problems: v.problems });
    const baseUrl = checkBaseUrl(input.baseUrl);
    return this.exclusively(v.definition.id, async () => {
      const t = this.now();
      const id = newId('qaj_');
      const record: JourneyRecord = { id, schemaVersion: 1, status: 'running', definition: v.definition, baseUrl, tabId: input.tabId, startedAt: t, updatedAt: t, steps: [] };
      const ctx = this.context(record, { ...(input.signal && { signal: input.signal }), ...(input.executeOptions && { executeOptions: input.executeOptions }) });
      const onAbort = () => this.p.cancelApprovals?.();
      input.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await this.save(ctx);
        return await this.drive(ctx, input.minimize === true);
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
      }
    });
  }

  /**
   * After a worker start: runs that were interrupted are closed with a report and nothing is done in the browser. A
   * step that may change data and was in progress is uncertain, and is never performed again.
   */
  async recover(): Promise<JourneyReport[]> {
    if (this.active) throw new AgentError('INVALID_STATE', this.activeLabel()!, false);
    const out: JourneyReport[] = [];
    for (const record of await this.p.store.list()) {
      if (record.status !== 'running') continue;
      const cur = record.current;
      const ctx = this.context(record, {});
      // The journey itself was over (a report is saved before the re-runs): only the re-runs were lost.
      if (!record.report) {
        const step = cur && [...record.definition.steps, ...(record.definition.teardown ?? [])].find((s) => s.id === cur.stepId);
        const last = withChecks(record.definition.id, {
          ...this.lost(cur),
          id: cur?.stepId ?? 'start',
          phase: cur?.phase ?? 'start',
          title: step ? titleOf(step, ctx.vars) : (cur?.stepId ?? 'start'),
          outcome: cur?.mutates ? 'uncertain' : 'untested',
          actual: cur?.mutates ? 'interrupted while it was in progress: it may or may not have happened, and was not repeated' : 'interrupted',
          durationMs: Math.max(0, record.updatedAt - record.startedAt - record.steps.reduce((n, s) => n + s.durationMs, 0)),
          recoveries: 0,
        }, [], undefined, record.updatedAt);
        record.steps.push(last);
        record.report = this.report(ctx, { report: last, ended: 'interrupted' }, record.updatedAt - record.startedAt);
      }
      const acted = record.steps.some((s) => s.phase === 'steps');
      record.report.teardown = !record.definition.teardown
        ? { state: 'not_needed', message: 'The journey defines no teardown.', steps: [] }
        : acted
          ? { state: 'pending', message: 'Interrupted before the teardown was done. Run it with cleanUp.', steps: [] }
          : { state: 'not_needed', message: 'Nothing was done on the page.', steps: [] };
      record.report.checks = toCheckResults(record.report, this.now());
      record.status = 'ended';
      delete record.current;
      await this.save(ctx);
      out.push(record.report);
    }
    return out;
  }

  /** The teardown of an interrupted run, when a person asks for it. */
  async cleanUp(runId: string, executeOptions?: ExecuteExtras): Promise<JourneyReport> {
    const record = await this.p.store.get(runId);
    if (!record?.report || record.report.teardown.state !== 'pending') throw new AgentError('INVALID_STATE', 'This run has no teardown waiting.', false);
    return this.exclusively(record.definition.id, async () => {
      const ctx = this.context(record, { ...(executeOptions && { executeOptions }) });
      record.report!.teardown = await this.teardown(ctx);
      record.report!.checks = toCheckResults(record.report!, this.now());
      await this.save(ctx);
      return record.report!;
    });
  }

  /* ---------------- The journey ---------------- */

  private async exclusively<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const other = this.activeLabel() ?? this.p.otherWork?.();
    if (other) throw new AgentError('INVALID_STATE', other, false);
    this.active = label;
    try {
      return await fn();
    } finally {
      this.active = undefined;
    }
  }

  private context(record: JourneyRecord, extra: Pick<Partial<Ctx>, 'signal' | 'rerun' | 'vars' | 'executeOptions'>): Ctx {
    return {
      def: record.definition,
      vars: { ...record.definition.data, baseUrl: record.baseUrl, runId: record.id },
      baseUrl: record.baseUrl,
      host: hostnameOf(record.baseUrl)!,
      tabId: record.tabId,
      record,
      asks: [],
      t0: this.now(),
      approvalMs: 0,
      approvals: 0,
      budgetMs: record.definition.budgetMs,
      touched: false,
      cleanup: false,
      rerun: false,
      ...extra,
    };
  }

  private async drive(ctx: Ctx, minimize: boolean): Promise<JourneyReport> {
    let end: StepResult | undefined;
    let timeOnTask: number | undefined;
    let signature: string | undefined;
    try {
      end = await this.attempt(ctx, ctx.def.steps);
      if (end && minimize) signature = await this.signature(ctx, end.report);
      if (!end) {
        end = await this.goal(ctx);
        if (!end) timeOnTask = this.elapsed(ctx);
        if (!end) end = await this.readBack(ctx);
      }
    } catch (e) {
      end = this.crashed(ctx, e);
    }
    const report = this.report(ctx, end, timeOnTask ?? this.elapsed(ctx));
    // A journey that never acted cleans nothing up. In particular not after an unmet precondition, which may mean the wrong site.
    report.teardown = ctx.touched ? await this.teardown(ctx) : { state: 'not_needed', message: 'Nothing was done on the page.', steps: [] };
    report.endedAt = this.now();
    ctx.record.report = report;
    if (report.outcome === 'fail') {
      report.checks = toCheckResults(report, report.endedAt);
      await this.save(ctx);
      report.reproduction = await this.reproduce(ctx, end!.report, minimize, signature, report.teardown.state);
      report.endedAt = this.now();
    }
    report.checks = toCheckResults(report, report.endedAt);
    ctx.record.status = 'ended';
    delete ctx.record.current;
    // The report is worth more than its copy: a full disk must not lose it.
    await this.save(ctx).catch(() => undefined);
    return report;
  }

  /** The start page, the preconditions and the steps. Returns where it ended, or undefined when every step passed. */
  private async attempt(ctx: Ctx, steps: readonly JourneyStep[]): Promise<StepResult | undefined> {
    const opened = await this.step(ctx, 'start', { id: 'start', title: 'Open the start page', action: { type: 'navigate', url: ctx.def.start }, expect: [{ kind: 'url', host: ctx.host }] });
    if (opened.ended) return opened;
    const pre = ctx.def.preconditions;
    if (pre) {
      const r = await this.look(ctx, 'preconditions', 'preconditions', 'Preconditions', pre, JOURNEY_LIMITS.defaultStepBudgetMs);
      // Not the site's fault as far as anyone knows: the journey simply does not apply.
      if (r.ended === 'failed') {
        r.report.outcome = 'untested';
        r.report.checks[0]!.outcome = 'untested';
        r.ended = 'could_not_run';
      }
      if (r.ended) return r;
    }
    for (const s of steps) {
      const r = await this.step(ctx, 'steps', s);
      if (r.ended) return r;
    }
    return undefined;
  }

  private async goal(ctx: Ctx): Promise<StepResult | undefined> {
    const checks = ctx.def.goal.checks;
    if (!checks) {
      const report = withChecks(ctx.def.id, { id: 'goal', phase: 'goal', title: 'Goal', effect: 'read', idempotent: true, attempts: [], evidence: [], outcome: 'uncertain', expected: ctx.def.goal.description, actual: 'the journey defines no check for its goal, so a person has to judge it', durationMs: 0, recoveries: 0 }, [], undefined, this.now());
      await this.done(ctx, report);
      return { report, ended: 'uncertain' };
    }
    const r = await this.look(ctx, 'goal', 'goal', 'Goal', [...checks, ...(ctx.def.never ?? []).map(neverAsAbsent)], ctx.def.goal.budgetMs ?? JOURNEY_LIMITS.defaultStepBudgetMs);
    return r.ended ? r : undefined;
  }

  /** A fresh page load, or a second page, has to show the goal too: what the page said before may have been only on the screen. */
  private async readBack(ctx: Ctx): Promise<StepResult | undefined> {
    const rb = ctx.def.goal.readBack;
    if (!rb) return undefined;
    const expect = [...(rb.checks ?? ctx.def.goal.checks!), ...(ctx.def.never ?? []).map(neverAsAbsent)];
    const budgetMs = ctx.def.goal.budgetMs;
    const step: JourneyStep = rb.via === 'reload' ? { id: 'read-back', budgetMs, title: 'Reload the page and read the result again', action: { type: 'reload' }, expect } : { id: 'read-back', budgetMs, title: 'Read the result on a second page', action: { type: 'navigate', url: rb.via.url }, expect };
    const r = await this.step(ctx, 'read_back', step);
    return r.ended ? r : undefined;
  }

  /** Stops at the first step that does not work: the next one would act on a page nobody checked. */
  private async teardown(from: Ctx): Promise<JourneyReport['teardown']> {
    const list = from.def.teardown;
    if (!list) return { state: 'not_needed', message: 'The journey defines no teardown.', steps: [] };
    const ctx: Ctx = { ...from, cleanup: true, t0: this.now(), approvalMs: 0, budgetMs: TEARDOWN_BUDGET_MS };
    const steps: JourneyStepReport[] = [];
    try {
      for (const s of list) {
        const r = await this.step(ctx, 'teardown', s);
        steps.push(r.report);
        if (r.ended) return { state: r.ended === 'refused' ? 'refused' : 'failed', message: `Teardown stopped at "${r.report.title}": ${r.report.actual ?? r.report.outcome}. Test data may be left behind.`, steps };
      }
      return { state: 'done', message: `${steps.length} step(s) done.`, steps };
    } catch (e) {
      return { state: 'failed', message: `Teardown stopped: ${clean(toActionError(e).message)}. Test data may be left behind.`, steps };
    } finally {
      from.approvals = ctx.approvals;
    }
  }

  /** The trace of a step whose end was not seen. */
  private lost(cur: JourneyRecord['current']): Pick<StepDraft, 'effect' | 'idempotent' | 'attempts' | 'evidence'> {
    return { effect: cur?.mutates ? 'external' : 'read', idempotent: !cur?.mutates, attempts: cur ? [{ attempt: 1, startedAt: cur.startedAt, approvalWaitMs: 0, outcome: cur.mutates ? 'uncertain' : 'failed' }] : [], evidence: [] };
  }

  private crashed(ctx: Ctx, e: unknown): StepResult {
    const cur = ctx.record.current;
    const report = withChecks(ctx.def.id, { ...this.lost(cur), id: cur?.stepId ?? 'start', phase: cur?.phase ?? 'start', title: cur?.stepId ?? 'start', outcome: cur?.mutates ? 'uncertain' : 'untested', actual: clean(toActionError(e).message), durationMs: 0, recoveries: 0 }, [], undefined, this.now());
    ctx.record.steps.push(report);
    return { report, ended: cur?.mutates ? 'uncertain' : 'could_not_run' };
  }

  /* ---------------- One step ---------------- */

  private async step(ctx: Ctx, phase: JourneyPhase, step: JourneyStep): Promise<StepResult> {
    delete ctx.refusal;
    const from = this.elapsed(ctx);
    const title = titleOf(step, ctx.vars);
    let recoveries = 0;
    let observed: JourneyStepReport['observed'];
    let dialog: JourneyStepReport['dialog'];
    let expect: JourneyCheck[] = [];
    /** The last reading after the action. */
    let reading: Reading | undefined;
    const attempts: JourneyAttempt[] = [];
    const evidence: JourneyEvidence[] = [];
    const changing = mutates(step);
    const finish = async (outcome: QaOutcome, ended?: Ended, detail: { expected?: string; actual?: string } = {}): Promise<StepResult> => {
      if (reading) evidence.push({ kind: 'page_state', attempt: attempts.length, observedAt: reading.at, summary: outcome === 'pass' && expect.length ? expect.map(describeJourneyCheck).join('; ') : clean(detail.actual ?? 'the page was read') });
      const draft: StepDraft = {
        id: step.id,
        phase,
        title,
        effect: changing ? 'external' : PAGE_LOADS.has(step.action.type) || step.action.type === 'scroll' ? 'read' : 'local',
        idempotent: compileStep(step).idempotent,
        attempts,
        evidence,
        outcome,
        ...(detail.expected !== undefined && { expected: clean(detail.expected) }),
        ...(detail.actual !== undefined && { actual: clean(detail.actual) }),
        durationMs: this.elapsed(ctx) - from,
        recoveries,
        ...(step.covers && { covers: step.covers }),
        ...(dialog && { dialog }),
        ...(observed && { observed }),
      };
      const report = withChecks(ctx.def.id, draft, expect, reading, this.now());
      await this.done(ctx, report);
      return ended ? { report, ended } : { report };
    };

    if (this.cancelled(ctx)) return finish('untested', 'cancelled', { actual: 'cancelled before this step' });
    const left = ctx.budgetMs - from;
    const own = step.budgetMs ?? JOURNEY_LIMITS.defaultStepBudgetMs;
    if (left <= 0) return finish('fail', 'failed', { expected: `the journey takes at most ${ctx.budgetMs} ms`, actual: `${from} ms were used before this step` });
    const budget = Math.min(own, left);
    const slow = (ms: number) => ({ expected: `the expected state within ${budget} ms${budget < own ? ' (what was left of the journey budget)' : ''}`, actual: `it took ${ms} ms` });

    let action: BrowserAction;
    let during: JourneyCheck[];
    try {
      action = { ...renderAction(step.action, ctx.vars) };
      expect = this.render(ctx, step.expect ?? []);
      during = this.render(ctx, step.during ?? []);
    } catch (e) {
      return finish('untested', 'could_not_run', { actual: toActionError(e).message });
    }
    const never = phase === 'teardown' ? [] : (ctx.def.never ?? []).map((c) => this.render(ctx, [c as JourneyCheck])[0] as NeverCheck);
    if (during.length) observed = during.map((c) => ({ expected: describeJourneyCheck(c), seen: false }));
    if (PAGE_LOADS.has(action.type)) action.timeoutMs ??= budget;

    // The reading before the action: counts for `added`, and whether the expected state was there already.
    let before = new Map<string, number>();
    let already = false;
    if (expect.length && !PAGE_LOADS.has(action.type)) {
      const view = await this.read(ctx, expect);
      if (ctx.refusal) return finish('untested', 'refused', { actual: ctx.refusal });
      before = countBefore(expect, view);
      already = evaluate(expect, view, before).state === 'met';
    }

    if (phase === 'steps') {
      await this.captureReadBackBaseline(ctx, changing);
      if (ctx.refusal) return finish('untested', 'refused', { actual: ctx.refusal });
    }

    const looks = phase === 'steps' && ACTS.has(action.type);
    const start = looks ? await this.probe(ctx) : undefined;

    // Saved before the action, so an interruption leaves its trace.
    ctx.record.current = { phase, stepId: step.id, mutates: changing, startedAt: this.now() };
    await this.save(ctx);
    ctx.asks = scopeActions(step);
    const compiled = compileStep({ ...step, action });
    const runner = this.engine(ctx);
    const runId = newId('wfr_');
    const attempt = async (go: () => Promise<unknown>, clicks: () => Promise<Acted>): Promise<Acted> => {
      const startedAt = this.now();
      const waited = ctx.approvalMs;
      const a = quick ? await clicks() : await this.act(runner, runId, go);
      const outcome = a.kind === 'performed' || (a.kind === 'maybe' && a.dispatched) ? 'done' : a.kind === 'maybe' ? 'uncertain' : NOT_SENT(a.code) ? 'not_performed' : 'failed';
      attempts.push({ attempt: attempts.length + 1, startedAt, endedAt: this.now(), approvalWaitMs: ctx.approvalMs - waited, outcome, ...(a.kind !== 'performed' && { errorCode: a.code }) });
      evidence.push({ kind: 'action_result', attempt: attempts.length, observedAt: this.now(), summary: clean(a.kind !== 'performed' ? a.why : a.gapMs === undefined ? 'the browser confirmed the action' : `the browser did ${quick!.length + 1} clicks${a.gapMs === 'unknown' ? '' : `, at most ${a.gapMs} ms apart`}`) });
      return a;
    };
    const quick = step.quickAfter;
    /** A quick click was done, so the sequence is not started again. */
    let begun = false;
    const clicks = () => this.quickClicks(ctx, [...quick!.map((t) => (renderAction({ type: 'click', target: t }, ctx.vars) as ClickAction).target), (action as ClickAction).target], () => (begun = true));
    let acted = await attempt(() => runner.startRow({ id: runId, jobId: ctx.record.id, definition: compileWorkflow(step.id, [compiled], [ctx.host]), inputs: {}, tabId: ctx.tabId }), clicks);
    const max = step.maxRecoveries ?? JOURNEY_LIMITS.defaultRecoveries;
    while (acted.kind === 'not_performed' && !begun && RECOVERABLE.has(acted.code) && recoveries < max && this.elapsed(ctx) - from < budget && !this.cancelled(ctx)) {
      await this.sleep(POLL_MS[Math.min(recoveries + 1, POLL_MS.length - 1)]!);
      recoveries++;
      // The engine refuses to resume anything that may have happened, so this can only repeat what was not done.
      acted = await attempt(() => runner.resume(runId), clicks);
    }

    if (acted.kind === 'refused') {
      const why = ctx.refusal ?? acted.why;
      // Never decided here: the project and the policy judge the control, not what the journey says about it.
      const hint = step.effect === 'view' && why.includes(CHANGES_NOT_ALLOWED) ? ' The step says "view", but this control may change data, for example because it submits a form. Declare "mutates".' : '';
      return finish('untested', 'refused', { actual: `${why}${hint}` });
    }
    if (acted.kind === 'not_performed') {
      if (this.cancelled(ctx)) return finish('untested', 'cancelled', { actual: 'cancelled; the action was not performed' });
      if (NO_PAGE.has(acted.code)) return finish('untested', 'could_not_run', { actual: acted.why });
      if (acted.code === 'AMBIGUOUS_TARGET') return finish('uncertain', 'uncertain', { expected: `one control for: ${title}`, actual: acted.why });
      if (acted.code === 'TIMEOUT') return finish('fail', 'failed', slow(this.elapsed(ctx) - from));
      const closed = 'target' in action && action.target ? await this.closedPart(ctx, [action.target]) : undefined;
      if (closed) return finish('uncertain', 'uncertain', { expected: `this can be done: ${title}`, actual: closed });
      return finish('fail', 'failed', { expected: `this can be done: ${title}`, actual: acted.why });
    }
    if (phase === 'read_back' && acted.kind === 'maybe') {
      return finish('uncertain', 'uncertain', {
        expected: 'a confirmed fresh page load for read-back',
        actual: `the browser could not confirm the load (${acted.why})`,
      });
    }

    // From here the action was performed, or may have been: only the page can tell.
    if (phase === 'steps') ctx.touched = true;
    // A history step that did not start is a plain failure. Any other action nobody can account for stays open.
    const unsettled = acted.kind === 'maybe' && !acted.dispatched && !PAGE_LOADS.has(action.type);
    const mayHave = 'it may or may not have happened, and was not repeated';
    if (!expect.length && acted.kind === 'maybe') {
      return acted.dispatched ? finish('fail', 'failed', { expected: `this takes effect: ${title}`, actual: acted.why }) : finish('uncertain', 'uncertain', { actual: `${mayHave} (${acted.why})` });
    }
    if (!expect.length && !never.length) return finish('pass');
    const holdMs = step.holdMs ?? (quick ? JOURNEY_LIMITS.defaultHoldMs : 0);
    /** Since when the expected state has shown without a break. */
    let since: number | undefined;
    let lost = false;
    for (let i = 0; ; i++) {
      const spent = this.elapsed(ctx) - from;
      const view = await this.read(ctx, [...expect, ...during, ...(never as JourneyCheck[])]);
      if (!ctx.refusal) reading = { at: this.now(), view, before };
      if (ctx.refusal) return finish(unsettled ? 'uncertain' : 'untested', unsettled ? 'uncertain' : 'refused', { actual: unsettled ? `${mayHave}; ${ctx.refusal}` : ctx.refusal });
      const hit = firstNever(never, view);
      if (hit) return finish('fail', 'failed', { expected: `never: ${describeNever(hit)}`, actual: `after this step, ${describeNever(hit)}` });
      during.forEach((c, n) => {
        if (evaluate([c], view, before).state === 'met') observed![n]!.seen = true;
      });
      const v = evaluate(expect, view, before);
      if (v.state === 'met') {
        since ??= spent;
        if (since > budget) return finish('fail', 'failed', slow(since));
        if (spent - since < holdMs) {
          if (this.cancelled(ctx)) return finish('untested', 'cancelled', { actual: 'cancelled before it was clear that the result stays' });
          await this.sleep(Math.min(POLL_MS[1], holdMs - (spent - since)));
          continue;
        }
        // The page looks right, but it did before too: that says nothing about an action nobody saw take effect.
        if (acted.kind === 'maybe' && already) return finish('uncertain', 'uncertain', { expected: expect.map(describeJourneyCheck).join('; '), actual: `the page showed this before the step too, and the step's own effect was not confirmed (${acted.why})` });
        const { gapMs } = acted.kind === 'performed' ? acted : {};
        if (gapMs !== undefined && !(typeof gapMs === 'number' && gapMs <= JOURNEY_LIMITS.quickGapMs)) {
          return finish('uncertain', 'uncertain', { expected: `clicks at most ${JOURNEY_LIMITS.quickGapMs} ms apart`, actual: `the right result showed, but the clicks were ${gapMs === 'unknown' ? 'at unknown times' : `${gapMs} ms apart`}, so this does not show how the page handles quick clicks` });
        }
        if (looks) {
          // The browser reports an answer that the page does not read a moment late.
          if (changing && start) await this.sleep(REPORT_MS);
          let now = await this.probe(ctx, start);
          let opened = openedDialog(start, now);
          if (opened && !opened.focused) {
            // Some pages move the focus after an animation.
            await this.sleep(DIALOG_MS);
            now = (await this.probe(ctx, start)) ?? now;
            opened = openedDialog(start, now);
          }
          if (opened) dialog = { name: clean(opened.name), focused: opened.focused };
          // A step that shows how errors are handled is refused on purpose.
          const no = changing && !step.covers?.some((c) => c === 'validation_error' || c === 'denied') ? refusedRequest(start, now) : undefined;
          const expected = 'the site accepts what the page says it did';
          if (no?.certain) return finish('fail', 'failed', { expected, actual: no.text });
          // The rest of the journey can still be tested; the report ends as uncertain.
          if (no) return finish('uncertain', undefined, { expected, actual: no.text });
        }
        if (phase === 'read_back' && ctx.readBackAlreadyMetAt && view.url === ctx.readBackAlreadyMetAt) {
          return finish('uncertain', 'uncertain', {
            expected: 'the read-back independently establishes the result of the action',
            actual: ctx.readBackFormBaselineAt === view.url
              ? 'the read-back checks already held before editing this page; they do not prove that the claimed change was stored'
              : 'the read-back checks already held before the last possible write on this page; they do not prove that the claimed change was stored',
          });
        }
        return finish('pass');
      }
      if (since !== undefined) lost = true;
      since = undefined;
      const detail = { expected: v.expected, actual: lost ? `${v.actual}; the expected state had shown before, but did not stay` : v.actual };
      const over = spent >= budget;
      const gone = v.state === 'unknown' && !(await this.p.getTab(ctx.tabId).catch(() => undefined));
      if (this.cancelled(ctx) && !over && !gone) return finish(changing ? 'uncertain' : 'untested', 'cancelled', { ...detail, actual: `${v.actual}; cancelled before the result was seen` });
      if (over || gone) {
        if (unsettled) return finish('uncertain', 'uncertain', { ...detail, actual: `${v.actual}; ${mayHave} (${(acted as { why: string }).why})` });
        if (gone) return finish(changing ? 'uncertain' : 'untested', changing ? 'uncertain' : 'could_not_run', { ...detail, actual: 'the tab is gone, so the result could not be read' });
        const closed = v.state === 'unmet' ? await this.closedState(ctx, expect, view, before) : undefined;
        if (closed) return finish('uncertain', 'uncertain', { ...detail, actual: closed });
        return v.state === 'unknown' ? finish('uncertain', 'uncertain', detail) : finish('fail', 'failed', detail);
      }
      await this.sleep(Math.min(POLL_MS[Math.min(i, POLL_MS.length - 1)]!, Math.max(1, budget - spent)));
    }
  }

  /** Waits for a state without acting (preconditions, goal). */
  private async look(ctx: Ctx, phase: JourneyPhase, id: string, title: string, raw: JourneyCheck[], ownMs: number): Promise<StepResult> {
    const from = this.elapsed(ctx);
    const checks = this.render(ctx, raw);
    const budget = Math.min(ownMs, Math.max(0, ctx.budgetMs - from));
    const startedAt = this.now();
    let reading: Reading | undefined;
    const finish = async (outcome: QaOutcome, ended?: Ended, detail: { expected?: string; actual?: string } = {}): Promise<StepResult> => {
      const report = withChecks(
        ctx.def.id,
        {
          id,
          phase,
          title,
          effect: 'read',
          idempotent: true,
          outcome,
          ...detail,
          attempts: [{ attempt: 1, startedAt, endedAt: this.now(), approvalWaitMs: 0, outcome: reading ? 'done' : 'not_performed' }],
          evidence: reading ? [{ kind: 'page_state', attempt: 1, observedAt: reading.at, summary: detail.actual ?? checks.map(describeJourneyCheck).join('; ') }] : [],
          durationMs: this.elapsed(ctx) - from,
          recoveries: 0,
        },
        checks,
        reading,
        this.now(),
      );
      await this.done(ctx, report);
      return ended ? { report, ended } : { report };
    };
    for (let i = 0; ; i++) {
      const spent = this.elapsed(ctx) - from;
      const view = await this.read(ctx, checks);
      if (ctx.refusal) return finish('untested', 'refused', { actual: ctx.refusal });
      reading = { at: this.now(), view, before: new Map() };
      const v = evaluate(checks, view);
      if (v.state === 'met') return finish('pass');
      const detail = { expected: v.expected, actual: v.actual };
      if (this.cancelled(ctx)) return finish('untested', 'cancelled', detail);
      if (spent >= budget) {
        const closed = v.state === 'unmet' ? await this.closedState(ctx, checks, view, new Map()) : undefined;
        if (closed) return finish('uncertain', 'uncertain', { ...detail, actual: closed });
        return v.state === 'unknown' ? finish('uncertain', 'uncertain', detail) : finish('fail', 'failed', detail);
      }
      await this.sleep(Math.min(POLL_MS[Math.min(i, POLL_MS.length - 1)]!, Math.max(1, budget - spent)));
    }
  }

  /**
   * Clicks one control after the other without waiting for the page. Every click asks the scope, the policy and, where
   * needed, the owner like any other. None of them changes data, so nothing is lost when the sequence breaks off.
   */
  private async quickClicks(ctx: Ctx, targets: readonly ElementTarget[], begun: () => void): Promise<Acted> {
    const times: (number | undefined)[] = [];
    for (const target of targets) {
      const url = (await this.p.getTab(ctx.tabId).catch(() => undefined))?.url;
      if (url && !withinDomains(url, [ctx.host])) return { kind: 'refused', code: 'POLICY_BLOCKED', why: 'the tab shows another site' };
      const r = await this.guarded(ctx, { type: 'click', target, noWait: true, tabId: ctx.tabId }, ctx.asks);
      if (!r.success) {
        const code = r.error?.code ?? 'INTERNAL';
        const why = r.error?.message ?? 'the click failed';
        return REFUSED.has(code) ? { kind: 'refused', code, why } : NOT_SENT(code) ? { kind: 'not_performed', code, why } : { kind: 'maybe', dispatched: false, code, why };
      }
      begun();
      const at = (r.result as { at?: unknown } | undefined)?.at;
      times.push(typeof at === 'number' ? at : undefined);
    }
    const gaps = times.slice(1).map((t, i) => (t === undefined || times[i] === undefined ? NaN : t - times[i]!));
    const gap = Math.max(...gaps);
    return { kind: 'performed', gapMs: gap >= 0 ? Math.round(gap) : 'unknown' };
  }

  /** Runs the one-step workflow and reads from its checkpoints what became of the action. */
  private async act(runner: WorkflowRunner, runId: string, go: () => Promise<unknown>): Promise<Acted> {
    try {
      await go();
    } catch (e) {
      const err = toActionError(e);
      return { kind: 'not_performed', code: err.code, why: err.message };
    }
    await runner.idle(runId);
    const { run, checkpoints } = await runner.get(runId);
    const last = checkpoints.at(-1);
    if (last?.state === 'completed') return { kind: 'performed' };
    const code = last?.error?.code ?? 'POLICY_BLOCKED';
    const why = last?.error?.message.replace(/^[A-Z_]+: /, '') ?? run.error ?? 'the step did not start';
    if (last?.state === 'uncertain') return { kind: 'maybe', dispatched: code === 'UNVERIFIED', code, why };
    if (code === 'UNVERIFIED') return { kind: 'maybe', dispatched: true, code, why };
    return REFUSED.has(code) ? { kind: 'refused', code, why } : { kind: 'not_performed', code, why };
  }

  private engine(ctx: Ctx): WorkflowRunner {
    return new WorkflowRunner({
      definitions: { get: async () => undefined } as unknown as WorkflowDefinitionRepository,
      runs: new MemoryWorkflowRunRepository(),
      executeAction: (a) => this.guarded(ctx, a, ctx.asks),
      tasks: NO_TASKS,
      getSettings: () => Promise.reject(new AgentError('INTERNAL', 'Not used by journeys.')),
      getTab: this.p.getTab,
      emit: () => undefined,
      now: this.now,
      sleep: this.sleep,
    });
  }

  /** Asks the scope. No scope, no answer or an error is a refusal, kept in `ctx.refusal`. */
  private async refused(ctx: Ctx, url: string, asks: readonly QaScopeAction[]): Promise<boolean> {
    for (const ask of asks) {
      let answer: Awaited<ReturnType<QaScope['check']>>;
      try {
        answer = this.p.scope ? await this.p.scope.check({ url, action: ask }) : { ok: false, code: 'NO_SCOPE', reason: 'no project scope was given, so nothing runs' };
      } catch (e) {
        answer = { ok: false, code: 'SCOPE_ERROR', reason: `the scope could not be checked: ${toActionError(e).message}` };
      }
      if (!answer.ok) {
        ctx.refusal = clean(`the project scope refuses to ${ask} here (${answer.code}): ${answer.reason}`);
        return true;
      }
    }
    return false;
  }

  /** The only way to act in the browser: the scope first. */
  private async guarded(ctx: Ctx, action: BrowserAction, asks: readonly QaScopeAction[]): Promise<ActionResult> {
    const no = (code: ErrorCode, message: string): ActionResult => ({ success: false, action, verification: { status: 'not_applicable', evidence: [] }, error: { code, message, retryable: false }, timestamp: this.now(), durationMs: 0 });
    const url = action.type === 'navigate' ? action.url : (await this.p.getTab(ctx.tabId).catch(() => undefined))?.url;
    if (!url) return no('TAB_NOT_FOUND', 'The tab of this journey is gone.');
    if (await this.refused(ctx, url, asks)) return no('POLICY_BLOCKED', ctx.refusal!);
    try {
      const r = await (ctx.executeOptions ? this.p.executeAction(action, ctx.executeOptions) : this.p.executeAction(action));
      ctx.approvalMs += r.approvalWaitMs ?? 0;
      if (r.approved || r.error?.code === 'APPROVAL_REJECTED') ctx.approvals++;
      return r;
    } catch (e) {
      // Contact was lost while it ran. INTERNAL proves nothing about the action, so the engine holds it as uncertain.
      return no('INTERNAL', `contact with the browser was lost: ${toActionError(e).message}`);
    }
  }

  /** Read only the current page. The draft already agrees with a form check just before Save, so sample before editing. */
  private async captureReadBackBaseline(ctx: Ctx, changing: boolean): Promise<void> {
    const rb = ctx.def.goal.readBack;
    const expected = rb && (rb.checks ?? ctx.def.goal.checks);
    if (!rb || !expected?.length) return;
    const readsFormValues = expected.some((c) => c.kind === 'element' && c.value !== undefined);
    if (!readsFormValues && !changing) return;
    if (!readsFormValues) delete ctx.readBackAlreadyMetAt;

    const tab = await this.p.getTab(ctx.tabId).catch(() => undefined);
    const destination = rb.via === 'reload' ? tab?.url : new URL(renderText(rb.via.url, ctx.vars)).href;
    if (!tab?.url || tab.url !== destination || (readsFormValues && ctx.readBackFormBaselineAt === tab.url)) return;
    const checks = this.render(ctx, expected);
    const view = await this.read(ctx, checks);
    if (readsFormValues) ctx.readBackFormBaselineAt = tab.url;
    if (view.url === tab.url && evaluate(checks, view).state === 'met') ctx.readBackAlreadyMetAt = tab.url;
    else delete ctx.readBackAlreadyMetAt;
  }

  /** One reading of the page, with only the parts the checks need. Sets `ctx.refusal` when the scope says no. */
  private async read(ctx: Ctx, checks: readonly JourneyCheck[]): Promise<JourneyView> {
    delete ctx.refusal;
    const tab = await this.p.getTab(ctx.tabId).catch(() => undefined);
    if (!tab) return {};
    const view: JourneyView = { url: tab.url, title: tab.title };
    if (needsSnapshot(asStepChecks(checks))) {
      const r = await this.guarded(ctx, { type: 'snapshot', tabId: ctx.tabId }, ['observe']);
      if (r.success) {
        view.snapshot = r.result as PageSnapshot;
        if (view.snapshot?.url && view.snapshot.url !== tab.url) return {};
      }
    }
    if (!ctx.refusal && needsText(checks)) {
      const r = await this.guarded(ctx, { type: 'inspectPage', include: ['text'], maxTextLength: MAX_TEXT, tabId: ctx.tabId }, ['observe']);
      const page = r.success ? (r.result as PageInspection) : undefined;
      if (page?.url && page.url !== (safeLinkHref(tab.url, tab.url) ?? tab.url)) return {};
      if (page?.text !== undefined) Object.assign(view, { text: page.text, textTruncated: page.textTruncated === true });
    }
    if (!ctx.refusal && needsCanvas(checks) && this.p.readCanvases && !(await this.refused(ctx, tab.url, ['observe']))) {
      const canvas = await this.p.readCanvases(ctx.tabId, tab.url).catch(() => undefined);
      if (canvas) view.canvas = canvas;
    }
    return view;
  }

  /** Asks the page, if the scope allows reading. Nothing depends on an answer: without one nothing is claimed. */
  private async probe(ctx: Ctx, from?: PageProbe, missing?: ElementTarget[]): Promise<PageProbe | undefined> {
    if (!this.p.probe) return undefined;
    const tab = await this.p.getTab(ctx.tabId).catch(() => undefined);
    if (!tab?.url || !withinDomains(tab.url, [ctx.host])) return undefined;
    const kept = ctx.refusal;
    const no = await this.refused(ctx, tab.url, ['observe']);
    if (kept === undefined) delete ctx.refusal;
    else ctx.refusal = kept;
    if (no) return undefined;
    const names = missing?.map(({ role, name, text, label }) => ({ ...(role && { role }), ...(name && { name }), ...(text && { text }), ...(label && { label }) }));
    return this.p.probe(ctx.tabId, tab.url, { ...(from && { since: from.mark }), ...(names && { missing: names }) }).catch(() => undefined);
  }

  /** Why controls are not there: they are in a menu that the journey did not open. Undefined unless that is so for all of them. */
  private async closedPart(ctx: Ctx, targets: ElementTarget[]): Promise<string | undefined> {
    const closed = targets.length ? (await this.probe(ctx, undefined, targets))?.closed : undefined;
    if (!closed?.length || closed.some((c) => c === null)) return undefined;
    return `it is on the page, but inside "${closed[0]}", which is closed in a window of this size or state; add a step that opens it first`;
  }

  /** The same for an expected state. Whatever else is wrong with the page counts first. */
  private async closedState(ctx: Ctx, checks: readonly JourneyCheck[], view: JourneyView, before: ReadonlyMap<string, number>): Promise<string | undefined> {
    const missing = missingTargets(checks, view);
    const others = checks.filter((c) => !(c.kind === 'element' && missing.includes(c.target)));
    return missing.length && evaluate(others, view, before).state !== 'unmet' ? this.closedPart(ctx, missing) : undefined;
  }

  /* ---------------- Reproduction ---------------- */

  /**
   * The steps up to the failure; shorter when re-running proves that it still happens without some of them. Only for a
   * failed step: a goal that is not reached without a step may just need that step, so nothing could be concluded.
   */
  private async reproduce(ctx: Ctx, failed: JourneyStepReport, minimize: boolean, signature: string | undefined, teardown: JourneyReport['teardown']['state']): Promise<JourneyReport['reproduction']> {
    const at = failed.phase === 'steps' ? ctx.def.steps.findIndex((s) => s.id === failed.id) : -1;
    const prefix = failed.phase === 'start' ? [] : failed.phase === 'steps' ? ctx.def.steps.slice(0, at + 1) : ctx.def.steps;
    const tail = failed.phase === 'read_back' ? [{ id: 'read-back', title: failed.title }] : [];
    let reruns = 0;
    const out = (steps: readonly JourneyStep[], minimized: boolean, note: string): JourneyReport['reproduction'] => ({
      stepIds: ['start', ...steps.map((s) => s.id), ...tail.map((s) => s.id)],
      steps: [clean(`Open ${renderText(ctx.def.start, ctx.vars)}`), ...steps.map((s) => clean(titleOf(s, ctx.vars))), ...tail.map((s) => s.title)],
      minimized,
      note,
      reruns,
    });
    const whole = (why: string) => out(prefix, false, `Not minimized: ${why}. These are all steps up to the failure.`);
    if (failed.phase === 'start' || at === 0) return out(prefix, true, 'Nothing comes before the failing step, so there is nothing to leave out.');
    if (!minimize) return whole('it was not asked for');
    if (at < 0) return whole('only a failed step can be shortened; leaving out a step could itself be why the goal is not reached');
    if (!ctx.def.resettable) return whole('the journey is not marked as resettable');
    if (teardown !== 'done') return whole('the teardown did not restore the start state');
    if (ctx.approvals) return whole('the journey needs approvals, and re-running would ask for them again');
    if (signature === undefined) return whole('the page at the failure could not be read');

    /** Set when no further re-run may start. */
    let stop: string | undefined;
    /** Whether the same failure appears with only these steps. */
    const fails = async (steps: readonly JourneyStep[]): Promise<boolean> => {
      reruns++;
      const again = this.context(ctx.record, { rerun: true, ...(ctx.executeOptions && { executeOptions: ctx.executeOptions }), ...(ctx.signal && { signal: ctx.signal }), vars: { ...ctx.vars, runId: `${ctx.vars.runId}r${reruns}` } });
      const end = await this.attempt(again, steps);
      const same = end?.report.outcome === 'fail' && (await this.signature(again, end.report)) === signature;
      if (again.touched && (await this.teardown(again)).state !== 'done') stop = 'the test data could not be reset after a re-run';
      else if (again.approvals) stop = 'a re-run asked for an approval';
      else if (this.cancelled(ctx)) stop = 'cancelled';
      return same;
    };
    try {
      const first = await fails(prefix);
      if (stop) return whole(stop);
      if (!first) return whole('the failure did not appear again in the same way on a re-run, so it may be intermittent');
      let keep = prefix;
      for (let i = at - 1; i >= 0; i--) {
        if (reruns >= MAX_RERUNS) stop = `the limit of ${MAX_RERUNS} re-runs was reached`;
        if (stop) return out(keep, false, `Only partly shortened: ${stop}. The listed steps do reproduce the failure.`);
        const without = keep.filter((s) => s !== prefix[i]);
        if ((await fails(without)) && !stop) keep = without;
      }
      if (stop) return out(keep, false, `Only partly shortened: ${stop}. The listed steps do reproduce the failure.`);
      return out(keep, true, 'Every listed step was needed: without any one of them the same failure on the same page state did not appear.');
    } catch (e) {
      return whole(`a re-run stopped (${clean(toActionError(e).message)})`);
    }
  }

  /** What has to be the same for two failures to count as one: the step, what was missing, and what the page showed. */
  private async signature(ctx: Ctx, r: JourneyStepReport): Promise<string | undefined> {
    const view = await this.read(ctx, [{ kind: 'text', contains: '-' }]);
    if (view.text === undefined) return undefined;
    return [r.phase, r.id, r.expected, r.actual, view.url, view.text.replace(/\s+/g, ' ')].join('\n').split(ctx.vars.runId!).join('<run>');
  }

  /* ---------------- Record and report ---------------- */

  private render<T extends JourneyCheck>(ctx: Ctx, checks: readonly T[]): T[] {
    return renderChecks(checks as unknown as StepCheck[], ctx.vars) as unknown as T[];
  }

  private elapsed(ctx: Ctx): number {
    return this.now() - ctx.t0 - ctx.approvalMs;
  }

  private cancelled(ctx: Ctx): boolean {
    return !ctx.cleanup && ctx.signal?.aborted === true;
  }

  private async done(ctx: Ctx, report: JourneyStepReport): Promise<void> {
    if (!ctx.rerun && report.phase !== 'teardown') ctx.record.steps.push(report);
    delete ctx.record.current;
    await this.save(ctx);
  }

  private async save(ctx: Ctx): Promise<void> {
    ctx.record.updatedAt = this.now();
    await this.p.store.put(ctx.record);
  }

  private report(ctx: Ctx, end: StepResult | undefined, timeOnTaskMs: number): JourneyReport {
    const { def, record } = ctx;
    // A step can leave a doubt without ending the journey.
    const at = end?.report ?? record.steps.find((s) => s.outcome === 'uncertain');
    const outcome: QaOutcome = at?.outcome ?? 'pass';
    const position = at?.phase === 'steps' ? def.steps.findIndex((s) => s.id === at.id) + 1 : 0;
    const where = at && (at.phase === 'steps' ? `step ${position}, "${at.title}"` : `"${at.title}"`);
    const detail = at && [at.expected && `expected ${at.expected}`, at.actual && `found: ${at.actual}`].filter(Boolean).join('; ');
    const summary =
      outcome === 'pass'
        ? def.goal.readBack
          ? 'The goal was seen on the page and again in an independent read-back.'
          : 'The goal was seen on the page. The journey changes no data, so there was nothing to read back.'
        : `${outcome === 'fail' ? 'Failed' : outcome === 'uncertain' ? 'Could not be decided' : 'Not tested to the end'} at ${where}: ${detail}.`;
    return {
      format: 'browser-agent-qa-journey',
      formatVersion: 1,
      runId: record.id,
      journeyId: def.id,
      journeyVersion: def.version,
      ...(def.role && { role: def.role }),
      baseUrl: record.baseUrl,
      goal: def.goal.description,
      outcome,
      summary,
      ...(at && { failed: { phase: at.phase, stepId: at.id, ...(position && { position }), title: at.title, ...(at.expected !== undefined && { expected: at.expected }), ...(at.actual !== undefined && { actual: at.actual }) } }),
      steps: [...record.steps],
      checks: [],
      metrics: {
        timeOnTaskMs,
        approvalWaitMs: ctx.approvalMs,
        stepCount: record.steps.filter((s) => s.phase === 'steps' && s.outcome !== 'untested').length,
        recoveryAttempts: record.steps.reduce((n, s) => n + s.recoveries, 0),
        ...(end?.ended && at && { abandonedAt: { phase: at.phase, stepId: at.id, reason: end.ended } }),
      },
      teardown: { state: 'not_needed', message: '', steps: [] },
      startedAt: record.startedAt,
      endedAt: this.now(),
    };
  }
}

/** What can open a dialog or send something. */
const ACTS: ReadonlySet<BrowserAction['type']> = new Set(['click', 'pressKey', 'select', 'check']);
const DIALOG_MS = 500;
const REPORT_MS = 200;
const PAGE_LOADS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'reload', 'back', 'forward']);

/** The tested site's address: http(s), no account in it, without query and fragment. */
export function checkBaseUrl(raw: string): string {
  const u = normalizeNavigableUrl(raw);
  if (!u || isRestrictedUrl(u)) throw new AgentError('INVALID_ACTION', 'The base address must be an http(s) address the extension may open.', false);
  const parsed = new URL(u);
  if (parsed.username || parsed.password) throw new AgentError('INVALID_ACTION', 'The base address may not contain an account.', false);
  if (isManualOnlyDomain(u)) throw new AgentError('POLICY_BLOCKED', 'This site is manual-only: a journey never opens it.');
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export function titleOf(step: JourneyStep, vars: Record<string, string>): string {
  if (step.title) return clean(renderText(step.title, vars));
  const a = step.action;
  const target = 'target' in a && a.target ? describeTarget(a.target) : '';
  const words =
    a.type === 'navigate' ? `Open ${a.url}`
    : a.type === 'reload' ? 'Reload the page'
    : a.type === 'back' || a.type === 'forward' ? `Go ${a.type}`
    : a.type === 'click' ? `Click ${[...(step.quickAfter ?? []).map((t) => describeTarget(t)), target].join(', then at once ')}`
    : a.type === 'type' ? `Type "${a.text}" into ${target}${a.pressEnter ? ' and press Enter' : ''}`
    : a.type === 'pressKey' ? `Press ${a.key}${target && ` in ${target}`}`
    : a.type === 'select' ? `Select "${a.value}" in ${target}`
    : a.type === 'check' ? `${a.checked ? 'Check' : 'Uncheck'} ${target}`
    : `Scroll${target && ` to ${target}`}`;
  return clean(renderText(words, vars));
}

import { AgentError } from '../shared/types/results';
import { createLogger } from '../shared/logging/logger';
import type { AssignmentDispatcher } from './AssignmentDispatcher';
import { barrierMessage, barrierRecord, evaluateBarrier, requiredResearchers, strandedBySkip, uncoveredByDelegation } from './barrier';
import { DEFAULT_DELEGATION_LIMITS, parseDelegation, type DelegationResult, type DelegationTarget } from './delegation';
import { coordinatorCorrection, coordinatorHandoff, coordinatorOpening, type CoordinatorContext, type HandoffAnswer } from './prompts';
import { checkRoundDeadline, roundDeadlineMessage, roundDeadlineRemaining } from './limits';
import { buildReport as assembleReport } from './report';
import type { ResearchRepository } from './ResearchRepository';
import type { SessionRegistry } from './SessionRegistry';
import type { AssignmentState, ResearchAssignment, ResearchBudget, ResearchProject, ResearchProjectDetail, ResearchProjectStatus, ResearchRun, ResearchUsage } from './types';
import { budgetBlock, checkBudget, DEFAULT_BUDGET, summarizeUsage } from './usage';

const log = createLogger('research');

export interface ResearchOrchestratorDeps {
  repo: ResearchRepository;
  sessions: Pick<SessionRegistry, 'record'>;
  dispatcher: AssignmentDispatcher;
  emit?: (project: ResearchProject) => void;
  now?: () => number;
  newId?: () => string;
  /** Automatic requests to fix an unusable coordinator reply, per run. */
  maxCorrections?: number;
  /**
   * Schedules a wake-up for the round deadline (#6). Default setTimeout. The
   * extension passes `deadlineScheduler` (chrome.alarms plus setTimeout,
   * keyed by project id), whose alarm survives the worker being stopped and
   * calls `wake()`. Without it the deadline is still enforced from the clock
   * when `recover()` advances the project after a restart.
   */
  setTimer?: (fn: () => void, ms: number, key: string) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ApproveOptions {
  /** Assignment ids not to send. */
  skip?: string[];
  /** Replacement prompts, by assignment id. */
  edits?: Record<string, string>;
}

const DRIVEN: ResearchProjectStatus[] = ['running', 'awaiting_user'];
const NEEDS_USER: AssignmentState[] = ['needs_user', 'uncertain', 'failed', 'incomplete'];
const SETTLED: AssignmentState[] = ['completed', 'skipped'];

/** Budget bookkeeping for one step: requests started in this step count before they are saved. */
interface StepBudget {
  usage: ResearchUsage;
  started: number;
  /** Why the project waits for the user (budget reached, or the required researcher barrier). */
  blocked?: string;
}

/**
 * Drives research projects round by round:
 *
 *   coordinator turn → delegation → (approval) → research assignments →
 *   answers → hand-off to the coordinator → next turn … → report.
 *
 * `advance()` is idempotent: it reads the stored state and takes the next
 * step, so it is safe to call after any change and after a restart. Calls are
 * serialised per project. Sending happens outside the lock.
 */
export class ResearchOrchestrator {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly work = new Set<Promise<unknown>>();
  /** Round-deadline wake-ups, by project. */
  private readonly timers = new Map<string, unknown>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly d: ResearchOrchestratorDeps) {
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? (() => crypto.randomUUID());
  }

  /* ------------------------------ user actions ------------------------------ */

  start(projectId: string): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (p.status !== 'draft') throw new AgentError('INVALID_STATE', 'This project has already been started.');
      const coordinator = await this.d.sessions.record(p.coordinatorId);
      if (!coordinator.enabled || coordinator.role !== 'coordinator') throw new AgentError('INVALID_STATE', `"${coordinator.name}" is no longer the enabled coordinator.`);
      const targets = await this.targets(p);
      if (!targets.length) throw new AgentError('INVALID_STATE', 'None of the project\'s researchers is enabled.');
      const off = this.requiredOff(p, targets);
      if (off) throw new AgentError('INVALID_STATE', off);
      p.status = 'running';
      await this.save(p);
      return this.advance(projectId);
    });
  }

  /** Approves the current round's assignments, optionally skipping or rewording some. */
  approve(projectId: string, runId: string, opts: ApproveOptions = {}): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      const run = await this.d.repo.getRun(runId);
      if (!run || run.projectId !== projectId || run.id !== p.currentRunId || run.status !== 'awaiting_approval' || !DRIVEN.includes(p.status)) {
        throw new AgentError('INVALID_STATE', 'There is no round waiting for approval.');
      }
      const detail = (await this.d.repo.detail(projectId))!;
      const mine = detail.assignments.filter((a) => a.runId === run.id && a.kind !== 'coordinate');
      const ids = new Set(mine.map((a) => a.id));
      const skip = new Set(opts.skip ?? []);
      for (const id of [...skip, ...Object.keys(opts.edits ?? {})]) if (!ids.has(id)) throw new AgentError('INVALID_ACTION', 'That assignment is not part of this round.');
      this.assertNotStranded(p, mine, skip);
      for (const a of mine) {
        if (a.state !== 'pending') continue;
        if (skip.has(a.id)) {
          a.state = 'skipped';
        } else if (opts.edits?.[a.id] !== undefined) {
          // eslint-disable-next-line no-control-regex
          const prompt = opts.edits[a.id]!.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
          if (!prompt) throw new AgentError('INVALID_ACTION', 'A prompt cannot be empty; skip the assignment instead.');
          if (prompt.length > DEFAULT_DELEGATION_LIMITS.maxPromptChars) throw new AgentError('INVALID_ACTION', `A prompt is limited to ${DEFAULT_DELEGATION_LIMITS.maxPromptChars} characters.`);
          a.prompt = prompt;
        } else continue;
        a.updatedAt = this.now();
        await this.d.repo.putAssignment(a);
      }
      run.status = 'collecting';
      run.collectingAt = this.now();
      await this.d.repo.putRun(run);
      return this.advance(projectId);
    });
  }

  /** Asks the coordinator again after a reply that could not be used. */
  retryCoordinator(projectId: string): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      const run = p.currentRunId ? await this.d.repo.getRun(p.currentRunId) : undefined;
      const ca = run?.coordinatorAssignmentId ? await this.d.repo.getAssignment(run.coordinatorAssignmentId) : undefined;
      if (!run || !ca || !DRIVEN.includes(p.status) || run.status !== 'coordinating' || ca.state !== 'completed' || !run.error) {
        throw new AgentError('INVALID_STATE', 'The coordinator has nothing to retry.');
      }
      await this.correct(run, p, run.error);
      return this.advance(projectId);
    });
  }

  stop(projectId: string): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (!DRIVEN.includes(p.status) && p.status !== 'paused') throw new AgentError('INVALID_STATE', `The project is ${p.status}.`);
      const detail = (await this.d.repo.detail(projectId))!;
      // Stop waiting for answers; whatever was sent is recorded as uncertain.
      for (const a of detail.assignments) if (this.d.dispatcher.isInFlight(a.id)) this.d.dispatcher.cancel(a.id);
      const run = detail.runs.find((r) => r.id === p.currentRunId);
      if (run && !['completed', 'failed', 'stopped'].includes(run.status)) {
        run.status = 'stopped';
        run.finishedAt = this.now();
        await this.d.repo.putRun(run);
      }
      p.status = 'stopped';
      this.clearDeadline(projectId);
      await this.save(p);
      return p;
    });
  }

  /**
   * Sends nothing new until resumed. Requests already on their way are left to
   * finish (cancelling them would only make their outcome uncertain).
   */
  pause(projectId: string): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (!DRIVEN.includes(p.status)) throw new AgentError('INVALID_STATE', `A ${p.status} project cannot be paused.`);
      // Paused time does not count toward the round deadline (#6): the clock stops here.
      const run = p.currentRunId ? await this.d.repo.getRun(p.currentRunId) : undefined;
      if (run?.status === 'collecting' && run.pausedAt === undefined && !run.deadlinePassedAt) {
        run.pausedAt = this.now();
        await this.d.repo.putRun(run);
      }
      this.clearDeadline(projectId);
      p.status = 'paused';
      await this.save(p);
      return p;
    });
  }

  resume(projectId: string): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (p.status !== 'paused') throw new AgentError('INVALID_STATE', 'The project is not paused.');
      const run = p.currentRunId ? await this.d.repo.getRun(p.currentRunId) : undefined;
      if (run?.pausedAt !== undefined) {
        run.pausedMs = (run.pausedMs ?? 0) + Math.max(0, this.now() - run.pausedAt);
        delete run.pausedAt;
        await this.d.repo.putRun(run);
      }
      p.status = 'running';
      await this.save(p);
      return this.advance(projectId);
    });
  }

  /** Changes the project's budget; a project waiting on its budget continues if the new one allows. */
  setBudget(projectId: string, budget: ResearchBudget): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (p.status === 'completed' || p.status === 'stopped') throw new AgentError('INVALID_STATE', `The project is ${p.status}.`);
      const checked = checkBudget(budget);
      if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
      p.budget = checked.budget;
      await this.save(p);
      return DRIVEN.includes(p.status) ? this.advance(projectId) : p;
    });
  }

  /**
   * Sets (or, with undefined, clears) the round deadline of an existing
   * project (#6). It applies to the current round too, counted from when that
   * round was approved, paused time excluded. If the current round had
   * already passed its old deadline and the new one leaves time (or there is
   * none), the round continues: requests already cancelled stay uncertain for
   * the user to reconcile, and approved requests not yet sent go out.
   */
  setRoundDeadline(projectId: string, roundDeadlineMs: number | undefined): Promise<ResearchProject> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (p.status === 'completed' || p.status === 'stopped' || p.status === 'failed') throw new AgentError('INVALID_STATE', `The project is ${p.status}.`);
      const checked = checkRoundDeadline(roundDeadlineMs);
      if ('error' in checked) throw new AgentError('INVALID_ACTION', checked.error);
      if (checked.value === undefined) delete p.roundDeadlineMs;
      else p.roundDeadlineMs = checked.value;
      const run = p.currentRunId ? await this.d.repo.getRun(p.currentRunId) : undefined;
      if (run?.deadlinePassedAt) {
        const left = roundDeadlineRemaining(run, p.roundDeadlineMs, this.now());
        if (left === undefined || left > 0) {
          delete run.deadlinePassedAt;
          await this.d.repo.putRun(run);
        }
      }
      this.clearDeadline(projectId);
      await this.save(p);
      return DRIVEN.includes(p.status) ? this.advance(projectId) : p;
    });
  }

  /** Deletes a project once nothing drives it and no request is still on its way. */
  remove(projectId: string): Promise<true> {
    return this.locked(projectId, async () => {
      const p = await this.project(projectId);
      if (DRIVEN.includes(p.status)) throw new AgentError('INVALID_STATE', 'Stop or pause the project before deleting it.');
      const detail = (await this.d.repo.detail(projectId))!;
      if (detail.assignments.some((a) => this.d.dispatcher.isInFlight(a.id))) throw new AgentError('INVALID_STATE', 'Requests are still finishing. Try again in a moment.');
      await this.d.repo.deleteProject(projectId);
      return true as const;
    });
  }

  /** The report as it stands now: summary if written, sources and the full research log. */
  async buildReport(projectId: string): Promise<string> {
    const detail = await this.d.repo.detail(projectId);
    if (!detail) throw new AgentError('NOT_FOUND', 'Research project not found.');
    return assembleReport(detail, { now: this.now() });
  }

  async view(projectId: string) {
    const d = await this.d.repo.detail(projectId);
    if (!d) throw new AgentError('NOT_FOUND', 'Research project not found.');
    return { ...d, usage: summarizeUsage(d) };
  }

  /** Sending again is a new request: the project must be running (not paused). */
  resend(assignmentId: string, confirmDuplicate = false) {
    return this.assignmentAction(assignmentId, false, () => this.d.dispatcher.resend(assignmentId, { confirmDuplicate }));
  }

  submitAnswer(assignmentId: string, text: string) {
    return this.assignmentAction(assignmentId, true, () => this.d.dispatcher.submitManual(assignmentId, text));
  }

  async skip(assignmentId: string) {
    const a = await this.d.repo.getAssignment(assignmentId);
    if (a?.kind === 'coordinate') throw new AgentError('INVALID_ACTION', 'The coordinator\'s turn cannot be skipped. Paste its reply, send it again, or stop the project.');
    if (a) {
      const detail = await this.d.repo.detail(a.projectId);
      if (detail) this.assertNotStranded(detail.project, detail.assignments.filter((x) => x.runId === a.runId && x.kind !== 'coordinate'), new Set([a.id]));
    }
    return this.assignmentAction(assignmentId, true, () => this.d.dispatcher.skip(assignmentId));
  }

  relayText(assignmentId: string) {
    return this.d.dispatcher.relayText(assignmentId);
  }

  cancel(assignmentId: string): boolean {
    return this.d.dispatcher.cancel(assignmentId);
  }

  /** Called by the dispatcher right before a request leaves: only driven projects send. */
  async mayStart(a: ResearchAssignment): Promise<boolean> {
    const p = await this.d.repo.getProject(a.projectId);
    return !!p && DRIVEN.includes(p.status);
  }

  /** Called by the dispatcher on every assignment change. */
  onAssignmentChange(a: ResearchAssignment): void {
    this.kick(a.projectId);
  }

  /** A round-deadline wake-up fired (e.g. a chrome.alarms alarm after the worker restarted). Safe to call any time. */
  wake(projectId: string): void {
    this.timers.delete(projectId);
    this.kick(projectId);
  }

  /** After a worker restart: continue every project that was being driven. */
  async recover(): Promise<void> {
    for (const p of await this.d.repo.listProjects(Number.MAX_SAFE_INTEGER)) if (DRIVEN.includes(p.status)) this.kick(p.id);
  }

  /** Resolves when no step or request is outstanding (tests). */
  async idle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  /* -------------------------------- internals ------------------------------- */

  private async assignmentAction(assignmentId: string, allowPaused: boolean, fn: () => Promise<ResearchAssignment>): Promise<ResearchAssignment> {
    const a = await this.d.repo.getAssignment(assignmentId);
    if (!a) throw new AgentError('NOT_FOUND', 'Assignment not found.');
    const p = await this.project(a.projectId);
    if (p.status === 'paused' && !allowPaused) throw new AgentError('INVALID_STATE', 'The project is paused. Resume it first.');
    if (!DRIVEN.includes(p.status) && !(allowPaused && p.status === 'paused')) throw new AgentError('INVALID_STATE', `The project is ${p.status}.`);
    const out = this.track(fn());
    try {
      return await out;
    } finally {
      this.kick(a.projectId);
    }
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.work.add(p);
    void p.finally(() => this.work.delete(p)).catch(() => undefined);
    return p;
  }

  private locked<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const run = this.track(prev.then(fn, fn));
    const tail = run.catch(() => undefined);
    this.locks.set(projectId, tail);
    void tail.then(() => {
      if (this.locks.get(projectId) === tail) this.locks.delete(projectId);
    });
    return run;
  }

  private kick(projectId: string): void {
    void this.locked(projectId, () => this.advance(projectId)).catch((e: unknown) => log.error('research step failed', { projectId, error: String(e) }));
  }

  /**
   * Sends a pending assignment if the budget allows. Manual relays cost
   * nothing and always go ahead. Returns false when the budget blocks it.
   */
  private async trySend(p: ResearchProject, a: ResearchAssignment, step: StepBudget): Promise<boolean> {
    if (this.d.dispatcher.isInFlight(a.id)) return true;
    let manual = false;
    try {
      manual = (await this.d.sessions.record(a.sessionId)).transport === 'manual';
    } catch {
      /* deleted: the dispatcher records the failure without sending */
      manual = true;
    }
    if (!manual) {
      const block = budgetBlock(p.budget ?? DEFAULT_BUDGET, step.usage, step.started);
      if (block) {
        step.blocked = block;
        return false;
      }
      step.started += 1;
    }
    this.sendSoon(a);
    return true;
  }

  /** Sends an assignment in the background; the next step runs when it settles. */
  private sendSoon(a: ResearchAssignment): void {
    if (this.d.dispatcher.isInFlight(a.id)) return;
    this.track(
      this.d.dispatcher
        .dispatch(a.id)
        .catch(() => undefined)
        .finally(() => this.kick(a.projectId)),
    );
  }

  private async project(id: string): Promise<ResearchProject> {
    const p = await this.d.repo.getProject(id);
    if (!p) throw new AgentError('NOT_FOUND', 'Research project not found.');
    return p;
  }

  private async save(p: ResearchProject): Promise<void> {
    p.updatedAt = this.now();
    await this.d.repo.putProject(p);
    this.d.emit?.(p);
  }

  /** The project's researchers that can receive work, under the names the coordinator was given. */
  private async targets(p: ResearchProject): Promise<DelegationTarget[]> {
    const out: DelegationTarget[] = [];
    for (const id of p.researcherIds) {
      try {
        const s = await this.d.sessions.record(id);
        if (s.enabled && s.role === 'researcher') out.push({ id, name: p.sessionNames[id] ?? s.name });
      } catch {
        /* deleted */
      }
    }
    return out;
  }

  /** Why a required researcher cannot receive work (disabled, deleted or no longer a researcher), if one cannot. */
  private requiredOff(p: ResearchProject, targets: DelegationTarget[]): string | undefined {
    const enabled = new Set(targets.map((t) => t.id));
    const off = requiredResearchers(p).filter((id) => !enabled.has(id));
    if (!off.length) return undefined;
    return `Required researcher ${off.map((id) => `"${p.sessionNames[id] ?? id}"`).join(', ')} is not an enabled researcher. Enable it in Settings, then pause and resume the project, or stop it.`;
  }

  /** Refuses a skip that would leave a required researcher with no request in the round (#21). */
  private assertNotStranded(p: ResearchProject, runAssignments: ResearchAssignment[], skip: ReadonlySet<string>): void {
    const stranded = strandedBySkip(p, runAssignments, skip);
    if (stranded.length) {
      throw new AgentError(
        'INVALID_ACTION',
        `${stranded.map((id) => p.sessionNames[id] ?? id).join(', ')} is a required researcher: this round needs an answer from them. Paste the answer, send it again, or stop the project.`,
      );
    }
  }

  /**
   * Round deadline (#6), checked from the clock on every step (so also after
   * a restart). When it passes: requests still in flight are cancelled once
   * and recorded as uncertain (cause `round_deadline`), nothing more is sent
   * automatically, and the project waits for the user. Requests the user
   * sends again afterwards are theirs and are not cancelled. Before it
   * passes, a wake-up is scheduled for it.
   */
  private async roundDeadlinePassed(p: ResearchProject, run: ResearchRun, mine: ResearchAssignment[], step: StepBudget): Promise<boolean> {
    const remaining = roundDeadlineRemaining(run, p.roundDeadlineMs, this.now());
    if (remaining === undefined) return false;
    if (remaining > 0) {
      this.armDeadline(p.id, remaining);
      return false;
    }
    if (!run.deadlinePassedAt) {
      run.deadlinePassedAt = this.now();
      await this.d.repo.putRun(run);
      const reason = { cause: 'round_deadline' as const, message: `Round ${run.round} passed its deadline.` };
      for (const a of mine) if (this.d.dispatcher.isInFlight(a.id)) this.d.dispatcher.cancel(a.id, reason);
    }
    step.blocked = roundDeadlineMessage(run.round, p.roundDeadlineMs!);
    return true;
  }

  private armDeadline(projectId: string, ms: number): void {
    this.clearDeadline(projectId);
    const set = this.d.setTimer ?? ((fn: () => void, t: number) => setTimeout(fn, t));
    this.timers.set(
      projectId,
      set(
        () => {
          this.timers.delete(projectId);
          this.kick(projectId);
        },
        ms,
        projectId,
      ),
    );
  }

  private clearDeadline(projectId: string): void {
    if (!this.timers.has(projectId)) return;
    const clear = this.d.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    clear(this.timers.get(projectId));
    this.timers.delete(projectId);
  }

  private context(p: ResearchProject): CoordinatorContext {
    return { title: p.title, question: p.question, maxRounds: p.maxRounds, researchers: p.researcherIds.map((id) => ({ name: p.sessionNames[id] ?? id })) };
  }

  private async coordinatorTurn(run: ResearchRun, p: ResearchProject, prompt: string): Promise<void> {
    const ca: ResearchAssignment = {
      id: this.newId(),
      projectId: p.id,
      runId: run.id,
      kind: 'coordinate',
      sessionId: p.coordinatorId,
      prompt,
      idempotencyKey: this.newId(),
      state: 'pending',
      attempts: 0,
      updatedAt: this.now(),
    };
    run.coordinatorAssignmentId = ca.id;
    await this.d.repo.putAssignment(ca);
    await this.d.repo.putRun(run);
    // Sent by the next step, which checks the budget.
    this.kick(p.id);
  }

  private async newRun(p: ResearchProject, round: number, final: boolean, prompt: string): Promise<ResearchRun> {
    const run: ResearchRun = { id: this.newId(), projectId: p.id, round, status: 'coordinating', corrections: 0, final, startedAt: this.now() };
    p.currentRunId = run.id;
    await this.coordinatorTurn(run, p, prompt);
    return run;
  }

  private async correct(run: ResearchRun, p: ResearchProject, error: string): Promise<void> {
    run.corrections += 1;
    delete run.error;
    await this.coordinatorTurn(run, p, coordinatorCorrection(error, run.final));
  }

  /** Takes the next step for a project. Runs under the project lock. */
  private async advance(projectId: string): Promise<ResearchProject> {
    const p = await this.project(projectId);
    if (!DRIVEN.includes(p.status)) return p;
    const detail = (await this.d.repo.detail(projectId))!;
    const run = detail.runs.find((r) => r.id === p.currentRunId);
    const before = `${p.status}|${p.currentRunId}|${p.blockedReason}`;
    const step: StepBudget = { usage: summarizeUsage(detail), started: 0 };

    let next: ResearchProjectStatus;
    if (!run) {
      await this.newRun(p, 1, false, coordinatorOpening(this.context(p)));
      next = 'running';
    } else if (run.status === 'coordinating') {
      next = await this.coordinating(p, run, detail, step);
    } else if (run.status === 'awaiting_approval') {
      next = 'awaiting_user';
    } else if (run.status === 'collecting') {
      next = await this.collecting(p, run, detail, step);
    } else {
      next = p.status;
    }
    if (step.blocked && next === 'running') next = 'awaiting_user';
    p.status = next;
    if (step.blocked) p.blockedReason = step.blocked;
    else delete p.blockedReason;
    if (`${p.status}|${p.currentRunId}|${p.blockedReason}` !== before) await this.save(p);
    else this.d.emit?.(p);
    return p;
  }

  private async coordinating(p: ResearchProject, run: ResearchRun, detail: ResearchProjectDetail, step: StepBudget): Promise<ResearchProjectStatus> {
    const ca = detail.assignments.find((a) => a.id === run.coordinatorAssignmentId);
    if (!ca) {
      run.status = 'failed';
      run.error = 'The coordinator turn is missing.';
      await this.d.repo.putRun(run);
      return 'failed';
    }
    if (ca.state === 'pending') return (await this.trySend(p, ca, step)) ? 'running' : 'awaiting_user';
    if (ca.state === 'sending') return 'running';
    if (ca.state !== 'completed') return 'awaiting_user';
    if (run.error) return 'awaiting_user'; // already judged unusable; waiting for a retry

    const reply = detail.responses.find((r) => r.id === ca.responseId)?.text ?? '';
    const targets = await this.targets(p);
    // The coordinator cannot fix a disabled required researcher: wait for the user, keeping the reply.
    // The final turn only writes the report, so it does not need the researchers.
    const off = targets.length && !run.final ? this.requiredOff(p, targets) : undefined;
    if (off) {
      step.blocked = off;
      return 'awaiting_user';
    }
    let parsed: DelegationResult = targets.length ? parseDelegation(reply, targets) : { ok: false, error: 'None of the project\'s researchers is enabled.', warnings: [] };
    if (parsed.ok && run.final && !parsed.delegation.done) {
      parsed = { ok: false, error: 'No research rounds remain, but the reply gave new assignments instead of the final report.', warnings: parsed.delegation.warnings };
    }
    if (parsed.ok && !parsed.delegation.done) {
      const uncovered = uncoveredByDelegation(p, parsed.delegation);
      if (uncovered.length) {
        const names = uncovered.map((id) => `"${p.sessionNames[id] ?? id}"`).join(', ');
        parsed = { ok: false, error: `Every round must give at least one request to each required researcher; missing: ${names}.`, warnings: parsed.delegation.warnings };
      }
    }
    if (parsed.ok && parsed.delegation.done && requiredResearchers(p).length && !detail.runs.some((r) => r.barrier && r.id !== run.id)) {
      parsed = { ok: false, error: 'The required researchers have not answered in any round yet; assign them requests before writing the report.', warnings: parsed.delegation.warnings };
    }

    if (!parsed.ok) {
      const error = parsed.warnings.length ? `${parsed.error} (${parsed.warnings.join(' ')})` : parsed.error;
      if (targets.length && run.corrections < (this.d.maxCorrections ?? 1)) {
        await this.correct(run, p, error);
        return 'running';
      }
      run.error = error;
      await this.d.repo.putRun(run);
      return 'awaiting_user';
    }

    run.delegation = parsed.delegation;
    if (parsed.delegation.done) {
      run.status = 'completed';
      run.finishedAt = this.now();
      await this.d.repo.putRun(run);
      const fresh = await this.d.repo.detail(p.id);
      const markdown = assembleReport({ ...(fresh ?? detail), project: { ...p, status: 'completed' } }, { now: this.now() });
      await this.d.repo.putArtifact({ id: this.newId(), projectId: p.id, kind: 'report', title: p.title, markdown, runId: run.id, round: run.round, assignmentId: ca.id, createdAt: this.now() });
      return 'completed';
    }

    const created: ResearchAssignment[] = parsed.delegation.assignments.map((x, i) => ({
      id: this.newId(),
      projectId: p.id,
      runId: run.id,
      kind: 'research',
      order: i,
      sessionId: x.sessionId,
      prompt: x.prompt,
      idempotencyKey: this.newId(),
      state: 'pending',
      attempts: 0,
      updatedAt: this.now(),
    }));
    for (const a of created) await this.d.repo.putAssignment(a);
    run.status = p.autoDispatch ? 'collecting' : 'awaiting_approval';
    if (p.autoDispatch) run.collectingAt = this.now();
    await this.d.repo.putRun(run);
    if (!p.autoDispatch) return 'awaiting_user';
    for (const a of created) await this.trySend(p, a, step);
    return 'running';
  }

  private async collecting(p: ResearchProject, run: ResearchRun, detail: ResearchProjectDetail, step: StepBudget): Promise<ResearchProjectStatus> {
    const mine = detail.assignments.filter((a) => a.runId === run.id && a.kind !== 'coordinate').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (!mine.every((a) => SETTLED.includes(a.state)) && (await this.roundDeadlinePassed(p, run, mine, step))) return 'awaiting_user';
    for (const a of mine) if (a.state === 'pending') await this.trySend(p, a, step);
    const waitingOnUser = mine.some((a) => NEEDS_USER.includes(a.state));
    if (!mine.every((a) => SETTLED.includes(a.state))) return waitingOnUser ? 'awaiting_user' : 'running';
    this.clearDeadline(p.id);

    // Required researcher barrier (#21): no hand-off until each has a complete answer in this round.
    const barrier = evaluateBarrier(p, run.id, detail.assignments, detail.responses);
    if (!barrier.satisfied) {
      step.blocked = barrierMessage(run.round, barrier.gaps, (id) => p.sessionNames[id] ?? id);
      return 'awaiting_user';
    }

    // Every answer is in (or skipped): hand them to the coordinator.
    const responses = new Map(detail.responses.map((r) => [r.id, r]));
    const answers: HandoffAnswer[] = mine.map((a) => {
      const r = a.state === 'completed' && a.responseId ? responses.get(a.responseId) : undefined;
      return { session: p.sessionNames[a.sessionId] ?? a.sessionId, prompt: a.prompt, ...(r && { answer: r.text }), ...(r?.citations?.length && { citations: r.citations }) };
    });
    run.status = 'completed';
    run.finishedAt = this.now();
    run.barrier = barrierRecord(barrier, this.now());
    await this.d.repo.putRun(run);
    const final = run.round >= p.maxRounds;
    await this.newRun(p, run.round + 1, final, coordinatorHandoff(run.round, answers, { final }));
    return 'running';
  }
}

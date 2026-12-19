/**
 * Delegation glue for the task orchestrator (M10 rollout gate 4, issue #11,
 * ADR-014). Kept out of ExecutionOrchestrator.ts so that shared file only
 * gains thin hooks. All policy is in src/agent/multi (DelegationService and
 * the gate 1–3 modules); this file links task records to the delegation
 * tree: the coordinator's delegations, the gate before each action, settling
 * a helper with its coordinator, uncertain decisions and restart
 * reconciliation. Used only for tasks carrying `delegation` (started while
 * `agent.delegation.enabled` was true) and their helpers.
 */
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError } from '../../shared/types/results';
import type { Settings } from '../../shared/types/settings';
import { createLogger } from '../../shared/logging/logger';
import { newId } from '../../shared/util/id';
import { projectForUrl } from '../context/taskMemory';
import { READ_TOOLS } from '../multi/defaults';
import type { DelegationService } from '../multi/DelegationService';
import { TERMINAL_STATUSES, type AgentDecision, type AgentLogEntry, type TaskRecord } from '../types';
import type { TaskRepository } from './TaskRepository';

const log = createLogger('delegation');

/** What the runtime needs from the orchestrator. */
export interface DelegationHost {
  delegation: DelegationService | undefined;
  repo: TaskRepository;
  getSettings: () => Promise<Settings>;
  now: () => number;
  load: (id: string) => Promise<TaskRecord>;
  save: (task: TaskRecord) => Promise<void>;
  addLog: (task: TaskRecord, kind: AgentLogEntry['kind'], text: string, stepKey?: string) => void;
  stop: (id: string) => Promise<TaskRecord>;
  /** Launch `id` once the run of `after` has ended. */
  schedule: (after: string, id: string) => void;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export class DelegationRuntime {
  constructor(private readonly h: DelegationHost) {}

  /** A tree's view (agents, grants, budgets, leases, uncertain commands), for the background route. */
  async view(id: string): Promise<unknown> {
    const task = await this.h.load(id);
    if (!task.delegation || !this.h.delegation) return null;
    await this.endTreeOfEndedRoot(task.delegation.treeId);
    return (await this.h.delegation.view(task.delegation.treeId)) ?? null;
  }

  /**
   * Gate 6: a root task that ended while the worker stopped before its tree
   * recorded it (the stop was saved, `rootEnded` was not) ends its tree now.
   * Recovery skips finished tasks, so this happens when the tree is next shown.
   */
  private async endTreeOfEndedRoot(treeId: string): Promise<void> {
    const root = await this.h.repo.get(treeId);
    if (!root || !TERMINAL_STATUSES.includes(root.status)) return;
    await this.h.delegation!.rootEnded(treeId, (root.status === 'safety_violation' ? 'failed' : root.status) as 'completed' | 'failed' | 'stopped', root.error ?? '').catch((e: unknown) => log.error('ending a delegation tree failed', { error: String(e) }));
  }

  /** The user's decision on an uncertain delegation command (background route; same as answering "continue"/"stop"). */
  async resolveUncertain(id: string, seq: number, decision: 'continue' | 'stop'): Promise<TaskRecord> {
    const task = await this.h.load(id);
    if (!task.delegation || !this.h.delegation) throw new AgentError('INVALID_STATE', 'This task does not delegate.');
    const root = task.delegation.treeId === task.id ? task : await this.h.load(task.delegation.treeId);
    return this.answerUncertain(root, seq, decision);
  }

  /**
   * The coordinator hands a subtask to a helper task. The service persists
   * the delegation before anything starts; the helper is an ordinary task
   * (same policy, approvals, verification) on the coordinator's tab, and the
   * coordinator waits until it ends (it is paused and the helper is scheduled). Returns a note for the model when refused, undefined when delegated.
   */
  async delegateFrom(task: TaskRecord, key: string, d: Extract<AgentDecision, { kind: 'delegate' }>): Promise<string | undefined> {
    const svc = this.h.delegation!;
    const dlg = task.delegation!;
    const settings = await this.h.getSettings();
    const used = { actions: task.stats.actions, modelCalls: task.stats.modelCalls, activeMs: task.activeMs ?? 0 };
    const root = await svc.ensureRoot(task, {
      actions: settings.agent.maxActionsPerTask - used.actions,
      modelCalls: settings.agent.maxModelCallsPerTask - used.modelCalls,
      activeMs: settings.agent.maxTaskMinutes * 60_000 - used.activeMs,
    });
    if (!root.ok) return `Delegation refused (${root.refusal.code}): ${root.refusal.message}`;
    // Code-assigned label: the same work (step, role, instruction) gets the same label, so it is never held twice and never re-delegated after a denial (gate 3).
    const label = delegationLabel(key, d.role, d.instruction);
    const childId = newId('task_');
    const res = await svc.delegate(dlg.treeId, { parentId: task.id, childId, role: d.role, label, required: d.required, ...(task.tabId !== undefined && { tabId: task.tabId }) });
    if (!res.ok) {
      this.h.addLog(task, 'info', `Delegation to a ${d.role} refused (${res.refusal.code}): ${res.refusal.message}`, key);
      await this.h.save(task);
      return `delegate_task was refused (${res.refusal.code}): ${res.refusal.message}`;
    }
    const t = this.h.now();
    const tabId = res.value.grant.tabs[0];
    const child: TaskRecord = {
      id: childId,
      instruction: d.instruction,
      status: 'interpreting',
      mode: res.value.grant.executionMode,
      variables: {},
      completed: [],
      log: [{ at: t, kind: 'info', text: `Helper task (${d.role}) delegated by a coordinator task as ${label}.` }],
      stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 },
      createdAt: t,
      updatedAt: t,
      delegation: { treeId: dlg.treeId, role: d.role, parentTaskId: task.id, label, required: d.required, budget: res.value.budget },
    };
    if (tabId !== undefined) {
      child.tabId = tabId;
      child.ownedTabs = [tabId];
    }
    if (task.allowedDomains?.length) child.allowedDomains = [...task.allowedDomains];
    // A read-only coordinator's helper is read-only too (#144): it cannot navigate or change pages on its behalf.
    if (task.spec?.readOnly || task.forceReadOnly) child.forceReadOnly = true;
    await this.h.save(child);
    dlg.waitingFor = childId;
    task.status = 'paused';
    delete task.error;
    this.h.addLog(task, 'info', `Delegated ${label} to a ${d.role} helper task; waiting for it.`, key);
    await this.h.save(task);
    this.h.schedule(task.id, childId);
    return undefined;
  }

  /** Checks one action of a task in a delegation tree before it runs; a refusal is returned (nothing happened). */
  async delegationGate(task: TaskRecord, action: BrowserAction): Promise<{ code: string; message: string } | undefined> {
    const dlg = task.delegation;
    if (!dlg || !this.h.delegation) return undefined;
    if (dlg.role === 'coordinator') {
      // The tree starts at the first delegation; until then a coordinator still never changes the page itself (D1).
      if (!(await this.h.delegation.exists(dlg.treeId))) {
        return effectOfAction(action) === 'read' ? undefined : { code: 'NOT_GRANTED', message: `A coordinator may delegate ${action.type} but not use it. Use delegate_task with a writer helper.` };
      }
    }
    const res = await this.h.delegation.beforeAction(dlg.treeId, task.id, action);
    if (res.ok) return undefined;
    const hint = res.refusal.code === 'NOT_GRANTED' && dlg.role === 'coordinator' ? ' Use delegate_task with a writer helper.' : '';
    return { code: res.refusal.code, message: `${res.refusal.message}${hint}` };
  }

  /** After a run, or a stop, of a task in a tree: a helper is settled with its coordinator; a root ends its tree. */
  async afterDelegatedRun(task: TaskRecord): Promise<void> {
    const dlg = task.delegation;
    const svc = this.h.delegation;
    if (!dlg || !svc || !TERMINAL_STATUSES.includes(task.status)) return;
    if (!dlg.parentTaskId) {
      await svc.rootEnded(dlg.treeId, (task.status === 'safety_violation' ? 'failed' : task.status) as 'completed' | 'failed' | 'stopped', task.error ?? '');
      return;
    }
    await this.settleHelper(task);
  }

  async settleHelper(child: TaskRecord): Promise<void> {
    const svc = this.h.delegation!;
    const dlg = child.delegation!;
    const status = (child.status === 'safety_violation' ? 'failed' : child.status) as 'completed' | 'failed' | 'stopped';
    const vars = Object.fromEntries(Object.entries(child.variables).filter(([k]) => !k.startsWith('__')));
    const content = [child.summary ? `Summary: ${child.summary}` : '', Object.keys(vars).length ? `Values: ${JSON.stringify(vars)}` : ''].filter(Boolean).join('\n');
    const settlement = await svc.childEnded(dlg.treeId, {
      id: child.id,
      parentId: dlg.parentTaskId!,
      status,
      reason: child.error ?? status,
      ...(dlg.failure && { failure: dlg.failure as Parameters<DelegationService['childEnded']>[1]['failure'] }),
      ...(status === 'completed' && content && { result: { title: `Helper result: ${dlg.label ?? child.id}`, content } }),
      // The parent verifies a result only when every step of the helper passed the result verifier.
      verifiable: status === 'completed' && !child.log.some((e) => e.kind === 'thought' && e.text.startsWith("Step accepted on the model's evidence only")),
    });
    if (settlement.kind === 'failed' && settlement.disposition === 'retry') {
      // D2: a deterministic, retry-safe failure is retried within the helper's own budget.
      child.status = 'running';
      delete child.error;
      delete dlg.failure;
      this.h.addLog(child, 'info', 'Retrying: the failure was transient and nothing was changed.');
      await this.h.save(child);
      this.h.schedule(child.id, child.id);
      return;
    }
    const parent = await this.h.repo.get(dlg.parentTaskId!);
    if (!parent || TERMINAL_STATUSES.includes(parent.status) || parent.delegation?.waitingFor !== child.id) return;
    const label = dlg.label ?? child.id;
    delete parent.delegation.waitingFor;
    const ask = async (question: string, uncertainSeq?: number) => {
      parent.status = 'awaiting_user';
      parent.pending = { kind: 'question', question, ...(uncertainSeq !== undefined && { uncertainSeq }) };
      this.h.addLog(parent, 'thought', `Asking the user: ${question}`, parent.currentStepKey);
      await this.h.save(parent);
    };
    switch (settlement.kind) {
      case 'completed': {
        if (settlement.promoted && settlement.result) {
          // Only a verified, promoted result enters the coordinator's context (as data in VALUES).
          parent.variables[`helper_${label.replace(/[^A-Za-z0-9_]/g, '_')}`] = settlement.result.record.content;
          this.h.addLog(parent, 'info', `Helper ${label} completed; its verified result is in VALUES as helper_${label.replace(/[^A-Za-z0-9_]/g, '_')}.`, parent.currentStepKey);
          const settings = await this.h.getSettings();
          const projectId = parent.memoryProjectId ?? projectForUrl(parent.currentUrl);
          if (settings.memory?.enabled === true && projectId && (await svc.persistPromoted(settlement.result, projectId))) {
            this.h.addLog(parent, 'info', `Helper ${label}'s result was kept in project memory as an unverified hypothesis, with its provenance.`, parent.currentStepKey);
          }
        } else {
          this.h.addLog(parent, 'info', `Helper ${label} completed. ${settlement.note}`, parent.currentStepKey);
        }
        if (settlement.parentStatus !== 'running') return ask(`Helper ${label} completed, but this task was interrupted. Reply to continue, or stop the task.`);
        parent.status = 'running';
        await this.h.save(parent);
        this.h.schedule(child.id, parent.id);
        return;
      }
      case 'failed': {
        const f = dlg.failure;
        const what = `Helper ${label} (${dlg.role}) failed${f ? ` [${f.class}: ${f.code}]` : ''}`;
        if (settlement.parentStatus === 'failed' || settlement.parentStatus === 'cancelled') {
          parent.status = 'failed';
          parent.error = `${what}, and it was required for this task.`;
          this.h.addLog(parent, 'error', parent.error);
          await this.h.save(parent);
          return;
        }
        if (settlement.uncertain) {
          return ask(`Needs your decision: ${what}; its last action may or may not have taken effect (uncertain #${settlement.uncertain.seq}). Check the page, then answer "continue" or "stop".`, settlement.uncertain.seq);
        }
        if (settlement.parentStatus === 'running') {
          parent.status = 'running';
          this.h.addLog(parent, 'info', `${what}.`, parent.currentStepKey);
          await this.h.save(parent);
          this.h.schedule(child.id, parent.id);
          return;
        }
        return ask(`${what}. Reply to continue without its result, or stop the task.`);
      }
      case 'cancelled':
        return ask(`Helper ${label} was stopped. Reply to continue without its result, or stop the task.`);
      case 'ignored':
        if (parent.status === 'paused') await this.h.save(parent);
        return;
    }
  }

  /** Before a task of a tree continues: refused while it waits for a helper or an uncertain command is unresolved. */
  async delegationResume(task: TaskRecord): Promise<void> {
    const dlg = task.delegation;
    if (!dlg || !this.h.delegation) return;
    if (dlg.waitingFor) {
      const helper = await this.h.repo.get(dlg.waitingFor);
      if (helper && !TERMINAL_STATUSES.includes(helper.status)) {
        throw new AgentError('INVALID_STATE', `This task is waiting for its helper task "${clip(helper.instruction, 60)}" (${helper.status.replace(/_/g, ' ')}). Continue or stop that task first.`);
      }
      delete dlg.waitingFor;
    }
    let res;
    try {
      res = await this.h.delegation.resume(dlg.treeId, task.id);
    } catch (e) {
      throw new AgentError('INVALID_STATE', e instanceof Error ? e.message : String(e));
    }
    if (!res.ok) throw new AgentError('INVALID_STATE', res.refusal.message);
  }

  /** Resolves an uncertain delegation command from the user's answer ("continue" or "stop"). */
  async answerUncertain(task: TaskRecord, seq: number, answer: string): Promise<TaskRecord> {
    const svc = this.h.delegation;
    const dlg = task.delegation;
    if (!svc || !dlg) throw new AgentError('INVALID_STATE', 'This task does not delegate.');
    const m = /^\s*(continue|stop)\b/i.exec(answer);
    if (!m) throw new AgentError('INVALID_ACTION', 'Answer "continue" (you checked, and it is safe to go on) or "stop".');
    const decision = m[1]!.toLowerCase() as 'continue' | 'stop';
    const res = await svc.resolveUncertain(dlg.treeId, seq, decision);
    if (!res.ok) throw new AgentError('INVALID_STATE', res.refusal.message);
    this.h.addLog(task, 'user', `Uncertain delegation command #${seq}: ${decision}.`);
    // Agents whose task has ended (or never started) cannot continue: they are cancelled in the tree.
    for (const agentId of res.value.agents) {
      if (agentId === task.id) continue;
      const t = await this.h.repo.get(agentId);
      if (!t || TERMINAL_STATUSES.includes(t.status)) await svc.cancel(dlg.treeId, agentId, 'its task has ended');
      else if (decision === 'stop') await this.h.stop(agentId);
    }
    if (task.delegation?.waitingFor && (await this.h.repo.get(task.delegation.waitingFor))?.status === 'stopped') delete task.delegation.waitingFor;
    delete task.pending;
    const status = await svc.agentStatus(dlg.treeId, task.id);
    if (status === 'cancelled' || status === 'failed') {
      task.status = 'stopped';
      this.h.addLog(task, 'info', 'Stopped after the uncertain command.');
      await this.h.save(task);
      await this.stopHelpers(task);
      return task;
    }
    const more = (await svc.uncertain(dlg.treeId))[0];
    if (more) {
      task.status = 'awaiting_user';
      task.pending = { kind: 'question', question: `Needs your decision: ${more.message} (uncertain #${more.seq}). Answer "continue" or "stop".`, uncertainSeq: more.seq };
    } else {
      // Resolved: the task stays paused until the user resumes it (an interrupted action of its own is checked then).
      task.status = 'paused';
      task.error = task.delegation?.waitingFor ? 'Waiting for the helper task.' : 'Decision recorded. Press Resume to continue.';
    }
    await this.h.save(task);
    return task;
  }

  /** Stops every unfinished helper of a task (cancellation cascades). */
  async stopHelpers(task: TaskRecord): Promise<void> {
    if (!task.delegation || !this.h.delegation) return;
    for (const t of await this.h.repo.list(200)) {
      if (t.delegation?.parentTaskId === task.id && !TERMINAL_STATUSES.includes(t.status)) await this.h.stop(t.id);
    }
  }

  /** Worker start: reconcile the logs of unfinished trees; uncertain commands are put to the user on the root task. */
  async reconcileDelegations(): Promise<void> {
    const svc = this.h.delegation;
    if (!svc) return;
    const tasks = await this.h.repo.list(200);
    const trees = new Set(tasks.filter((t) => t.delegation && !TERMINAL_STATUSES.includes(t.status)).map((t) => t.delegation!.treeId));
    for (const treeId of trees) {
      const r = await svc.reconcile(treeId).catch((e: unknown) => {
        log.error('delegation reconciliation failed', { error: String(e) });
        return undefined;
      });
      const first = r?.uncertain[0];
      const root = tasks.find((t) => t.id === treeId);
      if (!first || !root || TERMINAL_STATUSES.includes(root.status)) continue;
      root.status = 'awaiting_user';
      root.pending = { kind: 'question', question: `Needs your decision: ${first.message} (uncertain #${first.seq}). Answer "continue" or "stop".`, uncertainSeq: first.seq };
      this.h.addLog(root, 'error', `Interrupted: uncertain delegation command #${first.seq} (${first.commandType}); its tasks and tab leases are held until you decide.`);
      await this.h.save(root);
    }
  }
}

const READ_ACTIONS = new Set<string>(READ_TOOLS);

/** `<step>.<role>.<hash of the instruction>`, within the delegation model's task-label syntax. */
export function delegationLabel(stepKey: string, role: string, instruction: string): string {
  let h = 0x811c9dc5;
  for (const ch of instruction.trim().replace(/\s+/g, ' ').toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const step = stepKey.replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'step';
  return `${step.slice(0, 100)}.${role}.${h.toString(16).padStart(8, '0')}`;
}
export const effectOfAction = (a: BrowserAction) => (READ_ACTIONS.has(a.type) ? 'read' : 'write');

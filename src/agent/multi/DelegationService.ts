/**
 * Runtime delegation service (M10 rollout gate 4, issue #11).
 *
 * The orchestrator's single entry point to the delegation model. It reuses
 * the gate 1–3 modules unchanged: `checkDelegatedGrant`, the budget ledger
 * and the lease table run inside `MultiAgentSimulation`, and every command
 * goes through `DurableDelegation`, so its intent is saved before it takes
 * effect and its outcome after. One durable log per delegation tree; the
 * log id is the root (coordinator) task id.
 *
 * Code-owned policy only: roles, grants, budgets, task labels, lease TTLs
 * and priorities are set here from ADR-014 (D1–D6), never by a model or by
 * page content. Nothing here opens the delegation database until a tree is
 * used, so with `agent.delegation.enabled` off it is never opened.
 *
 * Every applied command is followed by `checkInvariants`; a violation is
 * written to the audit log (redacted) and does not stop the user's work.
 */
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError, type ActionResult } from '../../shared/types/results';
import { classifyActionResult, classifyProviderError, type FailureClassification } from '../recovery/failureTaxonomy';
import type { AuditEntry } from '../../shared/types/messages';
import type { MemoryStore } from '../../storage/memory/MemoryStore';
import { MEMORY_LIMITS } from '../../storage/memory/records';
import type { RetentionPolicy } from '../../storage/memory/types';
import { remaining, totalSpent } from './budget';
import { toNewMemoryRecord, type ChildFailureDisposition, type DelegatedResult, type ReportedFailure } from './childOutcomes';
import { ADR014_LEASE_TTL_MS, ADR014_SIMULATION_OPTIONS, READ_TOOLS, WRITE_TOOLS, adr014Roles, adr014RootGrant, type TaskScope } from './defaults';
import { DurableDelegation, type DelegationLogStore } from './durableLog';
import { checkInvariants } from './invariants';
import type { ReconcileResult } from './reconcile';
import type { SimCommand } from './simulation';
import type { AgentId, AgentNode, AgentStatus, Budget, CapabilityGrant, EffectClass, Lease, Outcome, Refusal, UncertainRecord } from './types';

/** Roles a coordinator may delegate to at runtime. `researcher` waits for conversation leases (M7 #36). */
export const DELEGATABLE_ROLES = ['reader', 'writer'] as const;
export type DelegatableRole = (typeof DELEGATABLE_ROLES)[number];

/**
 * What one delegation reserves from the coordinator's ledger (D6 dimensions).
 * Fixed by code; a request larger than what is left is refused (BUDGET_EXCEEDED).
 */
export const DELEGATED_CHILD_BUDGET: Readonly<Budget> = Object.freeze({ actions: 20, modelCalls: 40, activeMs: 10 * 60_000 });

/** Cost of one browser action in the ledger. Model calls and active time are enforced per task by `checkRunBudget` against the reserved budget. */
const ACTION_COST: Budget = { actions: 1, modelCalls: 0, activeMs: 0 };

/** Promoted results kept in project memory (as unverified hypotheses: only the user verifies memory). */
export const DELEGATED_RESULT_TTL_MS = 30 * 24 * 60 * 60_000;
export const DELEGATED_RESULT_TAG = 'delegated-result';

/** The sim pauses every running agent with this reason after a restart. */
const RESTART_REASON = 'Interrupted: the extension restarted.';

/** The task fields the service reads. */
export interface DelegatingTask {
  id: string;
  tabId?: number;
  ownedTabs?: number[];
  allowedDomains?: string[];
  mode: CapabilityGrant['executionMode'];
}

/** A failure of the log store (not a policy refusal). The tree is reopened, and so reconciled, on next use. */
export class DelegationStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DelegationStorageError';
  }
}

export interface DelegationServiceDeps {
  /** Called on first use only: no database is opened before a tree is used. */
  store: () => DelegationLogStore;
  now: () => number;
  /** Audit trail for delegations, uncertain decisions and invariant violations. */
  audit?: (entry: AuditEntry) => Promise<void>;
  /** M9 store for promoted results; written only when the orchestrator says memory is enabled. */
  memory?: Pick<MemoryStore, 'create'>;
  /** Redacts free text before it reaches the audit log. */
  redact?: (text: string) => string;
}

export interface DelegationGrant {
  grant: CapabilityGrant;
  budget: Budget;
}

export type ChildSettlement =
  | { kind: 'completed'; result?: DelegatedResult; promoted: boolean; note: string; parentStatus: AgentStatus | undefined }
  | { kind: 'failed'; disposition: ChildFailureDisposition | 'unclassified'; parentStatus: AgentStatus | undefined; uncertain?: UncertainRecord }
  | { kind: 'cancelled'; parentStatus: AgentStatus | undefined }
  | { kind: 'ignored'; reason: string };

/** Read-only view of a tree, for the background route (gate 5 renders it). */
export interface DelegationView {
  treeId: string;
  now: number;
  agents: Array<
    Pick<AgentNode, 'id' | 'parentId' | 'roleId' | 'depth' | 'status' | 'task' | 'reason'> & {
      remaining: Budget;
      grant: CapabilityGrant;
      /** Budget granted when the agent was created (gate 5 shows used/remaining against it). */
      granted: Budget;
      /** Charged to the ledger by the agent and its finished subtree. */
      spent: Budget;
      /** Reserved for its unfinished children. */
      reserved: Budget;
    }
  >;
  leases: Lease[];
  uncertain: UncertainRecord[];
  quarantined: string[];
}

const READ = new Set<string>(READ_TOOLS);
const WRITE = new Set<string>(WRITE_TOOLS);

/** Effect class of a browser action. Anything not known to be a read is treated as a page change. */
export function effectOf(action: BrowserAction): EffectClass {
  return READ.has(action.type) ? 'read' : 'browser.write';
}

/** The fields of an M8 classification a helper reports (tier and message are re-derived or not needed). */
export function reportedFailure(c: Pick<FailureClassification, 'class' | 'effect' | 'retrySafe' | 'code'>): ReportedFailure {
  return { class: c.class, effect: c.effect, retrySafe: c.retrySafe, code: c.code };
}

/**
 * M8 classification of an error that ended a helper task outside an action
 * result (budget used up, recovery gave up, an unexpected error). Uses the
 * existing taxonomy: an agent error is classified like a failed observation
 * (nothing was changed by it); anything else like a provider/internal error.
 */
export function classifyHelperError(err: unknown): ReportedFailure {
  if (err instanceof AgentError && err.code !== 'MODEL_ERROR' && err.code !== 'PROVIDER_NOT_CONFIGURED') {
    const result: ActionResult = { success: false, action: { type: 'snapshot' }, error: err.toActionError(), verification: { status: 'not_applicable', evidence: [] }, timestamp: 0, durationMs: 0 };
    return reportedFailure(classifyActionResult(result)!);
  }
  return reportedFailure(classifyProviderError(err));
}

/** What the user granted for a coordinator task: its tabs and sites, read and page-write tools; never `spend`. */
export function scopeForTask(task: DelegatingTask): TaskScope {
  const tabs = [...new Set([...(task.ownedTabs ?? []), ...(task.tabId !== undefined ? [task.tabId] : [])])].sort((a, b) => a - b);
  return {
    tools: [...READ_TOOLS, ...WRITE_TOOLS],
    effects: ['read', 'browser.write', 'external.write'],
    ...(task.allowedDomains?.length && { domains: [...task.allowedDomains] }),
    tabs,
    resources: [],
    executionMode: task.mode,
  };
}

/** The scope a log was created with, read back from its `createRoot` grant (roles are cut from it identically). */
function scopeOfGrant(g: CapabilityGrant): TaskScope {
  return { tools: [...g.tools], effects: [...g.effects], ...(g.domains !== undefined && { domains: [...g.domains] }), tabs: [...g.tabs], resources: [...g.resources], executionMode: g.executionMode };
}

const refusal = <T>(code: Refusal['code'], message: string): Outcome<T> => ({ ok: false, refusal: { code, message } });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class DelegationService {
  private storeInstance?: DelegationLogStore;
  private readonly trees = new Map<string, Promise<DurableDelegation | undefined>>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly d: DelegationServiceDeps) {}

  private get store(): DelegationLogStore {
    return (this.storeInstance ??= this.d.store());
  }

  /* ---------------------------------------------------------------- */
  /* Tree access                                                        */
  /* ---------------------------------------------------------------- */

  /** Runs `fn` after every earlier operation on the same tree (DurableDelegation takes one command at a time). */
  private serial<T>(treeId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(treeId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.queues.set(treeId, next);
    return next;
  }

  /**
   * Opens (and so reconciles) a tree's log. With `scope`, an empty log can be
   * started; without it, a tree that was never started is `undefined`.
   */
  private async open(treeId: string, scope?: TaskScope): Promise<{ d: DurableDelegation; report?: ReconcileResult } | undefined> {
    const cached = this.trees.get(treeId);
    if (cached) {
      const d = await cached;
      if (d) return { d };
    }
    let report: ReconcileResult | undefined;
    const opening = (async () => {
      let entries;
      try {
        entries = await this.store.load(treeId);
      } catch (e) {
        throw new DelegationStorageError(`The delegation log could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      const first = entries.find((e) => e.command.type === 'createRoot')?.command;
      const rootScope = first?.type === 'createRoot' ? scopeOfGrant(first.grant) : scope;
      if (!rootScope) return undefined;
      try {
        const opened = await DurableDelegation.open(this.store, treeId, adr014Roles(rootScope), ADR014_SIMULATION_OPTIONS);
        report = opened.report;
        return opened.delegation;
      } catch (e) {
        throw new DelegationStorageError(`The delegation log could not be reconciled: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    this.trees.set(treeId, opening);
    try {
      const d = await opening;
      if (!d) this.trees.delete(treeId);
      if (report?.uncertain.length) {
        for (const u of report.uncertain) await this.auditEvent(treeId, 'uncertain', 'blocked', `Command #${u.seq} (${u.commandType}) was interrupted by a restart; ${u.agents.length} agent(s) paused and ${u.resources.length} resource(s) held until the user decides.`);
      }
      return d ? { d, ...(report && { report }) } : undefined;
    } catch (e) {
      this.trees.delete(treeId);
      throw e;
    }
  }

  /** One command: the clock is moved to now first (a logged `tick`), then invariants are checked. */
  private async cmd(treeId: string, d: DurableDelegation, c: SimCommand): Promise<Outcome<unknown>> {
    try {
      const now = this.d.now();
      if (now > d.sim.now) await d.dispatch({ type: 'tick', to: Math.floor(now) });
      const res = await d.dispatch(c);
      const violations = checkInvariants(d.sim);
      if (violations.length) await this.auditInvariants(treeId, c.type, violations);
      return res;
    } catch (e) {
      // DurableDelegation refuses further commands after a failed save; reopening reconciles the log.
      this.trees.delete(treeId);
      throw new DelegationStorageError(`The delegation log could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Public API used by the orchestrator                                */
  /* ---------------------------------------------------------------- */

  /** Whether a tree has been started (opens the log; only called for tasks that belong to a tree). */
  async exists(treeId: string): Promise<boolean> {
    return this.serial(treeId, async () => !!(await this.open(treeId)));
  }

  /**
   * Starts the tree for a coordinator task if it has not been started: the
   * root grant is the task's scope as a coordinator may hold it, and its
   * budget is what is left of the task's run budget.
   */
  async ensureRoot(task: DelegatingTask, budget: Budget): Promise<Outcome<undefined>> {
    return this.serial(task.id, async () => {
      const scope = scopeForTask(task);
      const t = (await this.open(task.id, scope))!;
      if (t.d.sim.agents.has(task.id)) return { ok: true, value: undefined };
      const clean: Budget = { actions: Math.max(0, Math.floor(budget.actions)), modelCalls: Math.max(0, Math.floor(budget.modelCalls)), activeMs: Math.max(0, Math.floor(budget.activeMs)) };
      const res = await this.cmd(task.id, t.d, { type: 'createRoot', agentId: task.id, roleId: 'coordinator', grant: adr014RootGrant(scope), budget: clean });
      return res.ok ? { ok: true, value: undefined } : (res as Outcome<undefined>);
    });
  }

  /**
   * Delegates a subtask. The child grant is the role's (D1) on the parent's
   * working tab only, with no further delegation; the budget is
   * `DELEGATED_CHILD_BUDGET`. Limits (D3), the task label and the budget
   * reservation are enforced by the model; a refusal changes nothing.
   */
  async delegate(treeId: string, req: { parentId: AgentId; childId: AgentId; role: DelegatableRole; label: string; required: boolean; tabId?: number }): Promise<Outcome<DelegationGrant>> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return refusal<DelegationGrant>('UNKNOWN_AGENT', 'This task has not started delegating.');
      const parent = t.d.sim.agents.get(req.parentId);
      if (!parent) return refusal<DelegationGrant>('UNKNOWN_AGENT', `No agent ${req.parentId}.`);
      const role = t.d.sim.role(req.role);
      if (!role || !(DELEGATABLE_ROLES as readonly string[]).includes(req.role)) return refusal<DelegationGrant>('INVALID_INPUT', `Unknown helper role "${req.role}".`);
      const tabs = req.tabId !== undefined && parent.grant.tabs.includes(req.tabId) ? [req.tabId] : [];
      const grant: CapabilityGrant = { ...structuredClone(role.grant), tabs, resources: [], maxDelegationDepth: 0, maxChildren: 0 };
      const budget = { ...DELEGATED_CHILD_BUDGET };
      const res = await this.cmd(treeId, t.d, { type: 'delegate', parentId: req.parentId, agentId: req.childId, roleId: req.role, grant, budget, required: req.required, task: req.label });
      await this.auditEvent(treeId, `delegate:${req.role}`, res.ok ? 'success' : 'blocked', res.ok ? `Delegated task ${req.label} to ${req.childId} (${req.role}).` : `Delegation of ${req.label} refused (${res.refusal.code}): ${res.refusal.message}`, res.ok ? undefined : res.refusal.code);
      if (!res.ok) return res as Outcome<DelegationGrant>;
      const node = t.d.sim.agents.get(req.childId)!;
      return { ok: true, value: { grant: structuredClone(node.grant), budget: { ...node.budget.granted } } };
    });
  }

  /**
   * Checks and records one browser action of an agent in a tree, before it
   * runs. A page change needs the agent's lease on the tab (acquired or
   * renewed here, D4 TTL) and is presented with its fence. Refusals are
   * returned; nothing was done.
   */
  async beforeAction(treeId: string, agentId: AgentId, action: BrowserAction): Promise<Outcome<{ fence?: number }>> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return refusal<{ fence?: number }>('UNKNOWN_AGENT', 'This task has no delegation record.');
      const effect = effectOf(action);
      const tool = action.type;
      if (effect === 'read' || action.tabId === undefined || !WRITE.has(tool)) {
        const res = await this.cmd(treeId, t.d, { type: 'act', agentId, tool, effect, cost: ACTION_COST });
        return res.ok ? { ok: true, value: {} } : (res as Outcome<{ fence?: number }>);
      }
      const resource = `tab:${action.tabId}`;
      // Only an agent that may write this tab asks for its lease (a coordinator never writes itself).
      const self = t.d.sim.role(t.d.sim.agents.get(agentId)?.roleId ?? '')?.self;
      if (self?.tools && !self.tools.includes(tool)) {
        const res = await this.cmd(treeId, t.d, { type: 'act', agentId, tool, effect, cost: ACTION_COST, resource, fence: 0 });
        return res as Outcome<{ fence?: number }>;
      }
      const lease = await this.cmd(treeId, t.d, { type: 'acquire', agentId, resource, ttlMs: ADR014_LEASE_TTL_MS.tab });
      if (!lease.ok) return lease as Outcome<{ fence?: number }>;
      const fence = (lease.value as Lease).fence;
      const res = await this.cmd(treeId, t.d, { type: 'act', agentId, tool, effect, cost: ACTION_COST, resource, fence });
      return res.ok ? { ok: true, value: { fence } } : (res as Outcome<{ fence?: number }>);
    });
  }

  /**
   * A child task ended. Completed: its result is reported (always an
   * unverified hypothesis with provenance), the child completes, and the
   * parent verifies and promotes it only with `verifiable` evidence (every
   * step of the child passed the result verifier). Failed: the M8
   * classification is reported and ADR-014 D2 decides. Stopped: cancelled.
   */
  async childEnded(
    treeId: string,
    child: { id: AgentId; parentId: AgentId; status: 'completed' | 'failed' | 'stopped'; reason: string; failure?: ReportedFailure; result?: { title: string; content: string }; verifiable?: boolean },
  ): Promise<ChildSettlement> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return { kind: 'ignored', reason: 'no delegation record' };
      const sim = t.d.sim;
      const node = sim.agents.get(child.id);
      if (!node) return { kind: 'ignored', reason: 'unknown agent' };
      if (sim.isTerminal(child.id)) return { kind: 'ignored', reason: `agent already ${node.status}` };
      const parentStatus = () => sim.agents.get(child.parentId)?.status;
      if (child.status === 'stopped') {
        // Gate 6: stopping a helper is the user's "stop" decision on every open uncertain command that touched only
        // its subtree. Otherwise the record outlives the helper, and the tree can complete with a decision never made.
        const inSubtree = (id: AgentId): boolean => {
          for (let a = sim.agents.get(id); a; a = a.parentId !== undefined ? sim.agents.get(a.parentId) : undefined) if (a.id === child.id) return true;
          return false;
        };
        for (const u of [...sim.uncertain.values()].filter((r) => r.agents.length > 0 && r.agents.every(inSubtree)).sort((a, b) => a.seq - b.seq)) {
          const res = await this.cmd(treeId, t.d, { type: 'resolveUncertain', seq: u.seq, decision: 'stop' });
          await this.auditEvent(treeId, 'resolveUncertain', res.ok ? 'success' : 'failure', `The user stopped helper ${child.id}, so uncertain command #${u.seq} (${u.commandType}) was resolved as stop.`);
        }
        if (!sim.isTerminal(child.id)) await this.cmd(treeId, t.d, { type: 'cancel', agentId: child.id, reason: 'stopped by the user' });
        return { kind: 'cancelled', parentStatus: parentStatus() };
      }
      if (child.status === 'failed') {
        if (!child.failure) {
          await this.cmd(treeId, t.d, { type: 'fail', agentId: child.id, reason: clip(child.reason, 300) });
          return { kind: 'failed', disposition: 'unclassified', parentStatus: parentStatus() };
        }
        const before = new Set(sim.uncertain.keys());
        const res = await this.cmd(treeId, t.d, { type: 'fail', agentId: child.id, reason: clip(child.reason, 300), failure: child.failure });
        if (!res.ok) {
          // A malformed classification is refused; the failure is then reported unclassified (role policy).
          await this.cmd(treeId, t.d, { type: 'fail', agentId: child.id, reason: clip(child.reason, 300) });
          return { kind: 'failed', disposition: 'unclassified', parentStatus: parentStatus() };
        }
        const uncertain = [...sim.uncertain.values()].find((u) => !before.has(u.seq));
        return { kind: 'failed', disposition: res.value as ChildFailureDisposition, parentStatus: parentStatus(), ...(uncertain && { uncertain }) };
      }
      // Completed. A child paused by a restart was resumed with its task.
      await this.resumeChain(treeId, t.d, child.id);
      let result: DelegatedResult | undefined;
      let note = 'The helper returned no result.';
      if (child.result) {
        const input = { id: `r-${child.id}`.slice(0, 64), kind: 'observation' as const, title: clip(child.result.title, MEMORY_LIMITS.title), content: clip(child.result.content, MEMORY_LIMITS.content), evidenceRefs: [child.id] };
        const rep = await this.cmd(treeId, t.d, { type: 'report', agentId: child.id, result: input });
        if (rep.ok) result = rep.value as DelegatedResult;
        else note = `The helper's result was refused (${rep.refusal.code}): ${rep.refusal.message}`;
      }
      const done = await this.cmd(treeId, t.d, { type: 'complete', agentId: child.id });
      if (!done.ok) return { kind: 'ignored', reason: done.refusal.message };
      let promoted = false;
      if (result) {
        note = 'The helper result is unverified (a step was accepted on its own word), so it is not used.';
        if (child.verifiable) {
          const resultId = result.record.id;
          const v = await this.cmd(treeId, t.d, {
            type: 'verifyResult',
            agentId: child.parentId,
            resultId,
            evidence: [{ kind: 'task_outcome', ref: child.id, summary: 'The helper task completed and every step passed the result verifier.', observedAt: sim.now }],
          });
          if (v.ok) {
            const p = await this.cmd(treeId, t.d, { type: 'promote', agentId: child.parentId, resultId });
            promoted = p.ok;
            note = p.ok ? 'Verified and promoted.' : `Not promoted (${p.refusal.code}): ${p.refusal.message}`;
          } else note = `Not verified (${v.refusal.code}): ${v.refusal.message}`;
          result = sim.results.get(resultId);
        }
      }
      return { kind: 'completed', ...(result && { result: structuredClone(result) }), promoted, note, parentStatus: parentStatus() };
    });
  }

  /** The root task ended: its tree ends with it (live children cancelled, leases released). */
  async rootEnded(treeId: string, status: 'completed' | 'failed' | 'stopped', reason: string): Promise<void> {
    await this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t || t.d.sim.isTerminal(treeId)) return;
      if (status === 'completed') {
        const r = await this.cmd(treeId, t.d, { type: 'complete', agentId: treeId });
        if (r.ok) return;
      }
      if (status === 'failed') {
        await this.cmd(treeId, t.d, { type: 'fail', agentId: treeId, reason: clip(reason, 300) });
        return;
      }
      // Gate 6: the user stopped the whole task, which is their decision on every uncertain command still open in it;
      // otherwise the ended tree keeps asking for a decision that can no longer matter.
      for (const seq of status === 'stopped' ? [...t.d.sim.uncertain.keys()].sort((a, b) => a - b) : []) {
        const res = await this.cmd(treeId, t.d, { type: 'resolveUncertain', seq, decision: 'stop' });
        await this.auditEvent(treeId, 'resolveUncertain', res.ok ? 'success' : 'failure', `The user stopped the task, so uncertain command #${seq} was resolved as stop.`);
      }
      if (!t.d.sim.isTerminal(treeId)) await this.cmd(treeId, t.d, { type: 'cancel', agentId: treeId, reason: clip(reason || 'stopped by the user', 300) });
    });
  }

  /** Cancels an agent and its subtree (the user stopped its task). */
  async cancel(treeId: string, agentId: AgentId, reason: string): Promise<void> {
    await this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t || t.d.sim.isTerminal(agentId)) return;
      await this.cmd(treeId, t.d, { type: 'cancel', agentId, reason: clip(reason, 300) });
    });
  }

  /**
   * The user resumed (or answered) an agent's task. Refused with
   * UNCERTAIN_PENDING while an uncertain command touching it is unresolved.
   * Ancestors paused only by the restart are resumed with it.
   */
  async resume(treeId: string, agentId: AgentId): Promise<Outcome<undefined>> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return { ok: true, value: undefined };
      const open = t.d.sim.uncertainFor(agentId);
      if (open.length) return refusal<undefined>('UNCERTAIN_PENDING', `Needs your decision first: ${open[0]!.message} (uncertain command #${open[0]!.seq}).`);
      const a = t.d.sim.agents.get(agentId);
      if (!a || t.d.sim.isTerminal(agentId)) return { ok: true, value: undefined };
      if (a.status === 'awaiting_user') {
        const r = await this.cmd(treeId, t.d, { type: 'resume', agentId });
        if (!r.ok) return r as Outcome<undefined>;
      }
      await this.resumeChain(treeId, t.d, agentId);
      return { ok: true, value: undefined };
    });
  }

  /** Resumes ancestors that only the restart paused, so a resumed child can report to a running parent. */
  private async resumeChain(treeId: string, d: DurableDelegation, agentId: AgentId): Promise<void> {
    let p = d.sim.agents.get(agentId)?.parentId;
    while (p !== undefined) {
      const a = d.sim.agents.get(p);
      if (!a) return;
      if (a.status === 'awaiting_user' && a.reason?.startsWith(RESTART_REASON) && !d.sim.uncertainFor(p).length) await this.cmd(treeId, d, { type: 'resume', agentId: p });
      p = a.parentId;
    }
  }

  /** A person's decision on an uncertain command: `continue` lifts the hold; `stop` also cancels what it touched. */
  async resolveUncertain(treeId: string, seq: number, decision: 'continue' | 'stop'): Promise<Outcome<UncertainRecord>> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return refusal<UncertainRecord>('UNKNOWN_AGENT', 'This task has no delegation record.');
      const rec = t.d.sim.uncertain.get(seq);
      if (!rec) return refusal<UncertainRecord>('INVALID_INPUT', `Command #${seq} is not waiting for a decision.`);
      const res = await this.cmd(treeId, t.d, { type: 'resolveUncertain', seq, decision });
      await this.auditEvent(treeId, 'resolveUncertain', res.ok ? 'success' : 'failure', `The user chose to ${decision} after uncertain command #${seq} (${rec.commandType}).`);
      return res.ok ? { ok: true, value: structuredClone(rec) } : (res as Outcome<UncertainRecord>);
    });
  }

  /** Unresolved uncertain commands of a tree (reconciling it first if needed). */
  async uncertain(treeId: string): Promise<UncertainRecord[]> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      return t ? [...t.d.sim.uncertain.values()].map((u) => structuredClone(u)) : [];
    });
  }

  /** Reopens and reconciles a tree's log (worker start). */
  async reconcile(treeId: string): Promise<{ uncertain: UncertainRecord[]; paused: AgentId[]; abandoned: number[] } | undefined> {
    return this.serial(treeId, async () => {
      this.trees.delete(treeId);
      const t = await this.open(treeId);
      if (!t) return undefined;
      return { uncertain: [...t.d.sim.uncertain.values()].map((u) => structuredClone(u)), paused: t.report?.paused ?? [], abandoned: t.report?.abandoned ?? [] };
    });
  }

  /** Status of an agent in its tree, if the tree exists. */
  async agentStatus(treeId: string, agentId: AgentId): Promise<AgentStatus | undefined> {
    return this.serial(treeId, async () => (await this.open(treeId))?.d.sim.agents.get(agentId)?.status);
  }

  async view(treeId: string): Promise<DelegationView | undefined> {
    return this.serial(treeId, async () => {
      const t = await this.open(treeId);
      if (!t) return undefined;
      const sim = t.d.sim;
      return {
        treeId,
        now: sim.now,
        agents: [...sim.agents.values()].map((a) => ({
          id: a.id,
          ...(a.parentId !== undefined && { parentId: a.parentId }),
          roleId: a.roleId,
          depth: a.depth,
          status: a.status,
          ...(a.task !== undefined && { task: a.task }),
          ...(a.reason !== undefined && { reason: a.reason }),
          remaining: remaining(a.budget),
          grant: structuredClone(a.grant),
          granted: { ...a.budget.granted },
          spent: totalSpent(a.budget),
          reserved: { ...a.budget.reserved },
        })),
        leases: [...sim.leases.leases.values()].map((l) => ({ ...l })),
        uncertain: [...sim.uncertain.values()].map((u) => structuredClone(u)),
        quarantined: [...sim.quarantine.keys()].sort(),
      };
    });
  }

  /**
   * Writes a promoted result to project memory, with its provenance, as an
   * unverified hypothesis (the store ignores any status; only the user
   * verifies memory). The caller checks `memory.enabled`. Never throws.
   */
  async persistPromoted(result: DelegatedResult, projectId: string): Promise<boolean> {
    if (!this.d.memory || result.promotedAt === undefined) return false;
    const retention: RetentionPolicy = { kind: 'ttl', expiresAt: this.d.now() + DELEGATED_RESULT_TTL_MS };
    try {
      await this.d.memory.create({ ...toNewMemoryRecord(result, projectId, retention), tags: [DELEGATED_RESULT_TAG] });
      return true;
    } catch {
      return false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Audit                                                              */
  /* ---------------------------------------------------------------- */

  private async auditInvariants(treeId: string, command: string, violations: string[]): Promise<void> {
    const redact = this.d.redact ?? ((s: string) => s);
    await this.append({
      timestamp: this.d.now(),
      executionId: treeId,
      initiator: 'agent',
      actionType: 'delegation',
      action: { event: 'invariant_violation', command, violations: violations.slice(0, 20).map((v) => clip(redact(v), 300)) },
      risk: 'sensitive',
      outcome: 'failure',
      errorCode: 'DELEGATION_INVARIANT',
    });
  }

  private async auditEvent(treeId: string, event: string, outcome: AuditEntry['outcome'], message: string, errorCode?: string): Promise<void> {
    const redact = this.d.redact ?? ((s: string) => s);
    await this.append({ timestamp: this.d.now(), executionId: treeId, initiator: 'agent', actionType: 'delegation', action: { event, message: clip(redact(message), 500) }, risk: 'low', outcome, ...(errorCode && { errorCode }) });
  }

  private async append(entry: AuditEntry): Promise<void> {
    try {
      await this.d.audit?.(entry);
    } catch {
      // The audit trail is best effort here; delegation state is already durable.
    }
  }
}

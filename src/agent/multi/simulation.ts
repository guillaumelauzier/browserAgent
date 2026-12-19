/**
 * Deterministic in-memory simulation of a delegation tree (M10, issue #11).
 *
 * Not wired into the extension. It is the executable form of the contracts
 * in docs/MULTI-AGENT-ORCHESTRATION.md: every command is validated by
 * deterministic policy (never by a model), the intent is appended to the
 * log before state changes, and replaying the log reproduces the state.
 * There is no randomness and no wall clock: time only moves through `tick`.
 *
 * Restart handling (rollout gate 2): a command whose intent was persisted but
 * whose outcome was not is settled by `dispatchUncertain` (re-applied
 * conservatively, its agents paused and its resources quarantined) or
 * `abandon` (internal bookkeeping, not applied); see reconcile.ts.
 */
import type { ActionType } from '../../shared/types/actions';
import { addBudget, exceededDimension, isValidBudget, newLedger, remaining, subBudget, totalSpent } from './budget';
import { checkDelegatedGrant, intersectGrants, validateGrant } from './capabilities';
import { acquireLease, checkFence, expireLeases, newLeaseState, orderContenders, releaseAllHeldBy, releaseLease, type LeaseState } from './leases';
import {
  TERMINAL_AGENT_STATUSES,
  type AgentId,
  type AgentNode,
  type AgentRole,
  type AgentStatus,
  type Budget,
  type CapabilityGrant,
  type EffectClass,
  type Lease,
  type LeaseRequest,
  type Outcome,
  type Refusal,
  type ResourceKey,
  type UncertainRecord,
} from './types';

export type SimCommand =
  | { type: 'createRoot'; agentId: AgentId; roleId: string; grant: CapabilityGrant; budget: Budget }
  | { type: 'delegate'; parentId: AgentId; agentId: AgentId; roleId: string; grant: CapabilityGrant; budget: Budget; required?: boolean }
  | { type: 'acquire'; agentId: AgentId; resource: ResourceKey; ttlMs: number }
  | { type: 'arbitrate'; requests: LeaseRequest[] }
  | { type: 'release'; agentId: AgentId; resource: ResourceKey }
  | { type: 'act'; agentId: AgentId; tool: ActionType; effect: EffectClass; cost: Budget; resource?: ResourceKey; fence?: number }
  | { type: 'tick'; to: number }
  | { type: 'complete'; agentId: AgentId }
  | { type: 'fail'; agentId: AgentId; reason: string }
  | { type: 'cancel'; agentId: AgentId; reason: string }
  | { type: 'resume'; agentId: AgentId }
  /** The worker restarted: every running agent pauses until the user resumes it. */
  | { type: 'restart' }
  /** A person's decision about an uncertain command: continue (state checked) or stop the agents it touched. */
  | { type: 'resolveUncertain'; seq: number; decision: 'continue' | 'stop' };

/**
 * Commands that can have an effect outside the simulation (a task started, a
 * lease used, a page or external resource changed). If one was interrupted
 * between intent and outcome it is uncertain; every other command is internal
 * bookkeeping and is abandoned (not applied) instead.
 */
export const EXTERNAL_EFFECT_COMMANDS: ReadonlySet<SimCommand['type']> = new Set(['createRoot', 'delegate', 'acquire', 'arbitrate', 'act']);

export type SimEvent =
  | { type: 'agent_started'; agentId: AgentId; parentId?: AgentId }
  | { type: 'agent_ended'; agentId: AgentId; status: AgentStatus; reason?: string }
  | { type: 'agent_escalated'; agentId: AgentId; reason: string }
  | { type: 'agent_resumed'; agentId: AgentId }
  | { type: 'lease_acquired'; lease: Lease }
  | { type: 'lease_refused'; agentId: AgentId; resource: ResourceKey; code: Refusal['code'] }
  | { type: 'lease_released'; agentId: AgentId; resource: ResourceKey; why: 'released' | 'expired' | 'agent_ended' }
  | { type: 'action'; agentId: AgentId; tool: ActionType; resource?: ResourceKey; fence?: number }
  | { type: 'agent_paused'; agentId: AgentId; reason: string }
  | { type: 'uncertain'; seq: number; agents: AgentId[]; resources: ResourceKey[] }
  | { type: 'uncertain_resolved'; seq: number; decision: 'continue' | 'stop' };

/** Write-ahead record: the intent is logged before it is applied. */
export interface LogEntry {
  seq: number;
  at: number;
  command: SimCommand;
  /**
   * Filled in after validation; a refused command changes no state. Missing
   * only in a durable log whose worker stopped before the outcome was saved;
   * restart reconciliation then records `uncertain` or `abandoned`.
   */
  outcome?: LogOutcome;
  refusal?: Refusal['code'];
}

export type LogOutcome = 'applied' | 'refused' | 'uncertain' | 'abandoned';

export interface SimulationOptions {
  /**
   * Maximum lease TTL per resource kind (the part of the key before ':').
   * When set, a kind missing from the table cannot be leased at all
   * (ADR-014 D4: research conversations wait for the M7 lease work).
   */
  leaseTtlMs?: Readonly<Record<string, number>>;
}

const refuse = <T>(code: Refusal['code'], message: string): Outcome<T> => ({ ok: false, refusal: { code, message } });
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class MultiAgentSimulation {
  readonly agents = new Map<AgentId, AgentNode>();
  readonly leases: LeaseState = newLeaseState();
  readonly log: LogEntry[] = [];
  readonly events: SimEvent[] = [];
  /** Unresolved uncertain commands by log seq. */
  readonly uncertain = new Map<number, UncertainRecord>();
  /** Resources no one may lease (or renew) until the uncertain command (seq) is resolved. */
  readonly quarantine = new Map<ResourceKey, number>();
  private readonly roles: ReadonlyMap<string, AgentRole>;
  private clock: number;

  constructor(roles: readonly AgentRole[], startAt = 0, private readonly options: SimulationOptions = {}) {
    this.roles = new Map(roles.map((r) => [r.id, r]));
    this.clock = startAt;
  }

  role(id: string): AgentRole | undefined {
    return this.roles.get(id);
  }

  get now(): number {
    return this.clock;
  }

  /** Rebuilds a simulation from a log; outcomes must match exactly. */
  static replay(roles: readonly AgentRole[], log: readonly LogEntry[], startAt = 0, options: SimulationOptions = {}): MultiAgentSimulation {
    const sim = new MultiAgentSimulation(roles, startAt, options);
    for (const entry of log) sim.replayEntry(entry);
    return sim;
  }

  /** Re-applies one settled log entry; throws if it does not reproduce exactly. */
  replayEntry(entry: LogEntry): void {
    const diverged = (got: string) => new Error(`Replay diverged at seq ${entry.seq}: expected ${entry.outcome ?? 'an outcome'}, got ${got}`);
    if (entry.seq !== this.log.length + 1) throw diverged(`seq ${this.log.length + 1}`);
    if (entry.at !== this.clock) throw diverged(`clock ${this.clock}`);
    let outcome: LogOutcome | undefined;
    switch (entry.outcome) {
      case 'applied':
      case 'refused':
        outcome = this.dispatch(entry.command).ok ? 'applied' : 'refused';
        break;
      case 'uncertain':
        this.dispatchUncertain(entry.command);
        outcome = this.log[this.log.length - 1]!.outcome;
        break;
      case 'abandoned':
        this.abandon(entry.command);
        outcome = 'abandoned';
        break;
      default:
        throw diverged('an unsettled entry (reconcile the log first)');
    }
    if (outcome !== entry.outcome) throw diverged(String(outcome));
  }

  dispatch(command: SimCommand): Outcome<unknown> {
    const entry = this.begin(command);
    const res = this.apply(command);
    entry.outcome = res.ok ? 'applied' : 'refused';
    if (!res.ok) entry.refusal = res.refusal.code;
    return res;
  }

  private begin(command: SimCommand): LogEntry {
    const entry: LogEntry = { seq: this.log.length + 1, at: this.clock, command: structuredClone(command) };
    this.log.push(entry);
    return entry;
  }

  /**
   * Settles an external-effect command that was interrupted between intent
   * and outcome. Validation is deterministic and happens before any effect,
   * so a command that would be refused now was refused then. Otherwise it is
   * applied conservatively (the child exists, the fence is consumed, the cost
   * is charged), every agent it touched is paused and every resource it
   * touched is quarantined until a person decides. Nothing is retried.
   */
  dispatchUncertain(command: SimCommand): Outcome<UncertainRecord | undefined> {
    if (!EXTERNAL_EFFECT_COMMANDS.has(command.type)) throw new Error(`${command.type} has no external effect; abandon it instead.`);
    const entry = this.begin(command);
    const before = this.events.length;
    const res = this.apply(command);
    if (!res.ok) {
      entry.outcome = 'refused';
      entry.refusal = res.refusal.code;
      return res;
    }
    const agents = new Set<AgentId>();
    const resources = new Set<ResourceKey>();
    for (const ev of this.events.slice(before)) {
      if (ev.type === 'agent_started') agents.add(ev.agentId);
      else if (ev.type === 'lease_acquired') {
        agents.add(ev.lease.holder);
        resources.add(ev.lease.resource);
      } else if (ev.type === 'action') {
        agents.add(ev.agentId);
        if (ev.resource !== undefined) resources.add(ev.resource);
      }
    }
    if (!agents.size && !resources.size) {
      // Nothing was granted or done (e.g. every arbitration request refused).
      entry.outcome = 'applied';
      return { ok: true, value: undefined };
    }
    entry.outcome = 'uncertain';
    const sortedAgents = [...agents].sort();
    const sortedResources = [...resources].sort();
    const rec: UncertainRecord = {
      seq: entry.seq,
      commandType: command.type,
      agents: sortedAgents,
      resources: sortedResources,
      fences: Object.fromEntries(sortedResources.map((r) => [r, this.leases.fences.get(r) ?? 0])),
      message: `Command #${entry.seq} (${command.type}) was interrupted by a restart, so it may or may not have taken effect. Check, then continue or stop.`,
    };
    this.uncertain.set(entry.seq, rec);
    for (const r of sortedResources) this.quarantine.set(r, entry.seq);
    for (const id of sortedAgents) {
      const a = this.agents.get(id);
      if (a && a.status === 'running') {
        a.status = 'awaiting_user';
        a.reason = rec.message;
      }
    }
    this.events.push({ type: 'uncertain', seq: entry.seq, agents: sortedAgents, resources: sortedResources });
    return { ok: true, value: rec };
  }

  /** Records an interrupted internal command as not applied. It changes no state and is not retried. */
  abandon(command: SimCommand): void {
    if (EXTERNAL_EFFECT_COMMANDS.has(command.type)) throw new Error(`${command.type} may have had an external effect; it is uncertain, not abandoned.`);
    this.begin(command).outcome = 'abandoned';
  }

  /** Unresolved uncertain records that touched this agent. */
  uncertainFor(id: AgentId): UncertainRecord[] {
    return [...this.uncertain.values()].filter((u) => u.agents.includes(id));
  }

  isTerminal(id: AgentId): boolean {
    const a = this.agents.get(id);
    return !a || TERMINAL_AGENT_STATUSES.includes(a.status);
  }

  activeChildren(a: AgentNode): AgentNode[] {
    return a.children.map((c) => this.agents.get(c)!).filter((c) => !TERMINAL_AGENT_STATUSES.includes(c.status));
  }

  private apply(c: SimCommand): Outcome<unknown> {
    switch (c.type) {
      case 'createRoot':
        return this.createRoot(c);
      case 'delegate':
        return this.delegate(c);
      case 'acquire':
        return this.acquire(c.agentId, c.resource, c.ttlMs);
      case 'arbitrate':
        return this.arbitrate(c.requests);
      case 'release': {
        const a = this.live(c.agentId);
        if (!a.ok) return a;
        if (!releaseLease(this.leases, c.resource, c.agentId)) return refuse('LEASE_NOT_HELD', `${c.agentId} does not hold ${c.resource}.`);
        this.events.push({ type: 'lease_released', agentId: c.agentId, resource: c.resource, why: 'released' });
        return { ok: true, value: undefined };
      }
      case 'act':
        return this.act(c);
      case 'tick':
        return this.tick(c.to);
      case 'complete':
        return this.complete(c.agentId);
      case 'fail': {
        const a = this.live(c.agentId);
        if (!a.ok) return a;
        this.failAgent(a.value, c.reason, [a.value.id]);
        return { ok: true, value: undefined };
      }
      case 'cancel': {
        const a = this.live(c.agentId);
        if (!a.ok) return a;
        this.cancelSubtree(a.value, c.reason);
        return { ok: true, value: undefined };
      }
      case 'resume': {
        const a = this.live(c.agentId);
        if (!a.ok) return a;
        if (a.value.status !== 'awaiting_user') return refuse('INVALID_INPUT', `${c.agentId} is not waiting for the user.`);
        const open = this.uncertainFor(c.agentId);
        if (open.length) return refuse('UNCERTAIN_PENDING', `${c.agentId} has an unresolved uncertain command (#${open[0]!.seq}).`);
        a.value.status = 'running';
        delete a.value.reason;
        this.events.push({ type: 'agent_resumed', agentId: c.agentId });
        return { ok: true, value: undefined };
      }
      case 'restart':
        return this.restart();
      case 'resolveUncertain':
        return this.resolveUncertain(c.seq, c.decision);
    }
  }

  private restart(): Outcome<AgentId[]> {
    const paused = [...this.agents.values()].filter((a) => a.status === 'running').map((a) => a.id).sort();
    const reason = 'Interrupted: the extension restarted. Resume to continue.';
    for (const id of paused) {
      const a = this.agents.get(id)!;
      a.status = 'awaiting_user';
      a.reason = reason;
      this.events.push({ type: 'agent_paused', agentId: id, reason });
    }
    return { ok: true, value: paused };
  }

  private resolveUncertain(seq: number, decision: 'continue' | 'stop'): Outcome<undefined> {
    const rec = this.uncertain.get(seq);
    if (!rec) return refuse('INVALID_INPUT', `Command #${seq} is not waiting for a decision.`);
    this.uncertain.delete(seq);
    for (const r of rec.resources) if (this.quarantine.get(r) === seq) this.quarantine.delete(r);
    for (const id of rec.agents) {
      const a = this.agents.get(id);
      if (!a || TERMINAL_AGENT_STATUSES.includes(a.status)) continue;
      if (decision === 'stop') this.cancelSubtree(a, `stopped by the user after uncertain command #${seq}`);
      else if (a.status === 'awaiting_user' && a.reason === rec.message && !this.uncertainFor(id).length) {
        a.status = 'running';
        delete a.reason;
        this.events.push({ type: 'agent_resumed', agentId: id });
      }
    }
    this.events.push({ type: 'uncertain_resolved', seq, decision });
    return { ok: true, value: undefined };
  }

  /** ADR-014 D1/D3 role limits on an effective grant: resource count and exclusive holders. */
  private roleLimits(agentId: AgentId, role: AgentRole, grant: CapabilityGrant): Outcome<undefined> {
    if (role.maxResources !== undefined && grant.resources.length > role.maxResources) {
      return refuse('DELEGATION_LIMIT', `A ${role.id} may hold at most ${role.maxResources} resource(s); ${agentId} would hold ${grant.resources.length}.`);
    }
    if (role.exclusiveResources) {
      for (const other of this.agents.values()) {
        if (TERMINAL_AGENT_STATUSES.includes(other.status) || !this.roles.get(other.roleId)?.exclusiveResources) continue;
        const shared = grant.resources.filter((r) => other.grant.resources.includes(r));
        if (shared.length) return refuse('DELEGATION_LIMIT', `${other.id} (${other.roleId}) already holds ${shared.join(', ')}; one at a time.`);
      }
    }
    return { ok: true, value: undefined };
  }

  private live(id: AgentId): Outcome<AgentNode> {
    const a = this.agents.get(id);
    if (!a) return refuse('UNKNOWN_AGENT', `No agent ${id}.`);
    if (TERMINAL_AGENT_STATUSES.includes(a.status)) return refuse('AGENT_TERMINAL', `${id} has already ${a.status === 'cancelled' ? 'been cancelled' : a.status}.`);
    return { ok: true, value: a };
  }

  private newAgentChecks(agentId: AgentId, roleId: string, grant: CapabilityGrant, budget: Budget): Outcome<AgentRole> {
    if (!ID.test(agentId)) return refuse('INVALID_INPUT', `Invalid agent id "${agentId}".`);
    if (this.agents.has(agentId)) return refuse('INVALID_INPUT', `Agent id ${agentId} is already used.`);
    const role = this.roles.get(roleId);
    if (!role) return refuse('INVALID_INPUT', `Unknown role "${roleId}".`);
    const invalid = validateGrant(grant);
    if (invalid) return { ok: false, refusal: invalid };
    if (!isValidBudget(budget)) return refuse('INVALID_INPUT', 'Budget values must be non-negative integers.');
    return { ok: true, value: role };
  }

  private createRoot(c: Extract<SimCommand, { type: 'createRoot' }>): Outcome<AgentNode> {
    const checked = this.newAgentChecks(c.agentId, c.roleId, c.grant, c.budget);
    if (!checked.ok) return checked;
    const role = checked.value;
    // The root's grant is what the user granted, capped by the role.
    const grant = intersectGrants(role.grant, c.grant);
    const limits = this.roleLimits(c.agentId, role, grant);
    if (!limits.ok) return limits;
    const node = this.addNode(c.agentId, undefined, role, grant, c.budget, 0);
    return { ok: true, value: node };
  }

  private delegate(c: Extract<SimCommand, { type: 'delegate' }>): Outcome<AgentNode> {
    const p = this.live(c.parentId);
    if (!p.ok) return p;
    const parent = p.value;
    if (parent.status !== 'running') return refuse('DELEGATION_LIMIT', `${parent.id} is ${parent.status} and cannot delegate.`);
    const checked = this.newAgentChecks(c.agentId, c.roleId, c.grant, c.budget);
    if (!checked.ok) return checked;
    if (parent.grant.maxDelegationDepth < 1) return refuse('DELEGATION_LIMIT', `${parent.id} may not delegate further.`);
    if (this.activeChildren(parent).length >= parent.grant.maxChildren) {
      return refuse('DELEGATION_LIMIT', `${parent.id} already has ${parent.grant.maxChildren} active child agent(s).`);
    }
    const expansion = checkDelegatedGrant(parent.grant, c.grant);
    if (expansion) return { ok: false, refusal: expansion };
    const short = exceededDimension(c.budget, remaining(parent.budget));
    if (short) return refuse('BUDGET_EXCEEDED', `${parent.id} has only ${remaining(parent.budget)[short]} ${short} left to delegate.`);
    // The role can only narrow the already-checked grant further.
    const role = checked.value;
    const grant = intersectGrants(role.grant, c.grant);
    const limits = this.roleLimits(c.agentId, role, grant);
    if (!limits.ok) return limits;
    parent.budget.reserved = addBudget(parent.budget.reserved, c.budget);
    const node = this.addNode(c.agentId, parent, role, grant, c.budget, parent.depth + 1);
    if (role.asChild) node.failurePolicy = c.required && role.asChild.whenRequired ? role.asChild.whenRequired : role.asChild.onFailure;
    return { ok: true, value: node };
  }

  private addNode(id: AgentId, parent: AgentNode | undefined, role: AgentRole, grant: CapabilityGrant, budget: Budget, depth: number): AgentNode {
    const node: AgentNode = {
      id,
      ...(parent && { parentId: parent.id }),
      roleId: role.id,
      depth,
      grant: structuredClone(grant),
      onChildFailure: role.onChildFailure,
      status: 'running',
      budget: newLedger(budget),
      children: [],
    };
    this.agents.set(id, node);
    parent?.children.push(id);
    this.events.push({ type: 'agent_started', agentId: id, ...(parent && { parentId: parent.id }) });
    return node;
  }

  private granted(a: AgentNode, resource: ResourceKey): boolean {
    const tab = /^tab:(\d+)$/.exec(resource);
    if (tab) return a.grant.tabs.includes(Number(tab[1]));
    return a.grant.resources.includes(resource);
  }

  private acquire(agentId: AgentId, resource: ResourceKey, ttlMs: number): Outcome<Lease> {
    const a = this.live(agentId);
    if (!a.ok) return a;
    if (!this.granted(a.value, resource)) return refuse('NOT_GRANTED', `${agentId} was not granted ${resource}.`);
    const blocking = this.quarantine.get(resource);
    if (blocking !== undefined) return refuse('UNCERTAIN_PENDING', `${resource} is on hold until uncertain command #${blocking} is resolved.`);
    const table = this.options.leaseTtlMs;
    if (table) {
      const kind = resource.slice(0, resource.indexOf(':'));
      const max = Object.prototype.hasOwnProperty.call(table, kind) ? table[kind] : undefined;
      if (max === undefined) return refuse('NOT_GRANTED', `No lease policy for ${kind} resources yet.`);
      if (ttlMs > max) return refuse('INVALID_INPUT', `Lease TTL ${ttlMs} ms exceeds the ${max} ms allowed for ${kind}.`);
    }
    const res = acquireLease(this.leases, { resource, agentId, ttlMs }, this.clock);
    if (res.ok) this.events.push({ type: 'lease_acquired', lease: res.value });
    else this.events.push({ type: 'lease_refused', agentId, resource, code: res.refusal.code });
    return res;
  }

  /**
   * Simultaneous lease requests: processed in the deterministic contender
   * order, so the result never depends on arrival order. Applied as long as
   * at least the batch itself is valid; per-request results are returned.
   */
  private arbitrate(requests: LeaseRequest[]): Outcome<Array<{ request: LeaseRequest; result: Outcome<Lease> }>> {
    // Priority comes from the role when it defines one; the request's value is then ignored (ADR-014 D5).
    const withDepth = requests.map((r) => {
      const a = this.agents.get(r.agentId);
      const fromRole = a ? this.roles.get(a.roleId)?.priority : undefined;
      return { ...r, priority: fromRole ?? r.priority, depth: a?.depth ?? Number.MAX_SAFE_INTEGER };
    });
    const results = orderContenders(withDepth).map(({ depth: _depth, ...request }) => ({ request, result: this.acquire(request.agentId, request.resource, request.ttlMs) }));
    return { ok: true, value: results };
  }

  private act(c: Extract<SimCommand, { type: 'act' }>): Outcome<undefined> {
    const a = this.live(c.agentId);
    if (!a.ok) return a;
    const agent = a.value;
    if (agent.status !== 'running') return refuse('AGENT_TERMINAL', `${agent.id} is ${agent.status}; it cannot act until resumed.`);
    if (!agent.grant.tools.includes(c.tool)) return refuse('NOT_GRANTED', `${agent.id} was not granted the ${c.tool} tool.`);
    if (!agent.grant.effects.includes(c.effect)) return refuse('NOT_GRANTED', `${agent.id} was not granted ${c.effect} effects.`);
    const self = this.roles.get(agent.roleId)?.self;
    if (self?.tools && !self.tools.includes(c.tool)) return refuse('NOT_GRANTED', `A ${agent.roleId} may delegate ${c.tool} but not use it.`);
    if (self?.effects && !self.effects.includes(c.effect)) return refuse('NOT_GRANTED', `A ${agent.roleId} may delegate ${c.effect} effects but not cause them.`);
    if (!isValidBudget(c.cost)) return refuse('INVALID_INPUT', 'Cost values must be non-negative integers.');
    if (c.resource !== undefined) {
      const fenced = checkFence(this.leases, c.resource, agent.id, c.fence ?? -1, this.clock);
      if (!fenced.ok) return fenced;
    } else if (c.effect !== 'read') {
      return refuse('LEASE_NOT_HELD', `A ${c.effect} action must name the leased resource it changes.`);
    }
    const short = exceededDimension(c.cost, remaining(agent.budget));
    if (short) return refuse('BUDGET_EXCEEDED', `${agent.id} has only ${remaining(agent.budget)[short]} ${short} left.`);
    agent.budget.spent = addBudget(agent.budget.spent, c.cost);
    this.events.push({ type: 'action', agentId: agent.id, tool: c.tool, ...(c.resource !== undefined && { resource: c.resource, fence: c.fence }) });
    return { ok: true, value: undefined };
  }

  private tick(to: number): Outcome<string[]> {
    if (!Number.isInteger(to) || to < this.clock) return refuse('INVALID_INPUT', 'Time only moves forward.');
    this.clock = to;
    const expired = [...this.leases.leases.values()].filter((l) => l.expiresAt <= to).map((l) => ({ resource: l.resource, holder: l.holder }));
    expireLeases(this.leases, to);
    for (const e of expired.sort((x, y) => (x.resource < y.resource ? -1 : 1))) {
      this.events.push({ type: 'lease_released', agentId: e.holder, resource: e.resource, why: 'expired' });
    }
    return { ok: true, value: expired.map((e) => e.resource) };
  }

  private complete(id: AgentId): Outcome<undefined> {
    const a = this.live(id);
    if (!a.ok) return a;
    if (a.value.status !== 'running') return refuse('INVALID_INPUT', `${id} is ${a.value.status}.`);
    const active = this.activeChildren(a.value);
    if (active.length) return refuse('CHILDREN_ACTIVE', `${id} still has active child agent(s): ${active.map((c) => c.id).join(', ')}.`);
    this.end(a.value, 'completed');
    return { ok: true, value: undefined };
  }

  /** Ends an agent: releases its leases and settles its budget with its parent. */
  private end(a: AgentNode, status: AgentStatus, reason?: string): void {
    a.status = status;
    if (reason !== undefined) a.reason = reason;
    for (const r of releaseAllHeldBy(this.leases, a.id)) this.events.push({ type: 'lease_released', agentId: a.id, resource: r, why: 'agent_ended' });
    const parent = a.parentId !== undefined ? this.agents.get(a.parentId) : undefined;
    if (parent) {
      parent.budget.reserved = subBudget(parent.budget.reserved, a.budget.granted);
      parent.budget.childSpent = addBudget(parent.budget.childSpent, totalSpent(a.budget));
    }
    this.events.push({ type: 'agent_ended', agentId: a.id, status, ...(reason !== undefined && { reason }) });
  }

  /** Cancels the agent and every unfinished descendant, deepest first. */
  private cancelSubtree(a: AgentNode, reason: string): void {
    for (const child of this.activeChildren(a)) this.cancelSubtree(child, `parent ${a.id} ended: ${reason}`);
    this.end(a, 'cancelled', reason);
  }

  private failAgent(a: AgentNode, reason: string, cause: AgentId[]): void {
    for (const child of this.activeChildren(a)) this.cancelSubtree(child, `parent ${a.id} failed`);
    a.failureCause = cause;
    this.end(a, 'failed', reason);
    const parent = a.parentId !== undefined ? this.agents.get(a.parentId) : undefined;
    if (!parent || TERMINAL_AGENT_STATUSES.includes(parent.status)) return;
    if ((a.failurePolicy ?? parent.onChildFailure) === 'fail') {
      this.failAgent(parent, `child ${a.id} failed: ${reason}`, [...cause, parent.id]);
    } else if (parent.status === 'running') {
      parent.status = 'awaiting_user';
      parent.reason = `child ${a.id} failed: ${reason}`;
      this.events.push({ type: 'agent_escalated', agentId: parent.id, reason: parent.reason });
    }
  }
}

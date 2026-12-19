/**
 * Deterministic in-memory simulation of a delegation tree (M10, issue #11).
 *
 * Not wired into the extension. It is the executable form of the contracts
 * in docs/MULTI-AGENT-ORCHESTRATION.md: every command is validated by
 * deterministic policy (never by a model), the intent is appended to the
 * log before state changes, and replaying the log reproduces the state.
 * There is no randomness and no wall clock: time only moves through `tick`.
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
} from './types';

export type SimCommand =
  | { type: 'createRoot'; agentId: AgentId; roleId: string; grant: CapabilityGrant; budget: Budget }
  | { type: 'delegate'; parentId: AgentId; agentId: AgentId; roleId: string; grant: CapabilityGrant; budget: Budget }
  | { type: 'acquire'; agentId: AgentId; resource: ResourceKey; ttlMs: number }
  | { type: 'arbitrate'; requests: LeaseRequest[] }
  | { type: 'release'; agentId: AgentId; resource: ResourceKey }
  | { type: 'act'; agentId: AgentId; tool: ActionType; effect: EffectClass; cost: Budget; resource?: ResourceKey; fence?: number }
  | { type: 'tick'; to: number }
  | { type: 'complete'; agentId: AgentId }
  | { type: 'fail'; agentId: AgentId; reason: string }
  | { type: 'cancel'; agentId: AgentId; reason: string }
  | { type: 'resume'; agentId: AgentId };

export type SimEvent =
  | { type: 'agent_started'; agentId: AgentId; parentId?: AgentId }
  | { type: 'agent_ended'; agentId: AgentId; status: AgentStatus; reason?: string }
  | { type: 'agent_escalated'; agentId: AgentId; reason: string }
  | { type: 'agent_resumed'; agentId: AgentId }
  | { type: 'lease_acquired'; lease: Lease }
  | { type: 'lease_refused'; agentId: AgentId; resource: ResourceKey; code: Refusal['code'] }
  | { type: 'lease_released'; agentId: AgentId; resource: ResourceKey; why: 'released' | 'expired' | 'agent_ended' }
  | { type: 'action'; agentId: AgentId; tool: ActionType; resource?: ResourceKey; fence?: number };

/** Write-ahead record: the intent is logged before it is applied. */
export interface LogEntry {
  seq: number;
  at: number;
  command: SimCommand;
  /** Filled in after validation; a refused command changes no state. */
  outcome?: 'applied' | 'refused';
  refusal?: Refusal['code'];
}

const refuse = <T>(code: Refusal['code'], message: string): Outcome<T> => ({ ok: false, refusal: { code, message } });
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class MultiAgentSimulation {
  readonly agents = new Map<AgentId, AgentNode>();
  readonly leases: LeaseState = newLeaseState();
  readonly log: LogEntry[] = [];
  readonly events: SimEvent[] = [];
  private readonly roles: ReadonlyMap<string, AgentRole>;
  private clock: number;

  constructor(roles: readonly AgentRole[], startAt = 0) {
    this.roles = new Map(roles.map((r) => [r.id, r]));
    this.clock = startAt;
  }

  get now(): number {
    return this.clock;
  }

  /** Rebuilds a simulation from a log; outcomes must match exactly. */
  static replay(roles: readonly AgentRole[], log: readonly LogEntry[], startAt = 0): MultiAgentSimulation {
    const sim = new MultiAgentSimulation(roles, startAt);
    for (const entry of log) {
      const res = sim.dispatch(entry.command);
      const outcome = res.ok ? 'applied' : 'refused';
      if (outcome !== entry.outcome) throw new Error(`Replay diverged at seq ${entry.seq}: expected ${entry.outcome}, got ${outcome}`);
    }
    return sim;
  }

  dispatch(command: SimCommand): Outcome<unknown> {
    const entry: LogEntry = { seq: this.log.length + 1, at: this.clock, command: structuredClone(command) };
    this.log.push(entry);
    const res = this.apply(command);
    entry.outcome = res.ok ? 'applied' : 'refused';
    if (!res.ok) entry.refusal = res.refusal.code;
    return res;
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
        a.value.status = 'running';
        delete a.value.reason;
        this.events.push({ type: 'agent_resumed', agentId: c.agentId });
        return { ok: true, value: undefined };
      }
    }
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
    const node = this.addNode(c.agentId, undefined, role, intersectGrants(role.grant, c.grant), c.budget, 0);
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
    const grant = intersectGrants(checked.value.grant, c.grant);
    parent.budget.reserved = addBudget(parent.budget.reserved, c.budget);
    const node = this.addNode(c.agentId, parent, checked.value, grant, c.budget, parent.depth + 1);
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
    const withDepth = requests.map((r) => ({ ...r, depth: this.agents.get(r.agentId)?.depth ?? Number.MAX_SAFE_INTEGER }));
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
    if (parent.onChildFailure === 'fail') {
      this.failAgent(parent, `child ${a.id} failed: ${reason}`, [...cause, parent.id]);
    } else if (parent.status === 'running') {
      parent.status = 'awaiting_user';
      parent.reason = `child ${a.id} failed: ${reason}`;
      this.events.push({ type: 'agent_escalated', agentId: parent.id, reason: parent.reason });
    }
  }
}

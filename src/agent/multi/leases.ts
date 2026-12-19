/**
 * Expiring, fenced leases over shared resources (tabs, sheets, research
 * conversations) with deterministic conflict arbitration (M10, issue #11).
 *
 *  - One holder per resource. An unexpired lease is never pre-empted, by
 *    priority or otherwise; a contender is refused with LEASE_CONFLICT.
 *  - A lease is expired once `now >= expiresAt`; only then may another
 *    agent take the resource, with a strictly higher fence token.
 *  - Every side effect presents the fence it acquired; a stale fence (the
 *    lease expired and was re-acquired, or released) is refused, so a slow
 *    agent cannot act on a resource someone else now owns.
 *  - Simultaneous contenders are ordered by priority (desc), depth (asc,
 *    nearer the root first) and agent id (lexicographic): the same inputs
 *    always produce the same winner.
 */
import type { AgentId, Lease, LeaseRequest, Outcome, ResourceKey } from './types';

export interface LeaseState {
  leases: Map<ResourceKey, Lease>;
  /** Last fence issued per resource (kept after release so fences never repeat). */
  fences: Map<ResourceKey, number>;
}

export function newLeaseState(): LeaseState {
  return { leases: new Map(), fences: new Map() };
}

export function isLive(lease: Lease, now: number): boolean {
  return now < lease.expiresAt;
}

/** The live lease on `resource`, if any. */
export function currentLease(state: LeaseState, resource: ResourceKey, now: number): Lease | undefined {
  const l = state.leases.get(resource);
  return l && isLive(l, now) ? l : undefined;
}

export function acquireLease(state: LeaseState, req: Pick<LeaseRequest, 'resource' | 'agentId' | 'ttlMs'>, now: number): Outcome<Lease> {
  if (!(Number.isInteger(req.ttlMs) && req.ttlMs > 0)) return { ok: false, refusal: { code: 'INVALID_INPUT', message: 'Lease TTL must be a positive integer.' } };
  const held = currentLease(state, req.resource, now);
  if (held && held.holder !== req.agentId) {
    return { ok: false, refusal: { code: 'LEASE_CONFLICT', message: `${req.resource} is leased by ${held.holder} until ${held.expiresAt}.` } };
  }
  if (held) {
    // Re-acquiring a live lease renews it under the same fence.
    const renewed: Lease = { ...held, expiresAt: now + req.ttlMs };
    state.leases.set(req.resource, renewed);
    return { ok: true, value: renewed };
  }
  const fence = (state.fences.get(req.resource) ?? 0) + 1;
  const lease: Lease = { resource: req.resource, holder: req.agentId, fence, acquiredAt: now, expiresAt: now + req.ttlMs };
  state.fences.set(req.resource, fence);
  state.leases.set(req.resource, lease);
  return { ok: true, value: lease };
}

/** Checks the agent may act on `resource` with `fence` right now. */
export function checkFence(state: LeaseState, resource: ResourceKey, agentId: AgentId, fence: number, now: number): Outcome<Lease> {
  const held = currentLease(state, resource, now);
  if (!held || held.holder !== agentId) {
    return { ok: false, refusal: { code: 'LEASE_NOT_HELD', message: `${agentId} does not hold a live lease on ${resource}.` } };
  }
  if (held.fence !== fence) {
    return { ok: false, refusal: { code: 'STALE_FENCE', message: `Fence ${fence} for ${resource} is stale (current ${held.fence}).` } };
  }
  return { ok: true, value: held };
}

/** Releases the agent's lease on `resource` (no-op if it does not hold it). */
export function releaseLease(state: LeaseState, resource: ResourceKey, agentId: AgentId): boolean {
  const l = state.leases.get(resource);
  if (!l || l.holder !== agentId) return false;
  state.leases.delete(resource);
  return true;
}

/** Releases every lease held by `agentId`; returns the released resources, sorted. */
export function releaseAllHeldBy(state: LeaseState, agentId: AgentId): ResourceKey[] {
  const released = [...state.leases.values()].filter((l) => l.holder === agentId).map((l) => l.resource).sort();
  for (const r of released) state.leases.delete(r);
  return released;
}

/** Drops expired leases (fences are kept). Returns the dropped resources, sorted. */
export function expireLeases(state: LeaseState, now: number): ResourceKey[] {
  const expired = [...state.leases.values()].filter((l) => !isLive(l, now)).map((l) => l.resource).sort();
  for (const r of expired) state.leases.delete(r);
  return expired;
}

/**
 * Deterministic total order for simultaneous contenders: priority desc,
 * depth asc, agent id asc. Independent of input order.
 */
export function orderContenders<T extends Pick<LeaseRequest, 'priority' | 'agentId'> & { depth: number }>(reqs: readonly T[]): T[] {
  return [...reqs].sort((a, b) => b.priority - a.priority || a.depth - b.depth || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
}

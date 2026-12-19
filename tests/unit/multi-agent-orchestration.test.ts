/**
 * M10 (issue #11): invariant tests for the multi-agent delegation contracts
 * and deterministic simulation in src/agent/multi. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { remaining } from '../../src/agent/multi/budget';
import { checkDelegatedGrant, domainCovered, intersectGrants, validateGrant } from '../../src/agent/multi/capabilities';
import { checkInvariants } from '../../src/agent/multi/invariants';
import { orderContenders } from '../../src/agent/multi/leases';
import { MultiAgentSimulation, type SimCommand } from '../../src/agent/multi/simulation';
import type { AgentRole, Budget, CapabilityGrant, LeaseRequest } from '../../src/agent/multi/types';

const FULL: CapabilityGrant = {
  tools: ['navigate', 'snapshot', 'click', 'type', 'extractText', 'openTab', 'closeTab'],
  effects: ['read', 'browser.write', 'external.write'],
  domains: ['example.test', '*.example.org'],
  tabs: [1, 2, 3],
  resources: ['sheet:synthetic-1', 'conv:synthetic-a'],
  executionMode: 'supervised',
  maxDelegationDepth: 3,
  maxChildren: 3,
};

const READER: CapabilityGrant = {
  tools: ['navigate', 'snapshot', 'extractText'],
  effects: ['read'],
  domains: ['docs.example.test'],
  tabs: [2],
  resources: [],
  executionMode: 'supervised',
  maxDelegationDepth: 0,
  maxChildren: 0,
};

const ROLES: AgentRole[] = [
  { id: 'coordinator', description: 'Plans and delegates', grant: { ...FULL, executionMode: 'autonomous', maxDelegationDepth: 5, maxChildren: 5 }, onChildFailure: 'fail' },
  { id: 'lead', description: 'Delegating sub-coordinator', grant: { ...FULL, maxChildren: 5 }, onChildFailure: 'fail' },
  { id: 'escalating-lead', description: 'Asks the user on child failure', grant: { ...FULL, maxChildren: 5 }, onChildFailure: 'escalate' },
  { id: 'reader', description: 'Read-only extraction', grant: { ...READER, domains: ['example.test'], tabs: [1, 2, 3] }, onChildFailure: 'fail' },
  { id: 'writer', description: 'Writes a granted sheet', grant: { ...FULL, tools: ['type', 'click', 'snapshot'], maxDelegationDepth: 0, maxChildren: 0 }, onChildFailure: 'fail' },
];

const B = (actions: number, modelCalls = actions, activeMs = actions * 1000): Budget => ({ actions, modelCalls, activeMs });
const ok = (res: { ok: boolean }) => expect(res).toMatchObject({ ok: true });
const refused = (res: { ok: boolean; refusal?: { code: string } }, code: string) => expect(res).toMatchObject({ ok: false, refusal: { code } });

function tree(): MultiAgentSimulation {
  const sim = new MultiAgentSimulation(ROLES);
  ok(sim.dispatch({ type: 'createRoot', agentId: 'root', roleId: 'coordinator', grant: FULL, budget: B(100) }));
  return sim;
}

const writerGrant: CapabilityGrant = { ...FULL, tools: ['type', 'click', 'snapshot'], tabs: [3], resources: ['sheet:synthetic-1'], maxDelegationDepth: 0, maxChildren: 0 };

describe('capability contracts', () => {
  it('covers sub-domains but not siblings or parents', () => {
    expect(domainCovered('example.test', 'example.test')).toBe(true);
    expect(domainCovered('docs.example.test', 'example.test')).toBe(true);
    expect(domainCovered('*.example.test', 'example.test')).toBe(true);
    expect(domainCovered('a.example.org', '*.example.org')).toBe(true);
    expect(domainCovered('*.a.example.org', '*.example.org')).toBe(true);
    expect(domainCovered('*.example.org', '*.example.org')).toBe(true);
    expect(domainCovered('example.org', '*.example.org')).toBe(false);
    expect(domainCovered('example.test', 'docs.example.test')).toBe(false);
    expect(domainCovered('badexample.test', 'example.test')).toBe(false);
    expect(domainCovered('*.example.test', 'docs.example.test')).toBe(false);
  });

  it('accepts a strict subset', () => {
    expect(checkDelegatedGrant(FULL, READER)).toBeUndefined();
    expect(checkDelegatedGrant({ ...FULL, domains: undefined }, READER)).toBeUndefined();
  });

  it.each<[string, Partial<CapabilityGrant>, RegExp]>([
    ['extra tool', { tools: ['navigate', 'screenshot'] }, /tools not held by parent: screenshot/],
    ['extra effect', { effects: ['read', 'spend'] }, /effects not held by parent: spend/],
    ['site outside parent', { domains: ['other.test'] }, /sites not covered by parent: other.test/],
    ['parent domain of a wildcard', { domains: ['example.org'] }, /sites not covered/],
    ['lifted site restriction', { domains: undefined }, /lifts the parent's site restriction/],
    ['extra tab', { tabs: [2, 9] }, /tabs not held by parent: 9/],
    ['extra resource', { resources: ['sheet:synthetic-2'] }, /resources not held by parent: sheet:synthetic-2/],
    ['more autonomous', { executionMode: 'autonomous' }, /more autonomous/],
    ['deeper delegation', { maxDelegationDepth: 3 }, /delegation depth 3 exceeds parent's remaining 2/],
    ['more children', { maxChildren: 4 }, /maxChildren 4 exceeds/],
  ])('refuses a child with %s', (_name, patch, msg) => {
    const refusal = checkDelegatedGrant(FULL, { ...READER, ...patch });
    expect(refusal?.code).toBe('PERMISSION_EXPANSION');
    expect(refusal?.message).toMatch(msg);
  });

  it('lists every violation at once', () => {
    const refusal = checkDelegatedGrant(READER, FULL);
    expect(refusal?.message.split('; ').length).toBeGreaterThanOrEqual(6);
  });

  it('rejects malformed grants before comparing', () => {
    expect(validateGrant({ ...READER, domains: ['exa mple.test'] })?.code).toBe('INVALID_INPUT');
    expect(validateGrant({ ...READER, resources: ['tab:2'] })?.code).toBe('INVALID_INPUT');
    expect(validateGrant({ ...READER, tabs: [-1] })?.code).toBe('INVALID_INPUT');
    expect(validateGrant({ ...READER, effects: ['root' as never] })?.code).toBe('INVALID_INPUT');
    expect(checkDelegatedGrant(FULL, { ...READER, maxChildren: 1.5 })?.code).toBe('INVALID_INPUT');
  });

  it('intersection is within both operands', () => {
    const a: CapabilityGrant = { ...FULL, domains: ['docs.example.test', '*.example.org'], executionMode: 'autonomous' };
    const b: CapabilityGrant = { ...READER, domains: ['example.test'], tabs: [2, 7], maxDelegationDepth: 0 };
    const i = intersectGrants(a, b);
    expect(checkDelegatedGrant({ ...a, maxDelegationDepth: a.maxDelegationDepth + 1 }, i)).toBeUndefined();
    expect(checkDelegatedGrant({ ...b, maxDelegationDepth: b.maxDelegationDepth + 1 }, i)).toBeUndefined();
    expect(i.domains).toEqual(['docs.example.test']);
    expect(i.tabs).toEqual([2]);
    expect(i.executionMode).toBe('supervised');
  });
});

describe('delegation', () => {
  it('refuses a permission-expanding child without changing state', () => {
    const sim = tree();
    const before = JSON.stringify([...sim.agents]);
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'c1', roleId: 'reader', grant: { ...READER, tabs: [9] }, budget: B(10) }), 'PERMISSION_EXPANSION');
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'c1', roleId: 'reader', grant: { ...READER, executionMode: 'autonomous' }, budget: B(10) }), 'PERMISSION_EXPANSION');
    expect(JSON.stringify([...sim.agents])).toBe(before);
    expect(sim.log.map((e) => e.refusal)).toEqual([undefined, 'PERMISSION_EXPANSION', 'PERMISSION_EXPANSION']);
  });

  it('caps the root by its role and narrows children by theirs', () => {
    const sim = new MultiAgentSimulation(ROLES);
    ok(sim.dispatch({ type: 'createRoot', agentId: 'r', roleId: 'reader', grant: FULL, budget: B(10) }));
    expect(sim.agents.get('r')!.grant.effects).toEqual(['read']);
    const s2 = tree();
    ok(s2.dispatch({ type: 'delegate', parentId: 'root', agentId: 'c', roleId: 'reader', grant: { ...READER, domains: ['example.test'], effects: ['read', 'browser.write'] }, budget: B(5) }));
    expect(s2.agents.get('c')!.grant.effects).toEqual(['read']);
    expect(checkInvariants(s2)).toEqual([]);
  });

  it('enforces delegation depth and fan-out', () => {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'leaf', roleId: 'reader', grant: READER, budget: B(5) }));
    refused(sim.dispatch({ type: 'delegate', parentId: 'leaf', agentId: 'x', roleId: 'reader', grant: READER, budget: B(1) }), 'DELEGATION_LIMIT');
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r2', roleId: 'reader', grant: READER, budget: B(5) }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r3', roleId: 'reader', grant: READER, budget: B(5) }));
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r4', roleId: 'reader', grant: READER, budget: B(5) }), 'DELEGATION_LIMIT');
    ok(sim.dispatch({ type: 'complete', agentId: 'r3' }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r4', roleId: 'reader', grant: READER, budget: B(5) }));
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r4', roleId: 'reader', grant: READER, budget: B(1) }), 'INVALID_INPUT');
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'bad id', roleId: 'reader', grant: READER, budget: B(1) }), 'INVALID_INPUT');
    expect(checkInvariants(sim)).toEqual([]);
  });
});

describe('budgets', () => {
  it('reserves, refuses overspend and returns unused budget on completion', () => {
    const sim = tree();
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'c', roleId: 'reader', grant: READER, budget: B(101) }), 'BUDGET_EXCEEDED');
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'c', roleId: 'reader', grant: READER, budget: B(40) }));
    expect(remaining(sim.agents.get('root')!.budget)).toEqual(B(60));
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'd', roleId: 'reader', grant: READER, budget: B(61) }), 'BUDGET_EXCEEDED');
    ok(sim.dispatch({ type: 'act', agentId: 'c', tool: 'extractText', effect: 'read', cost: B(30) }));
    refused(sim.dispatch({ type: 'act', agentId: 'c', tool: 'extractText', effect: 'read', cost: B(11) }), 'BUDGET_EXCEEDED');
    expect(checkInvariants(sim)).toEqual([]);
    ok(sim.dispatch({ type: 'complete', agentId: 'c' }));
    expect(remaining(sim.agents.get('root')!.budget)).toEqual(B(70));
    expect(checkInvariants(sim)).toEqual([]);
  });

  it('charges a whole finished subtree to its ancestors', () => {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'lead', roleId: 'lead', grant: { ...FULL, maxDelegationDepth: 2 }, budget: B(50) }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'r', roleId: 'reader', grant: READER, budget: B(20) }));
    ok(sim.dispatch({ type: 'act', agentId: 'r', tool: 'snapshot', effect: 'read', cost: B(7) }));
    ok(sim.dispatch({ type: 'act', agentId: 'lead', tool: 'snapshot', effect: 'read', cost: B(3) }));
    ok(sim.dispatch({ type: 'complete', agentId: 'r' }));
    ok(sim.dispatch({ type: 'complete', agentId: 'lead' }));
    expect(remaining(sim.agents.get('root')!.budget)).toEqual(B(90));
    expect(checkInvariants(sim)).toEqual([]);
  });
});

describe('leases and arbitration', () => {
  function two(): MultiAgentSimulation {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'w1', roleId: 'writer', grant: writerGrant, budget: B(10) }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'w2', roleId: 'writer', grant: writerGrant, budget: B(10) }));
    return sim;
  }

  it('grants one holder, never pre-empts, and expires exactly at expiresAt', () => {
    const sim = two();
    const l1 = sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'sheet:synthetic-1', ttlMs: 100 });
    expect(l1).toMatchObject({ ok: true, value: { fence: 1, expiresAt: 100 } });
    refused(sim.dispatch({ type: 'acquire', agentId: 'w2', resource: 'sheet:synthetic-1', ttlMs: 100 }), 'LEASE_CONFLICT');
    refused(sim.dispatch({ type: 'arbitrate', requests: [{ resource: 'sheet:synthetic-1', agentId: 'w2', priority: 99, ttlMs: 50 }] }).ok ? { ok: false, refusal: { code: 'LEASE_CONFLICT' } } : { ok: true }, 'LEASE_CONFLICT');
    ok(sim.dispatch({ type: 'tick', to: 99 }));
    refused(sim.dispatch({ type: 'acquire', agentId: 'w2', resource: 'sheet:synthetic-1', ttlMs: 100 }), 'LEASE_CONFLICT');
    ok(sim.dispatch({ type: 'tick', to: 100 }));
    expect(sim.dispatch({ type: 'acquire', agentId: 'w2', resource: 'sheet:synthetic-1', ttlMs: 100 })).toMatchObject({ ok: true, value: { holder: 'w2', fence: 2 } });
    expect(checkInvariants(sim)).toEqual([]);
  });

  it('refuses a stale fence after expiry and re-acquisition', () => {
    const sim = two();
    ok(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'sheet:synthetic-1', ttlMs: 10 }));
    ok(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'external.write', cost: B(1), resource: 'sheet:synthetic-1', fence: 1 }));
    ok(sim.dispatch({ type: 'tick', to: 10 }));
    refused(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'external.write', cost: B(1), resource: 'sheet:synthetic-1', fence: 1 }), 'LEASE_NOT_HELD');
    ok(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'sheet:synthetic-1', ttlMs: 10 }));
    refused(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'external.write', cost: B(1), resource: 'sheet:synthetic-1', fence: 1 }), 'STALE_FENCE');
    ok(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'external.write', cost: B(1), resource: 'sheet:synthetic-1', fence: 2 }));
  });

  it('renews a live lease under the same fence', () => {
    const sim = two();
    ok(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'tab:3', ttlMs: 10 }));
    ok(sim.dispatch({ type: 'tick', to: 5 }));
    expect(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'tab:3', ttlMs: 10 })).toMatchObject({ ok: true, value: { fence: 1, expiresAt: 15 } });
  });

  it('requires a granted resource and a lease for any write', () => {
    const sim = two();
    refused(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'tab:1', ttlMs: 10 }), 'NOT_GRANTED');
    refused(sim.dispatch({ type: 'acquire', agentId: 'w1', resource: 'conv:synthetic-a', ttlMs: 10 }), 'NOT_GRANTED');
    refused(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'external.write', cost: B(1) }), 'LEASE_NOT_HELD');
    refused(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'navigate', effect: 'read', cost: B(1) }), 'NOT_GRANTED');
    refused(sim.dispatch({ type: 'act', agentId: 'w1', tool: 'type', effect: 'spend', cost: B(1) }), 'NOT_GRANTED');
  });

  it('arbitrates simultaneous requests identically for every arrival order', () => {
    const reqs: LeaseRequest[] = [
      { resource: 'sheet:synthetic-1', agentId: 'w2', priority: 1, ttlMs: 10 },
      { resource: 'sheet:synthetic-1', agentId: 'w1', priority: 1, ttlMs: 10 },
      { resource: 'tab:3', agentId: 'w2', priority: 5, ttlMs: 10 },
      { resource: 'tab:3', agentId: 'w1', priority: 2, ttlMs: 10 },
    ];
    const permutations = (xs: LeaseRequest[]): LeaseRequest[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    const outcomes = new Set<string>();
    for (const order of permutations(reqs)) {
      const sim = two();
      ok(sim.dispatch({ type: 'arbitrate', requests: order }));
      outcomes.add(JSON.stringify([...sim.leases.leases.values()].map((l) => [l.resource, l.holder, l.fence]).sort()));
      expect(checkInvariants(sim)).toEqual([]);
    }
    expect([...outcomes]).toEqual([JSON.stringify([['sheet:synthetic-1', 'w1', 1], ['tab:3', 'w2', 1]])]);
  });

  it('orders ties by depth before id', () => {
    const ordered = orderContenders([
      { agentId: 'a', priority: 1, depth: 2 },
      { agentId: 'z', priority: 1, depth: 1 },
      { agentId: 'b', priority: 1, depth: 2 },
      { agentId: 'y', priority: 3, depth: 4 },
    ]);
    expect(ordered.map((o) => o.agentId)).toEqual(['y', 'z', 'a', 'b']);
  });
});

describe('failure propagation and cancellation', () => {
  function deep(policy: 'lead' | 'escalating-lead'): MultiAgentSimulation {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'lead', roleId: policy, grant: { ...FULL, maxDelegationDepth: 2 }, budget: B(60) }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'w', roleId: 'writer', grant: writerGrant, budget: B(20) }));
    ok(sim.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'r', roleId: 'reader', grant: READER, budget: B(20) }));
    ok(sim.dispatch({ type: 'acquire', agentId: 'w', resource: 'sheet:synthetic-1', ttlMs: 1000 }));
    ok(sim.dispatch({ type: 'acquire', agentId: 'r', resource: 'tab:2', ttlMs: 1000 }));
    ok(sim.dispatch({ type: 'act', agentId: 'w', tool: 'type', effect: 'external.write', cost: B(4), resource: 'sheet:synthetic-1', fence: 1 }));
    return sim;
  }

  it('a failed child fails its `fail` ancestors and cancels everything beneath them', () => {
    const sim = deep('lead');
    ok(sim.dispatch({ type: 'fail', agentId: 'w', reason: 'synthetic write rejected' }));
    const status = Object.fromEntries([...sim.agents.values()].map((a) => [a.id, a.status]));
    expect(status).toEqual({ root: 'failed', lead: 'failed', w: 'failed', r: 'cancelled' });
    expect(sim.agents.get('root')!.failureCause).toEqual(['w', 'lead', 'root']);
    expect(sim.leases.leases.size).toBe(0);
    expect(remaining(sim.agents.get('root')!.budget)).toEqual(B(96));
    expect(checkInvariants(sim)).toEqual([]);
    refused(sim.dispatch({ type: 'act', agentId: 'r', tool: 'snapshot', effect: 'read', cost: B(1) }), 'AGENT_TERMINAL');
    refused(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'n', roleId: 'reader', grant: READER, budget: B(1) }), 'AGENT_TERMINAL');
  });

  it('an `escalate` parent pauses for the user; siblings keep running', () => {
    const sim = deep('escalating-lead');
    ok(sim.dispatch({ type: 'fail', agentId: 'w', reason: 'synthetic write rejected' }));
    expect(sim.agents.get('lead')!.status).toBe('awaiting_user');
    expect(sim.agents.get('root')!.status).toBe('running');
    expect(sim.agents.get('r')!.status).toBe('running');
    refused(sim.dispatch({ type: 'act', agentId: 'lead', tool: 'snapshot', effect: 'read', cost: B(1) }), 'AGENT_TERMINAL');
    refused(sim.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'w2', roleId: 'writer', grant: writerGrant, budget: B(1) }), 'DELEGATION_LIMIT');
    ok(sim.dispatch({ type: 'resume', agentId: 'lead' }));
    ok(sim.dispatch({ type: 'act', agentId: 'lead', tool: 'snapshot', effect: 'read', cost: B(1) }));
    expect(checkInvariants(sim)).toEqual([]);
  });

  it('cancellation cascades deepest-first, releases leases and settles budgets', () => {
    const sim = deep('lead');
    refused(sim.dispatch({ type: 'complete', agentId: 'lead' }), 'CHILDREN_ACTIVE');
    const mark = sim.events.length;
    ok(sim.dispatch({ type: 'cancel', agentId: 'root', reason: 'user stopped' }));
    const ended = sim.events.slice(mark).filter((e) => e.type === 'agent_ended').map((e) => e.type === 'agent_ended' && e.agentId);
    expect(ended).toEqual(['w', 'r', 'lead', 'root']);
    expect([...sim.agents.values()].every((a) => a.status === 'cancelled')).toBe(true);
    expect(sim.leases.leases.size).toBe(0);
    expect(remaining(sim.agents.get('root')!.budget)).toEqual(B(96));
    expect(checkInvariants(sim)).toEqual([]);
    refused(sim.dispatch({ type: 'cancel', agentId: 'root', reason: 'again' }), 'AGENT_TERMINAL');
  });
});

describe('determinism and fault injection', () => {
  it('replaying the write-ahead log reproduces state and events exactly', () => {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'w', roleId: 'writer', grant: writerGrant, budget: B(10) }));
    ok(sim.dispatch({ type: 'acquire', agentId: 'w', resource: 'tab:3', ttlMs: 5 }));
    refused(sim.dispatch({ type: 'delegate', parentId: 'w', agentId: 'x', roleId: 'reader', grant: READER, budget: B(1) }), 'DELEGATION_LIMIT');
    ok(sim.dispatch({ type: 'tick', to: 7 }));
    ok(sim.dispatch({ type: 'fail', agentId: 'w', reason: 'synthetic' }));
    const replayed = MultiAgentSimulation.replay(ROLES, sim.log);
    expect(JSON.stringify([...replayed.agents])).toBe(JSON.stringify([...sim.agents]));
    expect(replayed.events).toEqual(sim.events);
    expect(replayed.log).toEqual(sim.log);
    const tampered = sim.log.map((e) => (e.seq === 4 ? { ...e, outcome: 'applied' as const } : e));
    expect(() => MultiAgentSimulation.replay(ROLES, tampered)).toThrow(/diverged at seq 4/);
  });

  it('detects corrupted state (negative oracle)', () => {
    const sim = tree();
    ok(sim.dispatch({ type: 'delegate', parentId: 'root', agentId: 'r', roleId: 'reader', grant: READER, budget: B(10) }));
    const r = sim.agents.get('r')!;
    r.grant = { ...r.grant, tools: [...r.grant.tools, 'screenshot'] };
    sim.agents.get('root')!.budget.reserved.actions = 3;
    const v = checkInvariants(sim);
    expect(v.some((m) => m.includes('grant exceeds parent'))).toBe(true);
    expect(v.some((m) => m.includes('reserved'))).toBe(true);
    expect(v.some((m) => m.startsWith('tree root'))).toBe(true);
  });

  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it.each([1, 7, 42, 1337, 2026])('keeps every invariant under seeded random operations (seed %i)', (seed) => {
    const rnd = mulberry32(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const roles = ['lead', 'escalating-lead', 'reader', 'writer'];
    const grants: CapabilityGrant[] = [READER, writerGrant, { ...FULL, maxDelegationDepth: 2 }, { ...FULL, maxDelegationDepth: 1, maxChildren: 2 }, FULL, { ...READER, tabs: [9] }, { ...FULL, executionMode: 'autonomous' }];
    const resources = ['tab:1', 'tab:2', 'tab:3', 'sheet:synthetic-1', 'conv:synthetic-a'];
    const sim = tree();
    let n = 0;
    let roots = 1;
    for (let step = 0; step < 400; step++) {
      const live = [...sim.agents.keys()].filter((a) => !sim.isTerminal(a));
      if (!live.length) {
        // The whole forest ended: start another independent tree.
        ok(sim.dispatch({ type: 'createRoot', agentId: `root${++roots}`, roleId: 'coordinator', grant: FULL, budget: B(100) }));
        continue;
      }
      const ids = [...sim.agents.keys()];
      const id = rnd() < 0.85 ? pick(live) : pick(ids);
      const k = rnd();
      let cmd: SimCommand;
      if (k < 0.2) cmd = { type: 'delegate', parentId: id, agentId: `a${++n}`, roleId: pick(roles), grant: pick(grants), budget: B(Math.floor(rnd() * 30)) };
      else if (k < 0.4) cmd = { type: 'acquire', agentId: id, resource: pick(resources), ttlMs: 1 + Math.floor(rnd() * 50) };
      else if (k < 0.5) cmd = { type: 'arbitrate', requests: [0, 1, 2].map(() => ({ resource: pick(resources), agentId: pick(ids), priority: Math.floor(rnd() * 3), ttlMs: 20 })) };
      else if (k < 0.65) {
        const lease = [...sim.leases.leases.values()].find((l) => l.holder === id);
        cmd = { type: 'act', agentId: id, tool: pick(['type', 'snapshot', 'click']), effect: pick(['read', 'external.write']), cost: B(Math.floor(rnd() * 5)), ...(lease && { resource: lease.resource, fence: rnd() < 0.8 ? lease.fence : lease.fence - 1 }) };
      } else if (k < 0.75) cmd = { type: 'tick', to: sim.now + Math.floor(rnd() * 20) };
      else if (k < 0.83) cmd = { type: 'complete', agentId: id };
      else if (k < 0.88) cmd = { type: 'fail', agentId: id, reason: 'injected fault' };
      else if (k < 0.92) cmd = { type: 'cancel', agentId: id, reason: 'injected cancel' };
      else if (k < 0.96) cmd = { type: 'resume', agentId: id };
      else cmd = { type: 'release', agentId: id, resource: pick(resources) };
      const before = JSON.stringify([[...sim.agents], [...sim.leases.leases], [...sim.leases.fences]]);
      const res = sim.dispatch(cmd);
      if (!res.ok && cmd.type !== 'arbitrate') {
        expect(JSON.stringify([[...sim.agents], [...sim.leases.leases], [...sim.leases.fences]])).toBe(before);
      }
      expect(checkInvariants(sim), `seed ${seed} step ${step} ${cmd.type}`).toEqual([]);
    }
    expect(sim.log.some((e) => e.outcome === 'applied' && e.command.type === 'delegate')).toBe(true);
    expect(sim.log.some((e) => e.refusal === 'PERMISSION_EXPANSION' || e.refusal === 'DELEGATION_LIMIT')).toBe(true);
    expect(JSON.stringify([...MultiAgentSimulation.replay(ROLES, sim.log).agents])).toBe(JSON.stringify([...sim.agents]));
  });
});

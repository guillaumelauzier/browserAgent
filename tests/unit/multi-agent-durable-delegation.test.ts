/**
 * M10 rollout gate 2 (issue #11): ADR-014 D1–D6 defaults as typed constants,
 * durable delegation records in IndexedDB (fake-indexeddb) and restart
 * reconciliation. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { remaining } from '../../src/agent/multi/budget';
import { checkDelegatedGrant, validateGrant } from '../../src/agent/multi/capabilities';
import {
  ADR014_BUDGET_DIMENSIONS,
  ADR014_LEASE_TTL_MS,
  ADR014_LIMITS,
  ADR014_ROLE_IDS,
  ADR014_ROLE_PRIORITY,
  ADR014_SIMULATION_OPTIONS,
  READ_TOOLS,
  WRITE_TOOLS,
  adr014RootGrant,
  adr014Roles,
  type TaskScope,
} from '../../src/agent/multi/defaults';
import { DELEGATION_RECORD_VERSION, DurableDelegation, IndexedDbDelegationLogStore, entryKey, openDelegationDatabase, type DelegationLogStore, type LogCommit } from '../../src/agent/multi/durableLog';
import { checkInvariants } from '../../src/agent/multi/invariants';
import { reconcileLog } from '../../src/agent/multi/reconcile';
import { MultiAgentSimulation, type SimCommand } from '../../src/agent/multi/simulation';
import { BUDGET_KEYS, type Budget, type CapabilityGrant } from '../../src/agent/multi/types';

const SHEET = 'sheet:Synthetic0000';
const SHEET_2 = 'sheet:Synthetic0001';
const CONV = 'conv:Synthetic-example';

const SCOPE: TaskScope = {
  tools: [...READ_TOOLS, ...WRITE_TOOLS],
  effects: ['read', 'browser.write', 'external.write', 'spend'],
  domains: ['example.test'],
  tabs: [1, 2, 3],
  resources: [SHEET, SHEET_2, CONV],
  executionMode: 'autonomous',
};
const ROLES = adr014Roles(SCOPE);
const OPTS = ADR014_SIMULATION_OPTIONS;
const role = (id: string) => ROLES.find((r) => r.id === id)!;
const B = (actions: number): Budget => ({ actions, modelCalls: actions, activeMs: actions * 1000 });
const ok = (res: { ok: boolean }) => expect(res).toMatchObject({ ok: true });
const refused = (res: { ok: boolean; refusal?: { code: string } }, code: string) => expect(res).toMatchObject({ ok: false, refusal: { code } });

const readerGrant: CapabilityGrant = { ...role('reader').grant, tabs: [2] };
const writerGrant = (sheet = SHEET): CapabilityGrant => ({ ...role('writer').grant, tabs: [3], resources: [sheet] });
const researcherGrant: CapabilityGrant = { ...role('researcher').grant, tabs: [1], resources: [CONV] };

const ROOT: SimCommand = { type: 'createRoot', agentId: 'root', roleId: 'coordinator', grant: adr014RootGrant(SCOPE), budget: B(100) };
const delegate = (agentId: string, roleId: string, grant: CapabilityGrant, budget = B(10), required?: boolean): SimCommand => ({
  type: 'delegate',
  parentId: 'root',
  agentId,
  roleId,
  grant,
  budget,
  ...(required !== undefined && { required }),
});

function sim(): MultiAgentSimulation {
  const s = new MultiAgentSimulation(ROLES, 0, OPTS);
  ok(s.dispatch(ROOT));
  return s;
}
const clean = (s: MultiAgentSimulation) => expect(checkInvariants(s)).toEqual([]);

describe('ADR-014 defaults (D1–D6)', () => {
  it('encodes the accepted values', () => {
    expect(ADR014_ROLE_IDS).toEqual(['coordinator', 'reader', 'writer', 'researcher']);
    expect(ROLES.map((r) => r.id)).toEqual([...ADR014_ROLE_IDS]);
    expect(ADR014_LIMITS).toEqual({ maxDelegationDepth: 2, maxChildren: 3, writersPerResource: 1 });
    expect(ADR014_LEASE_TTL_MS).toEqual({ tab: 60_000, sheet: 120_000 });
    expect(Object.keys(ADR014_LEASE_TTL_MS)).not.toContain('conv');
    expect(ADR014_ROLE_PRIORITY.writer).toBeGreaterThan(ADR014_ROLE_PRIORITY.researcher);
    expect(ADR014_ROLE_PRIORITY.researcher).toBeGreaterThan(ADR014_ROLE_PRIORITY.reader);
    expect(ADR014_ROLE_PRIORITY.reader).toBeGreaterThan(ADR014_ROLE_PRIORITY.coordinator);
    expect([...ADR014_BUDGET_DIMENSIONS]).toEqual(['actions', 'modelCalls', 'activeMs']);
    expect(ADR014_BUDGET_DIMENSIONS).toBe(BUDGET_KEYS);
    expect(role('coordinator').grant).toMatchObject({ maxDelegationDepth: 2, maxChildren: 3 });
    expect(role('coordinator').self).toEqual({ tools: [...READ_TOOLS], effects: ['read'] });
    expect(role('reader').asChild).toEqual({ onFailure: 'escalate', whenRequired: 'fail' });
    expect(role('writer').asChild).toEqual({ onFailure: 'escalate' });
    expect(role('researcher').asChild).toEqual({ onFailure: 'escalate' });
    for (const id of ['writer', 'researcher']) expect(role(id)).toMatchObject({ maxResources: 1, exclusiveResources: true });
  });

  it('every role grant is valid, within the root grant, and never includes spend', () => {
    const root = adr014RootGrant(SCOPE);
    expect(validateGrant(root)).toBeUndefined();
    for (const r of ROLES) {
      expect(validateGrant(r.grant)).toBeUndefined();
      expect(r.grant.effects).not.toContain('spend');
      for (const k of ['tools', 'effects', 'tabs', 'resources'] as const) {
        expect((r.grant[k] as readonly unknown[]).every((x) => (SCOPE[k] as readonly unknown[]).includes(x))).toBe(true);
      }
      if (r.id === 'coordinator') {
        // A sub-coordinator one level down delegates at most one more level (depth 2 below the root).
        expect(checkDelegatedGrant(root, { ...r.grant, maxDelegationDepth: 1 })).toBeUndefined();
        expect(checkDelegatedGrant(root, r.grant)?.code).toBe('PERMISSION_EXPANSION');
      } else {
        expect(checkDelegatedGrant(root, r.grant)).toBeUndefined();
        expect(r.grant).toMatchObject({ maxDelegationDepth: 0, maxChildren: 0 });
      }
    }
    expect(role('reader').grant.effects).toEqual(['read']);
    expect(role('reader').grant.tools.some((t) => (WRITE_TOOLS as readonly string[]).includes(t))).toBe(false);
    expect(role('writer').grant.resources).toEqual([SHEET, SHEET_2]);
    expect(role('researcher').grant.resources).toEqual([CONV]);
  });

  it('no role runs more autonomously than the user, and writers stay approval-gated', () => {
    expect(role('writer').grant.executionMode).toBe('supervised');
    expect(role('researcher').grant.executionMode).toBe('supervised');
    for (const r of adr014Roles({ ...SCOPE, executionMode: 'assisted' })) expect(r.grant.executionMode).toBe('assisted');
    // Nothing the user did not grant appears in any role.
    for (const r of adr014Roles({ ...SCOPE, effects: ['read'], resources: [] })) {
      expect(r.grant.effects).toEqual(['read']);
      expect(r.grant.resources).toEqual([]);
    }
  });

  it('a full ADR-014 tree keeps every invariant; the coordinator delegates writes but cannot write', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader', readerGrant, B(10), true)));
    ok(s.dispatch(delegate('writer-1', 'writer', writerGrant())));
    ok(s.dispatch(delegate('researcher-1', 'researcher', researcherGrant)));
    clean(s);
    refused(s.dispatch(delegate('reader-2', 'reader', readerGrant)), 'DELEGATION_LIMIT'); // maxChildren 3
    refused(s.dispatch({ type: 'act', agentId: 'root', tool: 'type', effect: 'read', cost: B(1) }), 'NOT_GRANTED');
    ok(s.dispatch({ type: 'acquire', agentId: 'root', resource: SHEET_2, ttlMs: 1000 }));
    refused(s.dispatch({ type: 'act', agentId: 'root', tool: 'snapshot', effect: 'external.write', cost: B(1), resource: SHEET_2, fence: 1 }), 'NOT_GRANTED');
    ok(s.dispatch({ type: 'act', agentId: 'root', tool: 'snapshot', effect: 'read', cost: B(1) }));
    ok(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_000 }));
    ok(s.dispatch({ type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(1), resource: SHEET, fence: 1 }));
    clean(s);
  });

  it('D3: depth 2 below the root, one writer per resource, one resource per writer', () => {
    const s = sim();
    ok(s.dispatch(delegate('lead', 'coordinator', { ...adr014RootGrant(SCOPE), maxDelegationDepth: 1 })));
    ok(s.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'sub', roleId: 'coordinator', grant: { ...adr014RootGrant(SCOPE), maxDelegationDepth: 0 }, budget: B(5) }));
    expect(s.agents.get('sub')!.depth).toBe(2);
    refused(s.dispatch({ type: 'delegate', parentId: 'sub', agentId: 'too-deep', roleId: 'reader', grant: readerGrant, budget: B(1) }), 'DELEGATION_LIMIT');
    ok(s.dispatch(delegate('writer-1', 'writer', writerGrant())));
    refused(s.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'writer-2', roleId: 'writer', grant: writerGrant(), budget: B(1) }), 'DELEGATION_LIMIT');
    refused(s.dispatch(delegate('writer-3', 'writer', { ...writerGrant(), resources: [SHEET, SHEET_2] })), 'DELEGATION_LIMIT');
    clean(s);
    ok(s.dispatch({ type: 'cancel', agentId: 'writer-1', reason: 'done' }));
    ok(s.dispatch({ type: 'delegate', parentId: 'lead', agentId: 'writer-2', roleId: 'writer', grant: writerGrant(), budget: B(1) }));
    clean(s);
  });

  it('D2: a required reader fails the coordinator; others escalate to the user', () => {
    const a = sim();
    ok(a.dispatch(delegate('reader-1', 'reader', readerGrant, B(10), true)));
    ok(a.dispatch(delegate('writer-1', 'writer', writerGrant())));
    ok(a.dispatch({ type: 'fail', agentId: 'reader-1', reason: 'synthetic extraction failure' }));
    expect(a.agents.get('root')!.status).toBe('failed');
    expect(a.agents.get('writer-1')!.status).toBe('cancelled');
    clean(a);

    for (const [id, roleId, grant] of [['reader-1', 'reader', readerGrant], ['writer-1', 'writer', writerGrant()], ['res-1', 'researcher', researcherGrant]] as const) {
      const b = sim();
      ok(b.dispatch(delegate(id, roleId, grant)));
      ok(b.dispatch({ type: 'fail', agentId: id, reason: 'synthetic failure' }));
      expect(b.agents.get('root')!.status).toBe('awaiting_user');
      clean(b);
    }
  });

  it('D4: TTLs capped per kind; conversations wait for the M7 lease', () => {
    const s = sim();
    ok(s.dispatch(delegate('writer-1', 'writer', writerGrant())));
    ok(s.dispatch(delegate('res-1', 'researcher', researcherGrant)));
    refused(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: 'tab:3', ttlMs: 60_001 }), 'INVALID_INPUT');
    ok(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: 'tab:3', ttlMs: 60_000 }));
    refused(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_001 }), 'INVALID_INPUT');
    ok(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_000 }));
    refused(s.dispatch({ type: 'acquire', agentId: 'res-1', resource: CONV, ttlMs: 1000 }), 'NOT_GRANTED');
    clean(s);
  });

  it('D5: priority comes from the role, then depth; a request cannot raise it', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader', { ...readerGrant, tabs: [3] })));
    ok(s.dispatch(delegate('writer-1', 'writer', writerGrant())));
    const res = s.dispatch({
      type: 'arbitrate',
      requests: [
        { resource: 'tab:3', agentId: 'reader-1', priority: 1_000_000, ttlMs: 1000 },
        { resource: 'tab:3', agentId: 'writer-1', priority: -5, ttlMs: 1000 },
        { resource: 'tab:3', agentId: 'root', priority: 999, ttlMs: 1000 },
      ],
    });
    ok(res);
    expect(s.leases.leases.get('tab:3')!.holder).toBe('writer-1');
    // Same role: nearer the root wins.
    const t = sim();
    ok(t.dispatch(delegate('lead', 'coordinator', { ...adr014RootGrant(SCOPE), maxDelegationDepth: 1 })));
    ok(t.dispatch({ type: 'arbitrate', requests: [{ resource: 'tab:1', agentId: 'lead', priority: 9, ttlMs: 1000 }, { resource: 'tab:1', agentId: 'root', priority: 0, ttlMs: 1000 }] }));
    expect(t.leases.leases.get('tab:1')!.holder).toBe('root');
  });
});

/** A store wrapper that "crashes" (throws) instead of saving a chosen outcome. */
class CrashingStore implements DelegationLogStore {
  crashOnSettleOf?: SimCommand['type'];
  constructor(private readonly inner: DelegationLogStore) {}
  load(logId: string) {
    return this.inner.load(logId);
  }
  async commit(logId: string, changes: LogCommit) {
    if (this.crashOnSettleOf && changes.settle?.length) {
      const entries = await this.inner.load(logId);
      if (changes.settle.some((s) => entries.find((e) => e.seq === s.seq)?.command.type === this.crashOnSettleOf)) throw new Error('synthetic crash before the outcome was saved');
    }
    return this.inner.commit(logId, changes);
  }
  delete(logId: string) {
    return this.inner.delete(logId);
  }
}

let dbCounter = 0;
async function stores() {
  const db = await openDelegationDatabase(`delegation-test-${++dbCounter}`);
  const inner = new IndexedDbDelegationLogStore(async () => db);
  return { db, inner, crashing: new CrashingStore(inner) };
}
const open = (store: DelegationLogStore) => DurableDelegation.open(store, 'task-Synthetic-0000', ROLES, OPTS);

function snapshot(s: MultiAgentSimulation) {
  return JSON.stringify({
    now: s.now,
    agents: [...s.agents],
    leases: [...s.leases.leases],
    fences: [...s.leases.fences],
    uncertain: [...s.uncertain],
    quarantine: [...s.quarantine],
    log: s.log,
    events: s.events,
  });
}

async function crashAfter(store: CrashingStore, setup: SimCommand[], crashing: SimCommand) {
  const { delegation } = await open(store);
  for (const c of setup) ok(await delegation.dispatch(c));
  store.crashOnSettleOf = crashing.type;
  await expect(delegation.dispatch(crashing)).rejects.toThrow(/synthetic crash/);
  // The in-memory instance is unusable; only a reopen (reconciliation) continues.
  await expect(delegation.dispatch({ type: 'tick', to: 1 })).rejects.toThrow(/reopen/);
  store.crashOnSettleOf = undefined;
  return open(store);
}

describe('durable delegation log and restart reconciliation', () => {
  it('persists intent before applying and outcome after; reopening replays exactly', async () => {
    const { inner } = await stores();
    const { delegation } = await open(inner);
    const script: SimCommand[] = [
      ROOT,
      delegate('reader-1', 'reader', readerGrant, B(10), true),
      delegate('writer-1', 'writer', writerGrant()),
      { type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_000 },
      { type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(2), resource: SHEET, fence: 1 },
      delegate('reader-2', 'reader', readerGrant, B(500)),
      { type: 'tick', to: 5000 },
      { type: 'complete', agentId: 'writer-1' },
    ];
    for (const c of script) await delegation.dispatch(c);
    expect(delegation.sim.log.map((e) => e.outcome)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied', 'refused', 'applied', 'applied']);
    const stored = await inner.load('task-Synthetic-0000');
    expect(stored).toEqual(delegation.sim.log);

    // Expected state after a worker restart: the same state with running agents paused.
    const expected = MultiAgentSimulation.replay(ROLES, delegation.sim.log, 0, OPTS);
    expect(snapshot(expected)).toBe(snapshot(delegation.sim));
    ok(expected.dispatch({ type: 'restart' }));

    const { delegation: reopened, report } = await open(inner);
    expect(report).toMatchObject({ uncertain: [], abandoned: [], paused: ['reader-1', 'root'], changed: true });
    expect(snapshot(reopened.sim)).toBe(snapshot(expected));
    expect(checkInvariants(reopened.sim)).toEqual([]);

    // Idempotent: reopening again changes nothing.
    const again = await open(inner);
    expect(again.report.changed).toBe(false);
    expect(snapshot(again.delegation.sim)).toBe(snapshot(expected));
    // Paused agents continue only when the user resumes them.
    ok(await again.delegation.dispatch({ type: 'resume', agentId: 'root' }));
    expect(again.delegation.sim.agents.get('root')!.status).toBe('running');
  });

  it('crash after delegate: the child exists but waits for the user; it is never re-delegated', async () => {
    const { crashing } = await stores();
    const { delegation, report } = await crashAfter(crashing, [ROOT], delegate('writer-1', 'writer', writerGrant(), B(20)));
    const s = delegation.sim;
    expect(report.uncertain).toEqual([expect.objectContaining({ seq: 2, commandType: 'delegate', agents: ['writer-1'], resources: [] })]);
    expect(s.log.filter((e) => e.command.type === 'delegate')).toHaveLength(1);
    expect(s.log[1]!.outcome).toBe('uncertain');
    expect(s.agents.get('writer-1')!.status).toBe('awaiting_user');
    expect(s.agents.get('root')!.status).toBe('awaiting_user'); // paused by restart
    expect(s.agents.get('root')!.budget.reserved).toEqual(B(20)); // conservatively still reserved
    expect(checkInvariants(s)).toEqual([]);
    refused(await delegation.dispatch({ type: 'resume', agentId: 'writer-1' }), 'UNCERTAIN_PENDING');
    // The same id cannot be delegated again either.
    ok(await delegation.dispatch({ type: 'resume', agentId: 'root' }));
    refused(await delegation.dispatch(delegate('writer-1', 'writer', writerGrant(), B(20))), 'INVALID_INPUT');
    // The user checks and stops it: the subtree is cancelled and its budget returned.
    ok(await delegation.dispatch({ type: 'resolveUncertain', seq: 2, decision: 'stop' }));
    expect(s.agents.get('writer-1')!.status).toBe('cancelled');
    expect(remaining(s.agents.get('root')!.budget)).toEqual(B(100));
    expect(checkInvariants(s)).toEqual([]);
    const reopened = await open(crashing);
    ok(s.dispatch({ type: 'restart' }));
    expect(snapshot(reopened.delegation.sim)).toBe(snapshot(s));
  });

  it('crash after a delegation that validation refuses settles it as refused, not uncertain', async () => {
    const { crashing } = await stores();
    const { delegation, report } = await crashAfter(crashing, [ROOT], delegate('writer-1', 'writer', writerGrant(), B(500)));
    expect(report.uncertain).toEqual([]);
    expect(report.settled).toEqual([{ seq: 2, outcome: 'refused', refusal: 'BUDGET_EXCEEDED' }]);
    expect(delegation.sim.agents.has('writer-1')).toBe(false);
  });

  it('crash after lease: the fence is consumed and never re-issued until the user decides', async () => {
    const { crashing } = await stores();
    const setup = [ROOT, delegate('reader-1', 'reader', { ...readerGrant, tabs: [2] }), delegate('reader-2', 'reader', { ...readerGrant, tabs: [2] })];
    const { delegation, report } = await crashAfter(crashing, setup, { type: 'acquire', agentId: 'reader-1', resource: 'tab:2', ttlMs: 60_000 });
    const s = delegation.sim;
    expect(report.uncertain).toEqual([expect.objectContaining({ commandType: 'acquire', agents: ['reader-1'], resources: ['tab:2'], fences: { 'tab:2': 1 } })]);
    expect(s.leases.leases.get('tab:2')).toMatchObject({ holder: 'reader-1', fence: 1 });
    expect(s.quarantine.get('tab:2')).toBe(4);
    ok(await delegation.dispatch({ type: 'resume', agentId: 'reader-2' }));
    refused(await delegation.dispatch({ type: 'acquire', agentId: 'reader-1', resource: 'tab:2', ttlMs: 1000 }), 'UNCERTAIN_PENDING'); // no renewal
    ok(await delegation.dispatch({ type: 'tick', to: 60_000 })); // lease expires
    refused(await delegation.dispatch({ type: 'acquire', agentId: 'reader-2', resource: 'tab:2', ttlMs: 1000 }), 'UNCERTAIN_PENDING');
    expect(s.leases.fences.get('tab:2')).toBe(1);
    expect(checkInvariants(s)).toEqual([]);
    ok(await delegation.dispatch({ type: 'resolveUncertain', seq: 4, decision: 'continue' }));
    expect(s.agents.get('reader-1')!.status).toBe('running');
    ok(await delegation.dispatch({ type: 'acquire', agentId: 'reader-2', resource: 'tab:2', ttlMs: 1000 }));
    expect(s.leases.leases.get('tab:2')!.fence).toBe(2);
    expect(checkInvariants(s)).toEqual([]);
  });

  it('crash during an external write: cost charged, writer paused, sheet held without a new fence', async () => {
    const { crashing } = await stores();
    const setup = [ROOT, delegate('writer-1', 'writer', writerGrant(), B(20)), { type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_000 } as SimCommand];
    const write: SimCommand = { type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(3), resource: SHEET, fence: 1 };
    const { delegation, report } = await crashAfter(crashing, setup, write);
    const s = delegation.sim;
    expect(report.uncertain).toEqual([expect.objectContaining({ seq: 4, commandType: 'act', agents: ['writer-1'], resources: [SHEET], fences: { [SHEET]: 1 } })]);
    expect(s.agents.get('writer-1')!.budget.spent).toEqual(B(3));
    expect(s.agents.get('writer-1')!.status).toBe('awaiting_user');
    expect(s.log.filter((e) => e.command.type === 'act')).toHaveLength(1); // never retried
    ok(await delegation.dispatch({ type: 'resume', agentId: 'root' }));
    refused(await delegation.dispatch(write), 'AGENT_TERMINAL'); // paused agents cannot act
    // Even after the writer is cancelled and the lease has expired, nobody gets a new fence.
    ok(await delegation.dispatch({ type: 'cancel', agentId: 'writer-1', reason: 'user stopped it' }));
    ok(await delegation.dispatch({ type: 'tick', to: 200_000 }));
    ok(await delegation.dispatch(delegate('writer-2', 'writer', writerGrant(), B(5))));
    refused(await delegation.dispatch({ type: 'acquire', agentId: 'writer-2', resource: SHEET, ttlMs: 1000 }), 'UNCERTAIN_PENDING');
    expect(s.leases.fences.get(SHEET)).toBe(1);
    expect(checkInvariants(s)).toEqual([]);
    ok(await delegation.dispatch({ type: 'resolveUncertain', seq: 4, decision: 'stop' }));
    ok(await delegation.dispatch({ type: 'acquire', agentId: 'writer-2', resource: SHEET, ttlMs: 1000 }));
    expect(s.leases.leases.get(SHEET)!.fence).toBe(2);
    expect(checkInvariants(s)).toEqual([]);
    // Replay of the whole durable log reproduces the live state.
    const reopened = await open(crashing);
    const expected = MultiAgentSimulation.replay(ROLES, s.log, 0, OPTS);
    ok(expected.dispatch({ type: 'restart' }));
    expect(snapshot(reopened.delegation.sim)).toBe(snapshot(expected));
  });

  it('an interrupted internal command is abandoned (not applied, not retried)', async () => {
    const { crashing } = await stores();
    const { delegation, report } = await crashAfter(crashing, [ROOT], { type: 'tick', to: 9000 });
    expect(report.abandoned).toEqual([2]);
    expect(report.uncertain).toEqual([]);
    expect(delegation.sim.now).toBe(0);
    expect(delegation.sim.log[1]!.outcome).toBe('abandoned');
  });

  it('reconciliation refuses a log with a gap or an unsettled entry in replay', () => {
    expect(() => reconcileLog(ROLES, [{ seq: 2, at: 0, command: ROOT }], OPTS)).toThrow(/gap/);
    expect(() => MultiAgentSimulation.replay(ROLES, [{ seq: 1, at: 0, command: ROOT }], 0, OPTS)).toThrow(/unsettled/);
  });

  it('the store never overwrites an outcome, commits atomically and refuses newer records', async () => {
    const { db, inner } = await stores();
    const id = 'task-Synthetic-0001';
    await inner.commit(id, { append: [{ seq: 1, at: 0, command: ROOT }] });
    await inner.commit(id, { settle: [{ seq: 1, outcome: 'applied' }] });
    await expect(inner.commit(id, { settle: [{ seq: 1, outcome: 'refused' }] })).rejects.toThrow(/already has outcome/);
    await expect(inner.commit(id, { append: [{ seq: 1, at: 0, command: ROOT }] })).rejects.toThrow();
    // A failing settle aborts the append in the same commit.
    await expect(inner.commit(id, { append: [{ seq: 2, at: 0, command: { type: 'tick', to: 1 } }], settle: [{ seq: 9, outcome: 'applied' }] })).rejects.toThrow(/no entry 9/);
    expect(await inner.load(id)).toEqual([{ seq: 1, at: 0, command: ROOT, outcome: 'applied' }]);
    await expect(inner.commit('bad id!', {})).rejects.toThrow(/Invalid delegation log id/);
    // Separate logs are separate.
    expect(await inner.load('task-Synthetic-other')).toEqual([]);
    const tx = db.transaction('entries', 'readwrite');
    tx.objectStore('entries').put({ key: entryKey(id, 2), logId: id, seq: 2, at: 0, command: { type: 'tick', to: 1 }, schemaVersion: DELEGATION_RECORD_VERSION + 1 });
    await new Promise((r) => (tx.oncomplete = r));
    await expect(inner.load(id)).rejects.toThrow(/newer version/);
    await inner.delete(id);
    expect(await inner.load(id)).toEqual([]);
    expect([...db.objectStoreNames]).toEqual(['entries']);
  });
});

describe('seeded crash injection under ADR-014 roles', () => {
  // Deterministic PRNG (mulberry32) so failures reproduce.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const seen = new Set<string>();
  const grants: Record<string, CapabilityGrant> = { reader: readerGrant, writer: writerGrant(), researcher: researcherGrant };

  it.each([1, 2, 3, 4, 5])('seed %i: every crash point reconciles to a sound, replayable state', (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const live = new MultiAgentSimulation(ROLES, 0, OPTS);
    live.dispatch(ROOT);
    const ids = ['root'];
    for (let i = 0; i < 150; i++) {
      const id = pick(ids);
      const k = r();
      let cmd: SimCommand;
      if (k < 0.15) {
        const roleId = pick(['reader', 'writer', 'researcher']);
        const child = `${roleId}-${i}`;
        ids.push(child);
        cmd = { type: 'delegate', parentId: pick(ids), agentId: child, roleId, grant: grants[roleId]!, budget: B(1 + Math.floor(r() * 5)), required: r() < 0.5 };
      } else if (k < 0.35) cmd = { type: 'acquire', agentId: id, resource: pick(['tab:1', 'tab:2', 'tab:3', SHEET]), ttlMs: pick([1000, 60_000]) };
      else if (k < 0.6) {
        const resource = pick([undefined, 'tab:3', SHEET]);
        cmd = { type: 'act', agentId: id, tool: pick(['type', 'snapshot']), effect: resource ? 'external.write' : 'read', cost: B(1), ...(resource && { resource, fence: live.leases.fences.get(resource) ?? 1 }) };
      } else if (k < 0.7) cmd = { type: 'tick', to: live.now + Math.floor(r() * 40_000) };
      else if (k < 0.78) cmd = { type: 'fail', agentId: id, reason: 'injected fault' };
      else if (k < 0.84) cmd = { type: 'complete', agentId: id };
      else if (k < 0.9) cmd = { type: 'resume', agentId: id };
      else if (k < 0.95) cmd = { type: 'release', agentId: id, resource: pick(['tab:3', SHEET]) };
      else cmd = { type: 'cancel', agentId: id, reason: 'injected cancel' };
      live.dispatch(cmd);

      // Crash with this command's intent saved but not its outcome.
      const log = structuredClone(live.log);
      delete log[log.length - 1]!.outcome;
      delete log[log.length - 1]!.refusal;
      const rec = reconcileLog(ROLES, log, OPTS);
      expect(checkInvariants(rec.sim)).toEqual([]);
      expect([...rec.sim.agents.values()].some((a) => a.status === 'running')).toBe(false);
      const interrupted = rec.sim.log[log.length - 1]!;
      expect(interrupted.command).toEqual(cmd); // never retried or rewritten
      expect(['refused', 'uncertain', 'abandoned', 'applied']).toContain(interrupted.outcome);
      seen.add(interrupted.outcome!);
      // Replaying the reconciled log reproduces the reconciled state, and reconciling again changes nothing.
      const replayed = MultiAgentSimulation.replay(ROLES, rec.sim.log, 0, OPTS);
      expect(snapshot(replayed)).toBe(snapshot(rec.sim));
      expect(reconcileLog(ROLES, rec.sim.log, OPTS).changed).toBe(false);
    }
    expect(checkInvariants(live)).toEqual([]);
  });

  it('the seeds exercised uncertain, refused and abandoned crash outcomes', () => {
    for (const o of ['uncertain', 'refused', 'abandoned']) expect(seen).toContain(o);
  });
});

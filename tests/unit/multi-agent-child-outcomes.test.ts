/**
 * M10 rollout gate 3 (issue #11): child failures are decided from their M8
 * classification (ADR-014 D2 applied per class), and child results carry M9
 * provenance; only verified results can be promoted. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { remaining } from '../../src/agent/multi/budget';
import { childFailureDisposition, DENIAL_CLASSES, type ChildFailure, normalizeChildFailure, toNewMemoryRecord, type ReportedFailure } from '../../src/agent/multi/childOutcomes';
import { ADR014_SIMULATION_OPTIONS, READ_TOOLS, WRITE_TOOLS, adr014RootGrant, adr014Roles, type TaskScope } from '../../src/agent/multi/defaults';
import { DurableDelegation, IndexedDbDelegationLogStore, openDelegationDatabase, type DelegationLogStore, type LogCommit } from '../../src/agent/multi/durableLog';
import { checkInvariants } from '../../src/agent/multi/invariants';
import { MultiAgentSimulation, type SimCommand } from '../../src/agent/multi/simulation';
import type { Budget, CapabilityGrant } from '../../src/agent/multi/types';
import { DEFAULT_RECOVERY_LIMITS } from '../../src/agent/recovery/RecoverySupervisor';
import { FAILURE_CLASSES, classifyActionResult, recoveryTierOf, type FailureClass } from '../../src/agent/recovery/failureTaxonomy';
import { createRecord, isTrusted } from '../../src/storage/memory/records';
import type { VerificationEvidenceInput } from '../../src/storage/memory/types';
import type { ActionResult, ErrorCode } from '../../src/shared/types/results';

const SHEET = 'sheet:Synthetic0000';
const CONV = 'conv:Synthetic-example';
const SCOPE: TaskScope = {
  tools: [...READ_TOOLS, ...WRITE_TOOLS],
  effects: ['read', 'browser.write', 'external.write'],
  domains: ['example.test'],
  tabs: [1, 2, 3],
  resources: [SHEET, CONV],
  executionMode: 'supervised',
};
const ROLES = adr014Roles(SCOPE);
const OPTS = ADR014_SIMULATION_OPTIONS;
const role = (id: string) => ROLES.find((r) => r.id === id)!;
const B = (actions: number): Budget => ({ actions, modelCalls: actions, activeMs: actions * 1000 });
const ok = (res: { ok: boolean }) => expect(res).toMatchObject({ ok: true });
const refused = (res: { ok: boolean; refusal?: { code: string } }, code: string) => expect(res).toMatchObject({ ok: false, refusal: { code } });

const GRANTS: Record<string, CapabilityGrant> = {
  reader: { ...role('reader').grant, tabs: [2] },
  writer: { ...role('writer').grant, tabs: [3], resources: [SHEET] },
  researcher: { ...role('researcher').grant, tabs: [1], resources: [CONV] },
  coordinator: { ...adr014RootGrant(SCOPE), resources: [], maxDelegationDepth: 1 },
};
const ROOT: SimCommand = { type: 'createRoot', agentId: 'root', roleId: 'coordinator', grant: adr014RootGrant(SCOPE), budget: B(100) };
const delegate = (agentId: string, roleId: string, opts: { required?: boolean; task?: string; budget?: Budget; parentId?: string } = {}): SimCommand => ({
  type: 'delegate',
  parentId: opts.parentId ?? 'root',
  agentId,
  roleId,
  grant: GRANTS[roleId]!,
  budget: opts.budget ?? B(10),
  ...(opts.required !== undefined && { required: opts.required }),
  ...(opts.task !== undefined && { task: opts.task }),
});
function sim(): MultiAgentSimulation {
  const s = new MultiAgentSimulation(ROLES, 0, OPTS);
  ok(s.dispatch(ROOT));
  return s;
}
const clean = (s: MultiAgentSimulation) => expect(checkInvariants(s)).toEqual([]);

/** The classification the M8 taxonomy gives a class: possible effect only for uncertain_effect. */
const reported = (cls: FailureClass, code: ErrorCode = 'INTERNAL'): ReportedFailure => ({
  class: cls,
  effect: cls === 'uncertain_effect' ? 'possible' : 'none',
  retrySafe: cls !== 'uncertain_effect',
  code,
});
const norm = (cls: FailureClass): ChildFailure => {
  const n = normalizeChildFailure(reported(cls));
  if (!n.ok) throw new Error(n.refusal.message);
  return n.value;
};
const fail = (agentId: string, failure: ReportedFailure): SimCommand => ({ type: 'fail', agentId, reason: 'synthetic failure', failure });

function snapshot(s: MultiAgentSimulation) {
  return JSON.stringify({
    now: s.now,
    agents: [...s.agents],
    leases: [...s.leases.leases],
    fences: [...s.leases.fences],
    uncertain: [...s.uncertain],
    quarantine: [...s.quarantine],
    results: [...s.results],
    log: s.log,
    events: s.events,
  });
}

describe('M8 classification of child failures', () => {
  it('normalizes what a child reports: tier from the class, possible effect never retry-safe', () => {
    expect(FAILURE_CLASSES).toHaveLength(22);
    for (const cls of FAILURE_CLASSES) {
      const n = normalizeChildFailure({ class: cls, effect: 'none', retrySafe: true, code: 'INTERNAL' });
      expect(n).toMatchObject({ ok: true, value: { class: cls, tier: recoveryTierOf(cls) } });
    }
    // A reporter cannot downgrade uncertain_effect or claim a possible effect is retry-safe.
    expect(normalizeChildFailure({ class: 'uncertain_effect', effect: 'none', retrySafe: true, code: 'TIMEOUT' })).toMatchObject({ ok: true, value: { effect: 'possible', retrySafe: false } });
    expect(normalizeChildFailure({ class: 'transient', effect: 'possible', retrySafe: true, code: 'TIMEOUT' })).toMatchObject({ ok: true, value: { effect: 'possible', retrySafe: false } });
    // A reported tier is ignored.
    expect(normalizeChildFailure({ class: 'policy', tier: 'deterministic', effect: 'none', retrySafe: true, code: 'POLICY_BLOCKED' })).toMatchObject({ ok: true, value: { tier: 'replan' } });
    for (const bad of [undefined, null, {}, { class: 'made_up', effect: 'none', retrySafe: true, code: 'X' }, { class: 'transient', effect: 'maybe', retrySafe: true, code: 'X' }, { class: 'transient', effect: 'none', retrySafe: 'yes', code: 'X' }, { class: 'transient', effect: 'none', retrySafe: true, code: 'not a code' }]) {
      expect(normalizeChildFailure(bad)).toMatchObject({ ok: false, refusal: { code: 'INVALID_INPUT' } });
    }
  });

  it('maps every class to one D2 disposition', () => {
    const ctx = { retries: 0, maxRetries: 2, remainingActions: 5 };
    const table = Object.fromEntries(FAILURE_CLASSES.map((cls) => [cls, childFailureDisposition(norm(cls), ctx)]));
    expect(table).toEqual({
      transient: 'retry',
      navigation: 'retry',
      uncertain_effect: 'uncertain',
      policy: 'denied',
      permission: 'denied',
      user_decision: 'denied',
      stale_approval: 'denied',
      targeting: 'role_policy',
      tab_gone: 'role_policy',
      restricted_page: 'role_policy',
      budget: 'role_policy',
      internal: 'role_policy',
      provider_not_configured: 'role_policy',
      provider_offline: 'role_policy',
      provider_timeout: 'role_policy',
      provider_auth: 'role_policy',
      provider_missing_model: 'role_policy',
      provider_rate_limited: 'role_policy',
      provider_unavailable: 'role_policy',
      provider_context_overflow: 'role_policy',
      provider_invalid_output: 'role_policy',
      provider_cancelled: 'role_policy',
    });
    const transient = norm('transient');
    expect(childFailureDisposition(transient, { ...ctx, retries: 2 })).toBe('role_policy');
    expect(childFailureDisposition(transient, { ...ctx, remainingActions: 0 })).toBe('role_policy');
  });

  it('takes classifications straight from the M8 taxonomy', () => {
    const result = (type: 'click' | 'snapshot', code: string) => ({ success: false, action: { type, ref: 'e1' }, error: { code, message: 'Synthetic failure' }, timestamp: 0, durationMs: 0 }) as unknown as ActionResult;
    const click = classifyActionResult(result('click', 'TIMEOUT'))!;
    const read = classifyActionResult(result('snapshot', 'TIMEOUT'))!;
    const rejected = classifyActionResult(result('click', 'APPROVAL_REJECTED'))!;
    const s = sim();
    ok(s.dispatch(delegate('writer-1', 'writer', { task: 'write-Synthetic' })));
    ok(s.dispatch(delegate('reader-1', 'reader', { task: 'read-Synthetic' })));
    ok(s.dispatch(delegate('reader-2', 'reader', { task: 'read-Synthetic-2' })));
    expect(s.dispatch(fail('reader-1', read))).toEqual({ ok: true, value: 'retry' });
    expect(s.dispatch(fail('reader-2', rejected))).toEqual({ ok: true, value: 'denied' });
    expect(s.dispatch(fail('writer-1', click))).toEqual({ ok: true, value: 'uncertain' });
    clean(s);
  });
});

type ChildCase = { roleId: string; required?: boolean; policy: 'fail' | 'escalate' };
const CHILDREN: ChildCase[] = [
  { roleId: 'reader', policy: 'escalate' },
  { roleId: 'reader', required: true, policy: 'fail' },
  { roleId: 'writer', policy: 'escalate' },
  { roleId: 'researcher', policy: 'escalate' },
  { roleId: 'coordinator', policy: 'escalate' },
];

describe('ADR-014 D2 applied per failure class and child role', () => {
  const cases = FAILURE_CLASSES.flatMap((cls) => CHILDREN.map((c) => [cls, c] as const));
  it.each(cases)('%s from %o', (cls, c) => {
    const s = sim();
    ok(s.dispatch(delegate('sib', 'reader', { task: 'sibling-Synthetic' })));
    ok(s.dispatch(delegate('kid', c.roleId, { required: c.required, task: 'task-Synthetic' })));
    const res = s.dispatch(fail('kid', reported(cls)));
    ok(res);
    const kid = s.agents.get('kid')!;
    const root = s.agents.get('root')!;
    const disposition = (res as { value: string }).value;
    expect(kid.failures).toEqual([expect.objectContaining({ class: cls, tier: recoveryTierOf(cls), disposition })]);
    clean(s);

    if (cls === 'uncertain_effect') {
      // Never retried, never failed: paused with its resources on hold; the parent is asked whatever the role policy.
      expect(disposition).toBe('uncertain');
      expect(kid.status).toBe('awaiting_user');
      expect(root.status).toBe('awaiting_user');
      const rec = [...s.uncertain.values()][0]!;
      expect(rec).toMatchObject({ commandType: 'fail', agents: ['kid'], resources: kid.grant.resources });
      for (const r of kid.grant.resources) expect(s.quarantine.get(r)).toBe(rec.seq);
      refused(s.dispatch({ type: 'resume', agentId: 'kid' }), 'UNCERTAIN_PENDING');
    } else if (DENIAL_CLASSES.includes(cls)) {
      expect(disposition).toBe('denied');
      expect(kid.status).toBe('failed');
      expect(root.status).toBe(c.policy === 'fail' ? 'failed' : 'awaiting_user');
    } else if (recoveryTierOf(cls) === 'deterministic') {
      // Retried inside the child: it keeps running and the parent is untouched.
      expect(disposition).toBe('retry');
      expect(kid.status).toBe('running');
      expect(root.status).toBe('running');
      expect(s.events.at(-1)).toEqual({ type: 'child_retry', agentId: 'kid', attempt: 1, failureClass: cls });
    } else {
      expect(disposition).toBe('role_policy');
      expect(kid.status).toBe('failed');
      expect(root.status).toBe(c.policy === 'fail' ? 'failed' : 'awaiting_user');
    }
    // A sibling is cancelled only when the failure propagated.
    expect(s.agents.get('sib')!.status).toBe(root.status === 'failed' ? 'cancelled' : 'running');

    // Never retried: the same task cannot be delegated again after a denial or a possible effect
    // (an uncertain child is first stopped by the person, which also lifts its hold).
    if (disposition === 'uncertain') ok(s.dispatch({ type: 'resolveUncertain', seq: [...s.uncertain.keys()][0]!, decision: 'stop' }));
    if (root.status === 'awaiting_user' && !s.uncertainFor('root').length) ok(s.dispatch({ type: 'resume', agentId: 'root' }));
    if (root.status === 'running' && disposition !== 'retry') {
      const again = s.dispatch(delegate('kid-2', 'reader', { task: 'task-Synthetic' }));
      if (disposition === 'denied' || disposition === 'uncertain') refused(again, 'NOT_RETRYABLE');
      else ok(again);
    }
    clean(s);
  });

  it('deterministic retries stop at the M8 limit and at the end of the child budget', () => {
    const s = sim();
    ok(s.dispatch(delegate('kid', 'reader', { required: true, budget: B(5) })));
    expect(DEFAULT_RECOVERY_LIMITS.maxRetries).toBe(2);
    expect(s.dispatch(fail('kid', reported('transient', 'TIMEOUT')))).toEqual({ ok: true, value: 'retry' });
    expect(s.dispatch(fail('kid', reported('navigation', 'NAVIGATION_FAILED')))).toEqual({ ok: true, value: 'retry' });
    clean(s);
    expect(s.dispatch(fail('kid', reported('transient', 'TIMEOUT')))).toEqual({ ok: true, value: 'role_policy' });
    expect(s.agents.get('root')!.status).toBe('failed');
    clean(s);

    const t = sim();
    ok(t.dispatch(delegate('kid', 'reader', { budget: B(1) })));
    ok(t.dispatch({ type: 'act', agentId: 'kid', tool: 'snapshot', effect: 'read', cost: B(1) }));
    expect(remaining(t.agents.get('kid')!.budget).actions).toBe(0);
    expect(t.dispatch(fail('kid', reported('transient')))).toEqual({ ok: true, value: 'role_policy' });
    expect(t.agents.get('root')!.status).toBe('awaiting_user');
    clean(t);

    const u = new MultiAgentSimulation(ROLES, 0, { ...OPTS, maxChildRetries: 0 });
    ok(u.dispatch(ROOT));
    ok(u.dispatch(delegate('kid', 'reader')));
    expect(u.dispatch(fail('kid', reported('transient')))).toEqual({ ok: true, value: 'role_policy' });
    clean(u);
  });

  it('an uncertain write keeps its lease fence on hold until a person decides', () => {
    const s = sim();
    ok(s.dispatch(delegate('writer-1', 'writer', { task: 'write-Synthetic' })));
    ok(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 120_000 }));
    ok(s.dispatch({ type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(1), resource: SHEET, fence: 1 }));
    ok(s.dispatch(fail('writer-1', reported('uncertain_effect', 'TIMEOUT'))));
    const seq = s.log.length;
    expect(s.uncertain.get(seq)).toMatchObject({ resources: [SHEET], fences: { [SHEET]: 1 } });
    // A transient report afterwards is not a way around it: the writer is paused, so nothing is retried.
    refused(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 1000 }), 'UNCERTAIN_PENDING');
    ok(s.dispatch({ type: 'tick', to: 200_000 }));
    refused(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 1000 }), 'UNCERTAIN_PENDING');
    clean(s);
    ok(s.dispatch({ type: 'resolveUncertain', seq, decision: 'continue' }));
    expect(s.agents.get('writer-1')!.status).toBe('running');
    expect(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 1000 })).toMatchObject({ ok: true, value: { fence: 2 } });
    clean(s);
  });

  it('two open records on one resource: resolving one keeps the hold for the other', () => {
    const s = sim();
    ok(s.dispatch(delegate('writer-1', 'writer')));
    ok(s.dispatch({ type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 1000 }));
    // First record from an interrupted act (restart reconciliation), then a classified uncertain failure.
    const first = s.dispatchUncertain({ type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(1), resource: SHEET, fence: 1 });
    ok(first);
    ok(s.dispatch({ type: 'resolveUncertain', seq: s.log.length, decision: 'continue' }));
    ok(s.dispatch({ type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(1), resource: SHEET, fence: 1 }));
    const a = s.dispatchUncertain({ type: 'act', agentId: 'writer-1', tool: 'type', effect: 'external.write', cost: B(1), resource: SHEET, fence: 1 });
    ok(a);
    const seqA = s.log.length;
    ok(s.dispatch(fail('writer-1', reported('uncertain_effect'))));
    const seqB = s.log.length;
    ok(s.dispatch({ type: 'resolveUncertain', seq: seqB, decision: 'continue' }));
    expect(s.quarantine.get(SHEET)).toBe(seqA);
    clean(s);
  });

  it('a task is delegated to one live child at a time', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader', { task: 'extract-Synthetic' })));
    refused(s.dispatch(delegate('reader-2', 'reader', { task: 'extract-Synthetic' })), 'DELEGATION_LIMIT');
    refused(s.dispatch(delegate('reader-3', 'reader', { task: 'not a task' })), 'INVALID_INPUT');
    ok(s.dispatch({ type: 'complete', agentId: 'reader-1' }));
    ok(s.dispatch(delegate('reader-2', 'reader', { task: 'extract-Synthetic' })));
    clean(s);
  });

  it('an unclassified failure keeps the gate 1 behaviour', () => {
    const s = sim();
    ok(s.dispatch(delegate('kid', 'reader', { required: true })));
    ok(s.dispatch({ type: 'fail', agentId: 'kid', reason: 'synthetic' }));
    expect(s.agents.get('kid')!.failures).toBeUndefined();
    expect(s.agents.get('root')!.status).toBe('failed');
    clean(s);
  });

  it('refuses a malformed classification without changing state', () => {
    const s = sim();
    ok(s.dispatch(delegate('kid', 'reader')));
    const before = snapshot(s);
    const res = s.dispatch({ type: 'fail', agentId: 'kid', reason: 'x', failure: { class: 'made_up' } as unknown as ReportedFailure });
    refused(res, 'INVALID_INPUT');
    const after = JSON.parse(snapshot(s)) as { log: unknown[] };
    after.log.pop();
    expect(JSON.stringify(after)).toBe(JSON.stringify({ ...JSON.parse(before) }));
  });
});

const EVIDENCE = (observedAt: number, kind: VerificationEvidenceInput['kind'] = 'source_citation'): VerificationEvidenceInput[] => [{ kind, ref: 'citation-Synthetic-1', summary: 'Synthetic source checked by the coordinator', observedAt }];
const REPORT = (agentId: string, id = 'result-1', kind: 'fact' | 'procedure' = 'fact'): SimCommand => ({
  type: 'report',
  agentId,
  result: { id, kind, title: 'Synthetic finding', content: 'Example value 0000 appears on the synthetic page.', evidenceRefs: ['snapshot-Synthetic-1', 'citation-Synthetic-1'] },
});

describe('M9 provenance for child results', () => {
  it('stores each result as an unverified hypothesis with full provenance', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader', { task: 'extract-Synthetic' })));
    ok(s.dispatch({ type: 'tick', to: 500 }));
    const cmd = REPORT('reader-1');
    (cmd as unknown as { result: Record<string, unknown> }).result.verified = true; // a claim the child cannot make
    ok(s.dispatch(cmd));
    const r = s.results.get('result-1')!;
    expect(r.provenance).toEqual({
      source: 'agent',
      actor: 'reader-1',
      ref: 'extract-Synthetic',
      capturedAt: 500,
      childId: 'reader-1',
      roleId: 'reader',
      task: 'extract-Synthetic',
      recipient: 'root',
      evidenceRefs: ['snapshot-Synthetic-1', 'citation-Synthetic-1'],
      verified: false,
    });
    expect(r.record).toMatchObject({ id: 'result-1', projectId: 'root', status: 'hypothesis', provenance: { source: 'agent', actor: 'reader-1', ref: 'extract-Synthetic', capturedAt: 500 } });
    expect(isTrusted(r.record, s.now)).toBe(false);
    // Compatible with the M9 memory store as is.
    const stored = createRecord(toNewMemoryRecord(r, 'project-Synthetic', { kind: 'pinned' }), 'mem-1', 600);
    expect(stored).toMatchObject({ status: 'hypothesis', provenance: { source: 'agent', actor: 'reader-1', ref: 'extract-Synthetic', capturedAt: 500 } });
    clean(s);
  });

  it('the coordinator can promote only results it verified with sufficient evidence', () => {
    const s = sim();
    ok(s.dispatch(delegate('lead', 'coordinator', { budget: B(30) })));
    ok(s.dispatch(delegate('reader-1', 'reader', { parentId: 'lead' })));
    ok(s.dispatch(delegate('reader-2', 'reader')));
    ok(s.dispatch({ type: 'tick', to: 100 }));
    ok(s.dispatch(REPORT('reader-1')));
    ok(s.dispatch(REPORT('reader-1', 'proc-1', 'procedure')));
    refused(s.dispatch({ type: 'promote', agentId: 'lead', resultId: 'result-1' }), 'UNVERIFIED');
    // Only the recipient: not the reporter, a sibling or the grandparent.
    for (const other of ['reader-1', 'reader-2', 'root']) refused(s.dispatch({ type: 'verifyResult', agentId: other, resultId: 'result-1', evidence: EVIDENCE(100) }), 'NOT_GRANTED');
    refused(s.dispatch({ type: 'promote', agentId: 'root', resultId: 'result-1' }), 'NOT_GRANTED');
    refused(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'result-1', evidence: [] }), 'UNVERIFIED');
    refused(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'result-1', evidence: EVIDENCE(99) }), 'INVALID_INPUT');
    refused(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'result-1', evidence: EVIDENCE(101) }), 'INVALID_INPUT');
    // A citation alone cannot verify a procedure (M9 rule).
    refused(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'proc-1', evidence: EVIDENCE(100) }), 'UNVERIFIED');
    clean(s);
    ok(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'result-1', evidence: EVIDENCE(100) }));
    ok(s.dispatch({ type: 'promote', agentId: 'lead', resultId: 'result-1' }));
    refused(s.dispatch({ type: 'promote', agentId: 'lead', resultId: 'result-1' }), 'INVALID_INPUT');
    ok(s.dispatch({ type: 'rejectResult', agentId: 'lead', resultId: 'proc-1', reason: 'Synthetic steps did not work' }));
    refused(s.dispatch({ type: 'verifyResult', agentId: 'lead', resultId: 'proc-1', evidence: EVIDENCE(100, 'test_run') }), 'INVALID_INPUT');
    refused(s.dispatch({ type: 'promote', agentId: 'lead', resultId: 'proc-1' }), 'UNVERIFIED');
    expect(s.results.get('result-1')!.provenance.verified).toBe(false);
    expect(s.results.get('result-1')).toMatchObject({ promotedAt: 100, record: { status: 'verified', verifiedAt: 100 } });
    clean(s);
  });

  it('refuses reports that are not from a running child or not well formed, without changing state', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader')));
    ok(s.dispatch(REPORT('reader-1')));
    ok(s.dispatch(delegate('reader-2', 'reader')));
    ok(s.dispatch({ type: 'fail', agentId: 'reader-2', reason: 'x', failure: reported('targeting') }));
    ok(s.dispatch({ type: 'resume', agentId: 'root' }));
    const bad: Array<[SimCommand, string]> = [
      [REPORT('root', 'r-root'), 'INVALID_INPUT'],
      [REPORT('reader-2', 'r-failed'), 'AGENT_TERMINAL'],
      [REPORT('nobody', 'r-x'), 'UNKNOWN_AGENT'],
      [REPORT('reader-1'), 'INVALID_INPUT'],
      [{ ...REPORT('reader-1', 'r-2'), result: { id: 'r-2', kind: 'fact', title: 'Synthetic', content: 'Example', evidenceRefs: ['not a ref'] } } as SimCommand, 'INVALID_INPUT'],
      [{ ...REPORT('reader-1', 'r-3'), result: { id: 'r-3', kind: 'rumour', title: 'Synthetic', content: 'Example', evidenceRefs: [] } } as unknown as SimCommand, 'INVALID_INPUT'],
      [{ ...REPORT('reader-1', 'r-4'), result: { id: 'r-4', kind: 'fact', title: 'Synthetic', content: 'use header Authorization: Bearer abcdefghijklmnop1234', evidenceRefs: [] } } as SimCommand, 'INVALID_INPUT'],
      [{ ...REPORT('reader-1', 'r-5'), result: { id: 'r-5', kind: 'fact', title: '', content: 'Example', evidenceRefs: [] } } as SimCommand, 'INVALID_INPUT'],
    ];
    for (const [cmd, code] of bad) {
      const before = JSON.stringify([...s.results]);
      refused(s.dispatch(cmd), code);
      expect(JSON.stringify([...s.results])).toBe(before);
    }
    clean(s);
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
      if (changes.settle.some((x) => entries.find((e) => e.seq === x.seq)?.command.type === this.crashOnSettleOf)) throw new Error('synthetic crash before the outcome was saved');
    }
    return this.inner.commit(logId, changes);
  }
  delete(logId: string) {
    return this.inner.delete(logId);
  }
}
let dbCounter = 0;
async function store() {
  const db = await openDelegationDatabase(`delegation-gate3-test-${++dbCounter}`);
  return new CrashingStore(new IndexedDbDelegationLogStore(async () => db));
}
const open = (st: DelegationLogStore) => DurableDelegation.open(st, 'task-Synthetic-0003', ROLES, OPTS);

describe('durable logging and replay of child outcomes', () => {
  it('classified failures and results are logged durably and replay exactly', async () => {
    const st = await store();
    const { delegation } = await open(st);
    const script: SimCommand[] = [
      ROOT,
      delegate('reader-1', 'reader', { task: 'extract-Synthetic' }),
      delegate('writer-1', 'writer', { task: 'write-Synthetic' }),
      fail('reader-1', reported('transient', 'TIMEOUT')),
      { type: 'tick', to: 10 },
      REPORT('reader-1'),
      { type: 'verifyResult', agentId: 'root', resultId: 'result-1', evidence: EVIDENCE(10) },
      { type: 'promote', agentId: 'root', resultId: 'result-1' },
      { type: 'acquire', agentId: 'writer-1', resource: SHEET, ttlMs: 1000 },
      fail('writer-1', reported('uncertain_effect', 'TIMEOUT')),
      delegate('writer-2', 'writer', { task: 'write-Synthetic' }),
    ];
    for (const c of script) await delegation.dispatch(c);
    expect(delegation.sim.log.map((e) => e.outcome)).toEqual([...Array(10).fill('applied'), 'refused']);
    expect(delegation.sim.log.at(-1)!.refusal).toBe('DELEGATION_LIMIT');
    const expected = MultiAgentSimulation.replay(ROLES, delegation.sim.log, 0, OPTS);
    expect(snapshot(expected)).toBe(snapshot(delegation.sim));
    ok(expected.dispatch({ type: 'restart' }));
    const { delegation: reopened, report } = await open(st);
    expect(report.uncertain).toEqual([]);
    expect(snapshot(reopened.sim)).toBe(snapshot(expected));
    expect(reopened.sim.results.get('result-1')).toMatchObject({ promotedAt: 10, provenance: { verified: false } });
    expect(reopened.sim.uncertain.size).toBe(1);
    clean(reopened.sim);
    expect((await open(st)).report.changed).toBe(false);
  });

  it('an interrupted report, verification or promotion is abandoned, never applied', async () => {
    for (const [setup, crashing] of [
      [[], REPORT('reader-1')],
      [[REPORT('reader-1')], { type: 'verifyResult', agentId: 'root', resultId: 'result-1', evidence: EVIDENCE(0) }],
      [[REPORT('reader-1'), { type: 'verifyResult', agentId: 'root', resultId: 'result-1', evidence: EVIDENCE(0) }], { type: 'promote', agentId: 'root', resultId: 'result-1' }],
      [[], fail('reader-1', reported('uncertain_effect'))],
    ] as Array<[SimCommand[], SimCommand]>) {
      const st = await store();
      const { delegation } = await open(st);
      for (const c of [ROOT, delegate('reader-1', 'reader'), ...setup]) ok(await delegation.dispatch(c));
      const before = JSON.stringify([...delegation.sim.results]);
      st.crashOnSettleOf = crashing.type;
      await expect(delegation.dispatch(crashing)).rejects.toThrow(/synthetic crash/);
      st.crashOnSettleOf = undefined;
      const { delegation: reopened, report } = await open(st);
      expect(report.abandoned).toEqual([reopened.sim.log.length - 1]);
      expect(JSON.stringify([...reopened.sim.results])).toBe(before);
      expect(reopened.sim.agents.get('reader-1')!.status).toBe('awaiting_user');
      clean(reopened.sim);
    }
  });
});

describe('invariant oracle for gate 3', () => {
  it('detects forged provenance, unverified promotion, wrong dispositions and re-delegated denials', () => {
    const s = sim();
    ok(s.dispatch(delegate('reader-1', 'reader', { task: 'extract-Synthetic' })));
    ok(s.dispatch(REPORT('reader-1')));
    ok(s.dispatch(delegate('reader-2', 'reader', { task: 'denied-Synthetic' })));
    ok(s.dispatch(fail('reader-2', reported('policy', 'POLICY_BLOCKED'))));
    clean(s);
    const r = s.results.get('result-1')!;
    (r.provenance as { verified: boolean }).verified = true;
    r.promotedAt = 0;
    const kid = s.agents.get('reader-2')!;
    kid.failures![0]!.disposition = 'retry';
    // A re-delegated denied task (bypassing the simulation).
    const forged = structuredClone(s.agents.get('reader-1')!);
    forged.id = 'reader-3';
    forged.task = 'denied-Synthetic';
    s.agents.set('reader-3', forged);
    kid.failures![0]!.disposition = 'denied';
    s.agents.get('root')!.children.push('reader-3');
    const v = checkInvariants(s);
    expect(v).toEqual(
      expect.arrayContaining([
        expect.stringContaining('provenance claims verified'),
        expect.stringContaining('promoted without verification'),
        expect.stringContaining('delegated again'),
      ]),
    );
    kid.failures![0]!.disposition = 'retry';
    expect(checkInvariants(s)).toEqual(expect.arrayContaining([expect.stringContaining('has disposition retry')]));
  });
});

describe('seeded fault injection with classified failures and results', () => {
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const seen = new Set<string>();

  it.each([1, 2, 3, 4, 5])('seed %i: invariants hold after every step and the log replays', (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const s = sim();
    let n = 0;
    for (let step = 0; step < 300; step++) {
      const ids = [...s.agents.keys()];
      const id = pick(ids);
      const results = [...s.results.keys()];
      const roll = r();
      let cmd: SimCommand;
      if (roll < 0.15) cmd = delegate(`a${++n}`, pick(['reader', 'writer', 'researcher', 'coordinator']), { parentId: r() < 0.7 ? 'root' : pick(ids), task: `task-${Math.floor(r() * 4)}`, budget: B(1 + Math.floor(r() * 8)), required: r() < 0.15 });
      else if (roll < 0.35) cmd = fail(pick(ids.filter((x) => x !== 'root').concat(ids.length === 1 ? ['root'] : [])), reported(pick(['uncertain_effect', 'transient', 'navigation', 'policy', ...FAILURE_CLASSES])));
      else if (roll < 0.45) cmd = { type: 'act', agentId: id, tool: 'snapshot', effect: 'read', cost: B(1) };
      else if (roll < 0.5) cmd = { type: 'acquire', agentId: id, resource: pick([SHEET, 'tab:2', 'tab:3']), ttlMs: 1000 };
      else if (roll < 0.6) cmd = REPORT(id, `r${++n}`, pick(['fact', 'procedure']));
      else if (roll < 0.68 && results.length) {
        const res = s.results.get(pick(results))!;
        cmd = { type: 'verifyResult', agentId: r() < 0.8 ? res.provenance.recipient : id, resultId: res.record.id, evidence: EVIDENCE(s.now, pick(['source_citation', 'task_outcome'])) };
      } else if (roll < 0.74 && results.length) {
        const res = s.results.get(pick(results))!;
        cmd = { type: 'promote', agentId: r() < 0.8 ? res.provenance.recipient : id, resultId: res.record.id };
      }
      else if (roll < 0.78 && results.length) cmd = { type: 'rejectResult', agentId: s.results.get(pick(results))!.provenance.recipient, resultId: pick(results), reason: 'Synthetic rejection' };
      else if (roll < 0.86) {
        const waiting = ids.filter((x) => s.agents.get(x)!.status === 'awaiting_user' && !s.uncertainFor(x).length);
        cmd = { type: 'resume', agentId: waiting.length && r() < 0.8 ? pick(waiting) : id };
      }
      else if (roll < 0.9 && s.uncertain.size) cmd = { type: 'resolveUncertain', seq: pick([...s.uncertain.keys()]), decision: r() < 0.7 ? 'continue' : 'stop' };
      else if (roll < 0.95) cmd = { type: 'tick', to: s.now + Math.floor(r() * 1500) };
      else cmd = { type: 'complete', agentId: id === 'root' ? pick(ids) : id };

      const before = snapshot(s);
      const res = s.dispatch(cmd);
      if (!res.ok) {
        seen.add(`refused:${res.refusal.code}`);
        const after = JSON.parse(snapshot(s)) as { log: unknown[] };
        after.log.pop();
        expect(JSON.stringify(after)).toBe(before);
      } else if (cmd.type === 'fail' && cmd.failure) seen.add(`disposition:${String(res.value)}`);
      else if (cmd.type === 'promote') seen.add('promoted');
      expect(checkInvariants(s)).toEqual([]);
    }
    expect(snapshot(MultiAgentSimulation.replay(ROLES, s.log, 0, OPTS))).toBe(snapshot(s));
  });

  it('the seeds exercised every disposition, promotion and the gate 3 refusals', () => {
    for (const k of ['disposition:retry', 'disposition:uncertain', 'disposition:denied', 'disposition:role_policy', 'promoted', 'refused:UNVERIFIED', 'refused:NOT_GRANTED', 'refused:NOT_RETRYABLE']) expect(seen).toContain(k);
  });
});

import { describe, expect, it } from 'vitest';
import { deriveOps } from '../../src/research/loop/opsView';
import { deriveOverview, deriveResearchers, pendingApprovals, safeText } from '../../src/research/loop/overview';
import type { ChatTurn, LoopAssignment, LoopProjectDetail, LoopRound } from '../../src/research/loop/types';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import { emptySchedulerState } from '../../src/research/orchestration/scheduler';
import { FOLDER_ID, T0, fixtureProject } from '../orchestrationFixtures';

// Synthetic fixtures only: names, IDs and conversation addresses are made up.
const NOW = T0 + 60_000;
const pool = fixtureProject({ id: 'prj-ov', tag: 'ov', perplexity: 2, gemini: 2 });

function base(id: string, name: string, over: Partial<LoopProjectDetail['project']> = {}): LoopProjectDetail {
  return {
    project: {
      id,
      config: { projectName: name, coordinatorUrl: 'https://chatgpt.com/c/fixture-ov-coord', agents: { perplexity: { role: 'r', enabled: true, url: 'https://www.perplexity.ai/search/fixture-ov-a' }, gemini: { role: 'r', enabled: true } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 60_000 }, researchTimeoutMs: 60_000, coordinatorTimeoutMs: 60_000 },
      status: 'running',
      phase: 'researching',
      sessionChecks: {},
      tabs: {},
      corrections: 0,
      autoContinue: false,
      createdAt: T0,
      updatedAt: T0,
      ...over,
    },
    rounds: [],
    assignments: [],
    turns: [],
    events: [],
  };
}

const turn = (id: string, session: ChatTurn['session'], state: ChatTurn['state'], over: Partial<ChatTurn> = {}): ChatTurn => ({ id, projectId: 'x', session, kind: 'research', text: 'synthetic prompt text', url: 'https://www.perplexity.ai/search/fixture-secret', state, attempts: 1, createdAt: T0, updatedAt: T0 + 1, ...over });

function asg(id: string, roundId: string, status: LoopAssignment['status'], over: Partial<LoopAssignment> = {}): LoopAssignment {
  return { id, projectId: 'x', roundId, agent: 'perplexity', order: 0, researchId: 'R-1', round: 1, objective: '', prompt: 'synthetic prompt text', deliverables: [], driveFolderId: FOLDER_ID, expectedFile: `${id}.doc`, completionRequirements: [], idempotencyKey: id, status, turnIds: [], verification: { attempts: 0 }, createdAt: T0, updatedAt: T0, ...over };
}

function linked(): LoopProjectDetail {
  const d = base('loop-pool', 'Synthetic pool study', { orchestration: { registryProjectId: pool.id, linkedAt: T0 }, currentRoundId: 'w1' });
  const roster = snapshotRoster(pool, 'W-001', T0);
  const round: LoopRound = { id: 'w1', projectId: d.project.id, seq: 1, state: 'dispatching', turnIds: [], warnings: [], startedAt: T0, wave: { nonce: 'n', roster, waveId: 'W-001', wave: 1, gate: { open: false, at: T0 + 5, problems: ['row missing', 'row stale'] } } };
  d.rounds = [round];
  const [r0, r1, r2, r3] = roster.agents;
  const v2 = (agentId: string, key: string, extra: Partial<NonNullable<LoopAssignment['v2']>> = {}) => ({ assignmentId: `A-${agentId}`, agentId, waveId: 'W-001', required: true, evidenceIds: [], conversationKey: key, workItemId: `${pool.id}/W-001/A-${agentId}`, ...extra });
  d.assignments = [
    asg('a0', 'w1', 'research_in_progress', { v2: v2(r0!.agentId, r0!.conversationKey, { lease: { fencingToken: 3, expiresAt: NOW + 30_000 } }), turnIds: ['t0'] }),
    asg('a1', 'w1', 'completed', { v2: v2(r1!.agentId, r1!.conversationKey) }),
    asg('a2', 'w1', 'auth_required', { v2: v2(r2!.agentId, r2!.conversationKey), error: 'Sign in at https://gemini.google.com/app/fixture-secret' }),
  ];
  d.turns = [turn('t0', 'perplexity', 'submitted', { researcherId: r0!.agentId })];
  void r3;
  return d;
}

describe('deriveOverview', () => {
  it('gives every project a row, with the ones needing the owner first and cross-project lists', () => {
    const a = base('loop-a', 'Synthetic market scan', { status: 'paused', updatedAt: T0 + 10 });
    const b = base('loop-b', 'Synthetic policy review', { status: 'awaiting_user', blockedReason: 'Confirm the conversations and Drive folder the coordinator provided.', proposed: { warnings: [] } });
    b.turns = [turn('u1', 'gemini', 'uncertain')];
    const c = linked();
    const o = deriveOverview([{ detail: a }, { detail: b }, { detail: c, pool }], NOW);
    expect(o.projects.map((p) => p.id)).toEqual(['loop-b', 'loop-pool', 'loop-a']);
    expect(o.counts).toEqual({ running: 1, paused: 1, needsOwner: 1, total: 3 });
    expect(o.approvals.map((x) => [x.projectName, x.kind])).toEqual([
      ['Synthetic policy review', 'awaiting_user'],
      ['Synthetic policy review', 'uncertain_turn'],
      ['Synthetic policy review', 'proposed_config'],
    ]);
    expect(o.blocked.map((x) => [x.projectId, x.state])).toEqual([['loop-pool', 'auth_required']]);
    expect(o.projects[0]!.blockerReason).toMatch(/Confirm the conversations/);
  });

  it('shows pool researchers by name with status, lease, scheduler cooldown and gates', () => {
    const d = linked();
    const roster = d.rounds[0]!.wave!.roster.agents;
    const sched = { ...emptySchedulerState(), cooldowns: [{ scope: 'conversation' as const, key: roster[3]!.conversationKey, until: NOW + 120_000, reason: 'usage limit' }] };
    const leases = [{ conversationKey: roster[0]!.conversationKey, holder: 'h', projectId: pool.id, agentId: roster[0]!.agentId, fencingToken: 4, acquiredAt: T0, expiresAt: NOW + 90_000 }];
    const [row] = deriveOverview([{ detail: d, pool }], NOW, { scheduler: sched, leases }).projects;
    expect(row!.linked).toBe(true);
    expect(row!.wave).toEqual({ seq: 1, label: 'W-001', state: 'dispatching', total: 3, completed: 1 });
    expect(row!.coordinator).toEqual({ generation: 1, rollover: 'none' });
    expect(row!.researchers.map((r) => [r.label, r.status])).toEqual([
      [pool.researchers.find((x) => x.id === roster[0]!.agentId)!.label, 'writing'],
      [pool.researchers.find((x) => x.id === roster[1]!.agentId)!.label, 'verified'],
      [pool.researchers.find((x) => x.id === roster[2]!.agentId)!.label, 'blocked'],
      [pool.researchers.find((x) => x.id === roster[3]!.agentId)!.label, 'idle'],
    ]);
    expect(row!.researchers[0]!.leaseExpiresAt).toBe(NOW + 90_000);
    expect(row!.researchers[3]).toMatchObject({ cooldownUntil: NOW + 120_000, cooldownScope: 'conversation' });
    expect(row!.researchers[2]!.problem).toBe('Sign in at [link]');
    expect(row!.gates.register).toEqual({ state: 'closed', problems: 2, lastReadAt: T0 + 5 });
    expect(row!.gates.delivery.state).toBe('closed');
    expect(row!.gates.delivery.problems).toBe(1);
  });

  it('does not show a detached, proven-unsent legacy setup as a current Exact-mode blocker', () => {
    const d = base('loop-draft', 'Synthetic draft', { status: 'draft', phase: 'configured' });
    d.project.config.protocol = 'exact';
    const legacy = turn('old', 'coordinator', 'failed', {
      kind: 'init', error: 'The message box does not hold the exact prompt.',
      attemptLog: [{ at: T0, outcome: 'not_sent' }],
    });
    d.turns = [legacy];
    expect(deriveOverview([{ detail: d }], NOW).blocked).toEqual([]);
    expect(d.turns).toEqual([legacy]); // historical evidence is untouched
    // A still-referenced or potentially submitted turn must remain visible.
    d.project.pendingTurnId = legacy.id;
    expect(deriveOverview([{ detail: d }], NOW).blocked).toHaveLength(1);
    delete d.project.pendingTurnId;
    legacy.attemptLog = [{ at: T0, outcome: 'unclear' }];
    expect(deriveOverview([{ detail: d }], NOW).blocked).toHaveLength(1);
    legacy.state = 'uncertain';
    expect(deriveOverview([{ detail: d }], NOW).approvals.map((a) => a.kind)).toContain('uncertain_turn');
  });

  it('falls back to the lease recorded on the assignment without live state', () => {
    const r = deriveResearchers(linked(), NOW, pool);
    expect(r[0]!.leaseExpiresAt).toBe(NOW + 30_000);
    expect(r[0]!.label).toBe(pool.researchers.find((x) => x.id === r[0]!.id)!.label);
    // Without the pool, the researcher ID stands in for the name.
    expect(deriveResearchers(linked(), NOW)[0]!.label).toBe(r[0]!.id);
  });

  it('never carries conversation links, conversation keys, Drive IDs or prompt text', () => {
    const d = linked();
    d.project.attentionHold = { at: T0, reason: 'signed out', sessions: [] };
    d.project.orchestration!.rolloverProposal = { at: T0, evidence: 'full at https://chatgpt.com/c/fixture-ov-coord' };
    const json = JSON.stringify(deriveOverview([{ detail: d, pool }], NOW, { scheduler: emptySchedulerState(), leases: [] }));
    expect(json).not.toMatch(/https?:\/\//);
    expect(json).not.toContain('fixture-');
    expect(json).not.toContain(FOLDER_ID);
    expect(json).not.toContain('synthetic prompt text');
    for (const a of d.rounds[0]!.wave!.roster.agents) expect(json).not.toContain(a.conversationKey);
  });

  it('lists every kind of pending approval generically', () => {
    const d = base('loop-x', 'Synthetic', { status: 'awaiting_user', coordinatorProposal: { at: T0, evidence: 'x' }, proposed: { warnings: [] }, attentionHold: { at: T0, reason: 'r', sessions: [] } });
    d.turns = [
      turn('t1', 'coordinator', 'uncertain'),
      turn('t2', 'gemini', 'replied', { replyPage: { url: 'u', lastUserText: '', state: 'plan_awaiting_approval', evidence: '' } }),
      turn('t3', 'perplexity', 'replied', { replyPage: { url: 'u', lastUserText: '', state: 'confirmation_requested' as never, evidence: '' } }),
    ];
    expect(pendingApprovals(d).map((a) => a.kind)).toEqual(['awaiting_user', 'session_attention', 'uncertain_turn', 'proposed_config', 'rollover_approval', 'plan_approval', 'provider_confirmation']);
    expect(deriveOverview([{ detail: d }], NOW).projects[0]!.coordinator.rollover).toBe('proposed');
  });

  it('keeps two-agent loops: enabled agents, capability cooldown, register not configured', () => {
    const d = base('loop-two', 'Two', { config: { ...base('x', 'x').project.config, agents: { perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: false } } }, capabilities: { perplexity: { quota: { state: 'blocked', evidence: 'limit', at: T0, until: NOW + 1_000 } } }, currentRoundId: 'r1' });
    d.rounds = [{ id: 'r1', projectId: 'loop-two', seq: 1, researchId: 'R-1', state: 'dispatching', turnIds: [], warnings: [], startedAt: T0 }];
    d.assignments = [asg('p', 'r1', 'publication_reported')];
    const row = deriveOverview([{ detail: d }], NOW).projects[0]!;
    expect(row.researchers).toEqual([{ id: 'perplexity', label: 'Perplexity', provider: 'perplexity', required: true, status: 'replied', assignmentStatus: 'publication_reported', cooldownUntil: NOW + 1_000, cooldownScope: 'capability' }]);
    expect(row.gates.register.state).toBe('not_configured');
    expect(row.wave).toMatchObject({ label: 'R-1', total: 1, completed: 0 });
    expect(deriveOps(d, NOW).researchers.map((r) => r.id)).toEqual(['perplexity']);
  });

  it('safeText removes links and bounds length', () => {
    expect(safeText('see https://x.test/a?b and gemini.google.com/app/abc')).toBe('see [link] and [link]');
    expect(safeText('x'.repeat(500))!.length).toBe(200);
  });
});

import { describe, expect, it } from 'vitest';
import { fixtureProject } from '../orchestrationFixtures';
import { deriveOps } from '../../src/research/loop/opsView';
import type { ChatTurn, LoopAssignment, LoopProjectDetail } from '../../src/research/loop/types';

const NOW = 1_000_000;
function detail(over: Partial<LoopProjectDetail['project']> = {}): LoopProjectDetail {
  return {
    project: {
      id: 'p1',
      config: { projectName: 'X', coordinatorUrl: 'https://chatgpt.com/c/x', agents: { perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: false } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 60_000 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
      status: 'running',
      phase: 'researching',
      sessionChecks: {},
      tabs: {},
      currentRoundId: 'r2',
      corrections: 0,
      autoContinue: true,
      autoContinueLimit: 3,
      autoRoundsStarted: 1,
      createdAt: 0,
      updatedAt: NOW - 1_000,
      ...over,
    },
    rounds: [
      { id: 'r1', projectId: 'p1', seq: 1, state: 'completed', turnIds: [], warnings: [], startedAt: 100 },
      { id: 'r2', projectId: 'p1', seq: 2, researchId: 'R-2', round: 2, state: 'dispatching', turnIds: [], warnings: [], startedAt: 5_000 },
    ],
    assignments: [],
    turns: [],
    events: [],
  };
}
const turn = (session: ChatTurn['session'], state: ChatTurn['state'], at: number, error?: string): ChatTurn => ({ id: `${session}-${at}`, projectId: 'p1', session, kind: 'research', text: 't', url: 'u', state, attempts: 1, createdAt: at, updatedAt: at, ...(error && { error }) });
const asg = (id: string, status: LoopAssignment['status'], artifact?: LoopAssignment['artifact']): LoopAssignment => ({
  id, projectId: 'p1', roundId: 'r2', agent: 'perplexity', order: 0, researchId: 'R-2', round: 2, objective: '', prompt: '', deliverables: [], driveFolderId: 'f', expectedFile: `${id}.doc`, completionRequirements: [], idempotencyKey: id, status, turnIds: [], verification: { attempts: 0 }, createdAt: 0, updatedAt: 0, ...(artifact && { artifact }),
});
const art = (method: 'drive_api' | 'user_attested', content: 'checked' | 'metadata_only'): LoopAssignment['artifact'] => ({ fileId: 'f', name: 'n', mimeType: '', webViewLink: '', modifiedTime: '', method, content, verifiedAt: 0 });

describe('deriveOps', () => {
  it('summarises sessions, wave, verification and mode from stored records', () => {
    const d = detail({ capabilities: { coordinator: { quota: { state: 'blocked', evidence: 'limit', at: 1, until: NOW + 60_000 } } } });
    d.turns = [turn('coordinator', 'replied', 10), turn('perplexity', 'uncertain', 20, 'May have been sent')];
    d.assignments = [asg('a', 'completed', art('drive_api', 'checked')), asg('b', 'completed', art('user_attested', 'metadata_only')), asg('c', 'research_in_progress')];
    const o = deriveOps(d, NOW);
    expect(o.coordinatorGeneration).toBe(1);
    expect(o.mode).toEqual({ kind: 'continuous', limit: 3, started: 1 });
    expect(o.sessions.map((s) => [s.session, s.state])).toEqual([['coordinator', 'cooldown'], ['perplexity', 'needs_user'], ['gemini', 'disabled']]);
    expect(o.sessions[0]!.cooldownUntil).toBe(NOW + 60_000);
    expect(o.sessions[0]!.capabilities).toEqual({ quota: 'blocked' });
    expect(o.sessions[1]!.problem).toBe('May have been sent');
    expect(o.wave).toMatchObject({ seq: 2, researchId: 'R-2', round: 2, total: 3, completed: 2, byStatus: { completed: 2, research_in_progress: 1 } });
    expect(o.verification).toEqual({ expected: 3, apiVerified: 1, contentChecked: 1, userAttested: 1, missing: ['c.doc'] });
  });

  it('lists only problems from the current wave, newest first, at most five', () => {
    const d = detail();
    d.events = [
      { id: 'old', projectId: 'p1', at: 200, level: 'error', message: 'old wave problem' },
      ...Array.from({ length: 7 }, (_, i) => ({ id: `e${i}`, projectId: 'p1', at: 6_000 + i, level: (i % 2 ? 'warning' : 'error') as 'warning' | 'error', message: `p${i}` })),
      { id: 'info', projectId: 'p1', at: 9_000, level: 'info', message: 'fine' },
    ];
    const o = deriveOps(d, NOW);
    expect(o.recentProblems.map((e) => e.message)).toEqual(['p6', 'p5', 'p4', 'p3', 'p2']);
  });

  it('flags a running loop with no recorded activity as stale, but not a paused one', () => {
    expect(deriveOps(detail({ updatedAt: NOW - 11 * 60_000 }), NOW).stale).toBe(true);
    expect(deriveOps(detail({ updatedAt: NOW - 11 * 60_000, status: 'paused' }), NOW).stale).toBe(false);
    expect(deriveOps(detail({ updatedAt: NOW - 60_000 }), NOW).stale).toBe(false);
    expect(deriveOps(detail({ autoContinue: false }), NOW).mode.kind).toBe('one_wave');
  });
});

it('identifies different missing Exact deliveries without inventing filenames or mutating assignments', () => {
  const d = detail();
  d.assignments = [
    { ...asg('first', 'manual_intervention'), expectedFile: '', exact: { index: 0, source: 'code_block', researcherLabel: 'Researcher A' } },
    { ...asg('second', 'timed_out'), expectedFile: '  ', order: 1, exact: { index: 1, source: 'code_block', researcherLabel: 'Researcher A' } },
    asg('third', 'waiting_for_publication'),
  ];
  expect(deriveOps(d, NOW).verification.missing).toEqual(['Prompt #1 · Researcher A', 'Prompt #2 · Researcher A', 'third.doc']);
  expect(d.assignments.map(a => a.expectedFile)).toEqual(['', '  ', 'third.doc']);
});

it('shows linked Exact researchers by saved ID with their own progress and cooldown', () => {
  const pool = fixtureProject({ perplexity: 0, gemini: 2 });
  const [delivered, queued] = pool.researchers;
  const d = detail({ orchestration: { registryProjectId: pool.id, linkedAt: 0 } });
  d.assignments = [
    { ...asg('verified', 'completed', art('drive_api', 'checked')), agent: 'gemini', exact: { index: 0, source: 'code_block', researcherId: delivered!.id } },
    { ...asg('pending', 'prompt_prepared'), agent: 'gemini', exact: { index: 1, source: 'code_block', researcherId: queued!.id } },
  ];
  const result = deriveOps(d, NOW, undefined, pool, { scheduler: {
    blockedAgents: [], cooldowns: [{ scope: 'provider', key: 'gemini', until: NOW + 1000, reason: 'fixture' }],
  } });
  expect(result.sessions.map((session) => session.session)).toEqual(['coordinator']);
  expect(result.researchers).toMatchObject([
    { id: delivered!.id, label: delivered!.label, status: 'verified' },
    { id: queued!.id, label: queued!.label, status: 'assigned', cooldownUntil: NOW + 1000 },
  ]);
});

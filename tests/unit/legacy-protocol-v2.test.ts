/**
 * Protocol v2 for unlinked (pool-of-two) loops (#35): the envelope context
 * derived from a legacy loop, and the mapping of a v2 envelope onto legacy
 * assignments. Pure functions, synthetic values only.
 */
import { describe, expect, it } from 'vitest';
import { fromEnvelope, legacyEnvelopeContext, legacyRoster } from '../../src/research/loop/legacyPool';
import type { LoopConfig, LoopProject } from '../../src/research/loop/types';
import { parseWaveEnvelope } from '../../src/research/orchestration/assignmentProtocol';
import { chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const FOLDER = '1SyntheticFolderAbCdEf';
const OTHER_FOLDER = '1OtherFolderAbCdEfGh';
const T0 = Date.parse('2026-01-01T00:00:00Z');
const NONCE = 'n-abcdefgh01234567';

function project(over: Partial<LoopConfig> = {}, gemini = true): Pick<LoopProject, 'id' | 'config' | 'status' | 'createdAt' | 'updatedAt'> {
  const config: LoopConfig = {
    projectName: 'Synthetic',
    coordinatorUrl: chatgptUrl('v2-coord'),
    agents: { perplexity: { role: 'r', enabled: true, url: perplexityUrl('v2-px') }, gemini: { role: 'r', enabled: gemini, url: geminiUrl('v2-gm') } },
    driveFolderId: FOLDER,
    verification: { mode: 'metadata', minChars: 200, publicationTimeoutMs: 60_000 },
    researchTimeoutMs: 60_000,
    coordinatorTimeoutMs: 60_000,
    ...over,
  };
  return { id: 'proj-1', config, status: 'running', createdAt: T0, updatedAt: T0 };
}

const envelope = (assignments: Record<string, unknown>[], over: Record<string, unknown> = {}) =>
  '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: 'bia.assignments/v2', project_id: 'proj-1', wave_id: 'W-002', wave: 2, nonce: NONCE, assignments, completion: false, ...over }) + '\n```';
const a = (id: string, agent: string, over: Record<string, unknown> = {}) => ({ assignment_id: id, agent_id: agent, prompt: `Prompt **${id}**`, expected_file: `${id}-Report`, evidence_ids: [`EV-${id}`], ...over });

const empty = { rounds: [], assignments: [] };

describe('legacy loops on protocol v2 (#35)', () => {
  it('roster: the enabled agents by legacy ID; required only when the owner made them required', () => {
    expect(legacyRoster(project(), 'W', T0).agents.map((x) => [x.agentId, x.required])).toEqual([
      ['perplexity', false],
      ['gemini', false],
    ]);
    expect(legacyRoster(project({ deliveryGate: { requiredAgents: ['gemini'] } }), 'W', T0).agents.map((x) => [x.agentId, x.required])).toEqual([
      ['perplexity', false],
      ['gemini', true],
    ]);
    expect(legacyRoster(project({}, false), 'W', T0).agents.map((x) => x.agentId)).toEqual(['perplexity']);
  });

  it('maps a valid envelope onto legacy assignments, keeping the prompt verbatim, and drops the optional-skip warning', () => {
    const ctx = legacyEnvelopeContext(project(), empty, 'r2', NONCE, T0);
    const r = fromEnvelope(parseWaveEnvelope(envelope([a('W-002-A1', 'perplexity'), a('W-002-A2', 'perplexity')]), ctx));
    expect(r.kind).toBe('delegation');
    if (r.kind !== 'delegation') return;
    expect(r).toMatchObject({ researchId: 'W-002', round: 2, warnings: [] });
    expect(r.assignments.map((x) => [x.agent, x.researchId, x.expectedFile, x.driveFolderId, x.envelope])).toEqual([
      ['perplexity', 'W-002', 'W-002-A1-Report', FOLDER, { assignmentId: 'W-002-A1', waveId: 'W-002', evidenceIds: ['EV-W-002-A1'] }],
      ['perplexity', 'W-002', 'W-002-A2-Report', FOLDER, { assignmentId: 'W-002-A2', waveId: 'W-002', evidenceIds: ['EV-W-002-A2'] }],
    ]);
    expect(r.assignments[0]!.prompt).toBe('Prompt **W-002-A1**');
  });

  it('rejects a reused v1 research ID, a reused assignment ID, an older wave, a required agent without work, a disabled agent and a stale nonce', () => {
    const earlier = {
      rounds: [{ id: 'r1', researchId: 'DFS-001', round: 1 }],
      assignments: [
        { roundId: 'r1', researchId: 'DFS-001', round: 1 },
        { roundId: 'r1', researchId: 'DFS-001', round: 1, envelope: { assignmentId: 'X-1', waveId: 'DFS-001', evidenceIds: [] } },
      ],
    };
    const ctx = legacyEnvelopeContext(project(), earlier, 'r2', NONCE, T0);
    const err = (reply: string, c = ctx) => {
      const r = fromEnvelope(parseWaveEnvelope(reply, c));
      return r.kind === 'invalid' ? r.error : r.kind;
    };
    expect(err(envelope([a('A1', 'perplexity')], { wave_id: 'dfs-001' }))).toMatch(/already used/);
    expect(err(envelope([a('X-1', 'perplexity')]))).toMatch(/used in an earlier wave/);
    expect(err(envelope([a('A1', 'perplexity')], { wave: 1 }))).toMatch(/not after the last wave/);
    expect(err(envelope([a('A1', 'perplexity')], { nonce: 'n-stale0000000000' }))).toMatch(/nonce mismatch/);
    const required = legacyEnvelopeContext(project({ deliveryGate: { requiredAgents: ['gemini'] } }), empty, 'r2', NONCE, T0);
    expect(err(envelope([a('A1', 'perplexity')]), required)).toMatch(/Required researcher\(s\) without an assignment: gemini/);
    const noGemini = legacyEnvelopeContext(project({}, false), empty, 'r2', NONCE, T0);
    expect(err(envelope([a('A1', 'gemini')]), noGemini)).toMatch(/not in this wave's roster/);
    expect(err(envelope([a('A1', 'perplexity', { drive_folder: `https://drive.google.com/drive/folders/${OTHER_FOLDER}` })]))).toMatch(/not an authorized destination/);
  });

  it('a v2 completion envelope completes; anything else is invalid', () => {
    const ctx = legacyEnvelopeContext(project(), empty, 'r2', NONCE, T0);
    const done = fromEnvelope(parseWaveEnvelope('```json\n' + JSON.stringify({ type: 'research_complete', protocol: 'bia.assignments/v2', project_id: 'proj-1', nonce: NONCE, final_summary: 'Done', final_deliverables: [] }) + '\n```', ctx));
    expect(done).toMatchObject({ kind: 'complete', summary: 'Done' });
    expect(fromEnvelope(parseWaveEnvelope('```json\n{"type":"research_delegation","research_id":"R","round":2,"assignments":[]}\n```', ctx)).kind).toBe('invalid');
  });
});

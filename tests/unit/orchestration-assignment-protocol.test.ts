import { describe, expect, it } from 'vitest';
import {
  ASSIGNMENT_PROTOCOL,
  newWaveNonce,
  nextMessage,
  parseDeliveryReport,
  parseWaveEnvelope,
  rosterForPrompt,
  type EnvelopeContext,
} from '../../src/research/orchestration/assignmentProtocol';
import { snapshotRoster, updateResearcher } from '../../src/research/orchestration/registry';
import { FOLDER_ID, T0, fixtureProject } from '../orchestrationFixtures';

const NONCE = 'n-fixture0000001';

function ctx(px = 4, gm = 4, over: Partial<EnvelopeContext> = {}): EnvelopeContext {
  const p = fixtureProject({ perplexity: px, gemini: gm });
  return { roster: snapshotRoster(p, 'W-001', T0), expectedNonce: NONCE, authorizedFolderIds: [FOLDER_ID], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0, ...over };
}

function envelope(c: EnvelopeContext, over: Record<string, unknown> = {}, assignments?: Record<string, unknown>[]) {
  const as =
    assignments ??
    c.roster.agents.map((a, i) => ({ assignment_id: `W-001-A${i + 1}`, agent_id: a.agentId, provider: a.provider, prompt: `## Task ${i + 1}\n\n- **bullet** with \`code\``, evidence_ids: [`EV-${i + 1}`] }));
  return '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: ASSIGNMENT_PROTOCOL, project_id: c.roster.projectId, wave_id: 'W-001', wave: 1, nonce: NONCE, assignments: as, completion: false, ...over }) + '\n```';
}

describe('assignment protocol v2 (#35)', () => {
  it.each([
    [1, 1],
    [4, 4],
    [10, 10],
  ])('accepts one assignment per researcher for a %i+%i roster, keeping Markdown verbatim', (px, gm) => {
    const c = ctx(px, gm);
    const r = parseWaveEnvelope(envelope(c), c);
    expect(r.kind).toBe('wave');
    if (r.kind !== 'wave') return;
    expect(r.envelope.assignments).toHaveLength(px + gm);
    expect(r.envelope.assignments[0]!.prompt).toBe('## Task 1\n\n- **bullet** with `code`');
    expect(r.envelope.assignments.every((a) => a.driveFolderId === FOLDER_ID && a.required)).toBe(true);
    expect(new Set(r.envelope.assignments.map((a) => a.expectedFile)).size).toBe(px + gm);
  });

  it('allows several assignments for one researcher and per provider, up to the bound', () => {
    const c = ctx(1, 1);
    const [px, gm] = c.roster.agents;
    const as = [
      { assignment_id: 'A1', agent_id: px!.agentId, prompt: 'p1' },
      { assignment_id: 'A2', agent_id: px!.agentId, prompt: 'p2' },
      { assignment_id: 'A3', agent_id: gm!.agentId, prompt: 'g1' },
    ];
    expect(parseWaveEnvelope(envelope(c, {}, as), c).kind).toBe('wave');
    const tooMany = [...as, { assignment_id: 'A4', agent_id: px!.agentId, prompt: 'p3' }, { assignment_id: 'A5', agent_id: px!.agentId, prompt: 'p4' }];
    expect(parseWaveEnvelope(envelope(c, {}, tooMany), c)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/More than 3 assignments/) });
  });

  it('rejects unknown researchers, provider mismatches and duplicate assignment IDs', () => {
    const c = ctx(1, 1);
    const [px, gm] = c.roster.agents;
    const base = [{ assignment_id: 'A1', agent_id: px!.agentId, prompt: 'p' }, { assignment_id: 'A2', agent_id: gm!.agentId, prompt: 'g' }];
    expect(parseWaveEnvelope(envelope(c, {}, [...base, { assignment_id: 'A3', agent_id: 'perplexity-unknown', prompt: 'x' }]), c)).toMatchObject({ error: expect.stringMatching(/not in this wave's roster/) });
    expect(parseWaveEnvelope(envelope(c, {}, [{ ...base[0]!, provider: 'gemini' }, base[1]!]), c)).toMatchObject({ error: expect.stringMatching(/is a perplexity researcher/) });
    expect(parseWaveEnvelope(envelope(c, {}, [base[0]!, { ...base[1]!, assignment_id: 'a1' }]), c)).toMatchObject({ error: expect.stringMatching(/Duplicate assignment ID/) });
    // Provider keys from the legacy protocol are not researcher IDs.
    expect(parseWaveEnvelope(envelope(c, {}, [{ ...base[0]!, agent_id: 'perplexity' }, base[1]!]), c).kind).toBe('invalid');
  });

  it('requires every required researcher, and lets optional ones be skipped', () => {
    const p = fixtureProject({ perplexity: 2, gemini: 1 });
    const optional = updateResearcher(p, p.researchers[1]!.id, { required: false }, T0);
    const c: EnvelopeContext = { ...ctx(), roster: snapshotRoster(optional, 'W-001', T0) };
    const [a, b, g] = c.roster.agents;
    const withoutOptional = [{ assignment_id: 'A1', agent_id: a!.agentId, prompt: 'p' }, { assignment_id: 'A2', agent_id: g!.agentId, prompt: 'g' }];
    const ok = parseWaveEnvelope(envelope(c, {}, withoutOptional), c);
    expect(ok).toMatchObject({ kind: 'wave', warnings: [expect.stringMatching(/1 optional researcher/)] });
    const missingRequired = [{ assignment_id: 'A1', agent_id: b!.agentId, prompt: 'p' }, { assignment_id: 'A2', agent_id: g!.agentId, prompt: 'g' }];
    expect(parseWaveEnvelope(envelope(c, {}, missingRequired), c)).toMatchObject({ error: expect.stringMatching(new RegExp(`Required researcher.*${a!.agentId}`)) });
    // The model cannot downgrade a required researcher.
    const lying = [{ ...withoutOptional[0]!, required: false }, withoutOptional[1]!];
    const r = parseWaveEnvelope(envelope(c, {}, lying), c);
    expect(r.kind === 'wave' && r.envelope.assignments[0]!.required).toBe(true);
  });

  it('rejects stale, foreign and replayed envelopes', () => {
    const c = ctx(1, 1);
    expect(parseWaveEnvelope(envelope(c, { nonce: 'n-stalestale0001' }), c)).toMatchObject({ error: expect.stringMatching(/nonce mismatch/) });
    expect(parseWaveEnvelope(envelope(c, { project_id: 'prj-other' }), c)).toMatchObject({ error: expect.stringMatching(/different project/) });
    expect(parseWaveEnvelope(envelope(c, { protocol: 'bia.assignments/v1' }), c)).toMatchObject({ error: expect.stringMatching(/Unsupported protocol/) });
    expect(parseWaveEnvelope(envelope(c), { ...c, usedWaveIds: ['w-001'] })).toMatchObject({ error: expect.stringMatching(/already used/) });
    expect(parseWaveEnvelope(envelope(c), { ...c, lastWave: 1 })).toMatchObject({ error: expect.stringMatching(/not after the last wave/) });
    expect(parseWaveEnvelope(envelope(c), { ...c, usedAssignmentIds: ['W-001-A1'] })).toMatchObject({ error: expect.stringMatching(/earlier wave/) });
    expect(parseWaveEnvelope(envelope(c) + '\n' + envelope(c), c)).toMatchObject({ error: expect.stringMatching(/2 envelopes/) });
  });

  it('rejects unauthorized destinations and document targets', () => {
    const c = ctx(1, 1);
    const as = c.roster.agents.map((a, i) => ({ assignment_id: `A${i}`, agent_id: a.agentId, prompt: 'p', drive_folder: 'https://drive.google.com/drive/folders/otherFolder000001' }));
    expect(parseWaveEnvelope(envelope(c, {}, as), c)).toMatchObject({ error: expect.stringMatching(/not an authorized destination/) });
    const doc = c.roster.agents.map((a, i) => ({ assignment_id: `A${i}`, agent_id: a.agentId, prompt: 'p', drive_url: 'https://docs.google.com/document/d/fixtureDoc000001/edit' }));
    expect(parseWaveEnvelope(envelope(c, {}, doc), c)).toMatchObject({ error: expect.stringMatching(/not an existing document/) });
    expect(parseWaveEnvelope(envelope(c), { ...c, authorizedFolderIds: [] })).toMatchObject({ error: expect.stringMatching(/No Google Drive folder/) });
  });

  it('bounds sizes and evidence IDs', () => {
    const c = ctx(1, 1);
    const long = c.roster.agents.map((a, i) => ({ assignment_id: `A${i}`, agent_id: a.agentId, prompt: 'x'.repeat(20_001) }));
    expect(parseWaveEnvelope(envelope(c, {}, long), c)).toMatchObject({ error: expect.stringMatching(/longer than/) });
    const badEv = c.roster.agents.map((a, i) => ({ assignment_id: `A${i}`, agent_id: a.agentId, prompt: 'p', evidence_ids: ['ok', 'not valid id'] }));
    expect(parseWaveEnvelope(envelope(c, {}, badEv), c)).toMatchObject({ error: expect.stringMatching(/evidence_ids/) });
    expect(parseWaveEnvelope('x'.repeat(1_000_001), c).kind).toBe('invalid');
  });

  it('parses completion envelopes but never with assignments', () => {
    const c = ctx(1, 1);
    const done = JSON.stringify({ type: 'research_complete', protocol: ASSIGNMENT_PROTOCOL, project_id: c.roster.projectId, nonce: NONCE, final_summary: 'Done', final_deliverables: ['D1'] });
    expect(parseWaveEnvelope(done, c)).toMatchObject({ kind: 'complete', summary: 'Done', deliverables: ['D1'] });
    expect(parseWaveEnvelope(done.replace('"final_summary"', '"assignments":[{"x":1}],"final_summary"'), c).kind).toBe('invalid');
  });

  it('next message carries the nonce; the roster block has IDs but no URLs', () => {
    const nonce = newWaveNonce(() => 0.5);
    expect(nonce).toMatch(/^n-[a-z0-9]{16}$/);
    expect(nextMessage(nonce)).toContain(nonce);
    const block = rosterForPrompt(ctx(2, 2).roster);
    expect(block.split('\n')).toHaveLength(4);
    expect(block).not.toMatch(/https?:/);
  });
});

describe('delivery report v2 (#35)', () => {
  it('takes the last report for the assignment and ignores others', () => {
    const t = (id: string, file: string, status = 'published') => '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: id, agent_id: 'perplexity-a', wave_id: 'W-001', document_title: 'T', drive_url: `https://docs.google.com/document/d/${file}/edit`, status, evidence_ids: ['EV-1'] }) + '\n```';
    const reply = `Template:\n${t('A1', 'templateFile0001')}\nDone:\n${t('A1', 'realFileId000001')}\n${t('A2', 'otherFile0000001')}`;
    expect(parseDeliveryReport(reply, 'A1')).toMatchObject({ assignmentId: 'A1', fileId: 'realFileId000001', status: 'published', evidenceIds: ['EV-1'], waveId: 'W-001' });
    expect(parseDeliveryReport(reply, 'A3')).toBeUndefined();
    expect(parseDeliveryReport(t('A1', 'f00000000001', 'failed'), 'A1')!.status).toBe('failed');
    expect(parseDeliveryReport(t('A1', 'f00000000001', 'done!'), 'A1')!.status).toBe('other');
  });
});

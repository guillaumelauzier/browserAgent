/**
 * The unified delivery and register gate (#8): the test oracles of the
 * retired legacy-loop gate (#100: src/research/loop/deliveryGate.ts and
 * registerReconciliation.ts) ported onto the researcher-pool model of
 * src/research/orchestration/{deliveryReceipt,registerGate}.ts, with a legacy
 * two-agent loop mapped as an implicit pool of two (src/research/loop/legacyPool.ts).
 * Each `it` names the #100 oracle it ports. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { adaptLegacyRegister, deliveryGateProblem, freezeLegacyWave, fromStoredReceipt, lastFrozenWave, legacyAgentId, legacyReceipt, legacyWaveInput, receiptOf, waveBinding } from '../../src/research/loop/legacyPool';
import { evaluateWaveDeliveries, fingerprint, normalizedTextFingerprint, recheckReceipt, waveGateMessage, type DeliveryReceipt as PoolReceipt, type WaveGapReason } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate, parseRegister, receiptsMessage, runRegisterGate, REGISTER_MAX_ROWS, type GateProblemKind } from '../../src/research/orchestration/registerGate';
import { migrateLegacyLoopProject } from '../../src/research/orchestration/registry';
import { chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';
import type { DeliveryReceipt as StoredReceipt, LoopAgentConfig, LoopAssignment, LoopConfig, LoopProject, LoopRound, VerifiedArtifact } from '../../src/research/loop/types';

const FOLDER = '1SyntheticFolderAbCdEf';
const T0 = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const PPLX = perplexityUrl('ugate-px');
const GEM = geminiUrl('ugate-gm');
const COORD = chatgptUrl('ugate-coord');
const agents = (gemini = true): Record<'perplexity' | 'gemini', LoopAgentConfig> => ({ perplexity: { role: 'r', enabled: true, url: PPLX }, gemini: { role: 'r', enabled: gemini, url: GEM } });

function project(over: Partial<LoopConfig> = {}, gemini = true): Pick<LoopProject, 'id' | 'config' | 'status' | 'createdAt' | 'updatedAt'> {
  const config: LoopConfig = { projectName: 'Synthetic', coordinatorUrl: COORD, agents: agents(gemini), driveFolderId: FOLDER, verification: { mode: 'metadata', minChars: 200, publicationTimeoutMs: 60_000 }, researchTimeoutMs: 60_000, coordinatorTimeoutMs: 60_000, ...over };
  return { id: 'proj-1', config, status: 'running', createdAt: T0, updatedAt: T0 };
}

function assignment(id: string, agent: 'perplexity' | 'gemini', over: Partial<LoopAssignment> = {}): LoopAssignment {
  return {
    id,
    projectId: 'proj-1',
    roundId: 'round-1',
    agent,
    order: 0,
    researchId: `RS-${id}`,
    round: 1,
    objective: 'o',
    prompt: 'p',
    deliverables: [],
    driveFolderId: FOLDER,
    expectedFile: `RS-${id}-${agent}`,
    completionRequirements: [],
    idempotencyKey: `k-${id}`,
    status: 'completed',
    turnIds: [],
    verification: { attempts: 1 },
    createdAt: T0,
    submittedAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function artifact(fileId: string, over: Partial<VerifiedArtifact> = {}): VerifiedArtifact {
  return { fileId, name: fileId, mimeType: 'application/vnd.google-apps.document', webViewLink: `https://docs.google.com/document/d/${fileId}/edit`, modifiedTime: iso(T0 + 60_000), method: 'drive_api', content: 'metadata_only', verifiedAt: T0 + 120_000, parents: [FOLDER], ...over };
}

type Round = Pick<LoopRound, 'id' | 'projectId' | 'researchId' | 'seq' | 'roster' | 'poolWave'>;

/** A wave frozen at dispatch in the pool model. */
const wave = (assignments: LoopAssignment[], requiredAgents?: ('perplexity' | 'gemini')[], id = 'round-1'): Round => {
  const r: Round = { id, projectId: 'proj-1', researchId: 'RS-W1', seq: 1 };
  return { ...r, poolWave: freezeLegacyWave(project(requiredAgents ? { deliveryGate: { requiredAgents } } : {}), r, assignments, T0) };
};

/** A delivered assignment: artifact plus the unified receipt the engine issues. */
function delivered(id: string, agent: 'perplexity' | 'gemini', art = artifact(`1File${id}AbCdEfGh`), over: Partial<LoopAssignment> = {}, round: Round = wave([])): LoopAssignment {
  const a = assignment(id, agent, over);
  a.artifact = art;
  a.poolReceipt = legacyReceipt(a, art, waveBinding({ ...round, id: a.roundId }), a.submittedAt!, T0 + 120_000);
  return a;
}

const check = (round: Round, all: LoopAssignment[], policy?: LoopConfig['deliveryGate'], others: string[] = []) => evaluateWaveDeliveries(legacyWaveInput(round, all, policy, others)!);
const reasons = (r: { gaps: { reason: WaveGapReason }[] }) => r.gaps.map((g) => g.reason);

describe('frozen wave roster (#8, ported from #100 freezeRoster)', () => {
  it('freezes the dispatched assignments and their agents, plus required enabled agents; IDs come from the legacy keys', () => {
    const a = [assignment('a1', 'perplexity'), assignment('a2', 'perplexity')];
    const r = { id: 'round-1', researchId: 'RS-W1' };
    const w = freezeLegacyWave(project(), r, a, T0);
    expect(w.assignmentIds).toEqual(['a1', 'a2']);
    expect(w.roster).toMatchObject({ projectId: 'proj-1', waveId: 'RS-W1', takenAt: T0 });
    expect(w.roster.agents.map((x) => [x.agentId, x.required])).toEqual([
      ['perplexity', true],
      ['gemini', false],
    ]);
    // The same stable researcher IDs the lossless legacy migration gives (#97), never array positions.
    expect(migrateLegacyLoopProject(project(), T0).legacy!.agentIds).toEqual({ perplexity: legacyAgentId('perplexity'), gemini: legacyAgentId('gemini') });
    expect(freezeLegacyWave(project({ deliveryGate: { requiredAgents: ['gemini'] } }), r, a, T0).roster.agents.filter((x) => x.required).map((x) => x.agentId)).toEqual(['perplexity', 'gemini']);
    // A required agent that the owner disabled is not demanded.
    expect(freezeLegacyWave(project({ deliveryGate: { requiredAgents: ['gemini'] } }, false), r, a, T0).roster.agents.filter((x) => x.required).map((x) => x.agentId)).toEqual(['perplexity']);
  });

  it('a required agent without an assignment blocks; a later-added assignment is not silently counted', () => {
    const a1 = delivered('a1', 'perplexity');
    expect(reasons(check(wave([a1], ['perplexity', 'gemini']), [a1]))).toEqual(['roster_unassigned']);
    const late = delivered('a9', 'gemini');
    expect(reasons(check(wave([a1]), [a1, late]))).toEqual(['unrostered_assignment']);
  });

  it('a rostered assignment that vanished from history blocks', () => {
    const a1 = delivered('a1', 'perplexity');
    expect(reasons(check(wave([a1, assignment('gone', 'gemini')]), [a1]))).toEqual(['roster_unassigned', 'assignment_missing']);
  });

  it('waves from before #8 (no roster) are not gated', () => {
    expect(legacyWaveInput({ id: 'r0', projectId: 'proj-1' }, [assignment('a1', 'gemini')], undefined)).toBeUndefined();
  });

  it('lastFrozenWave picks the latest frozen wave (pool model or stored #100 roster) other than the one asking', () => {
    const stored = { version: 1 as const, frozenAt: 1, agents: [], assignmentIds: [] };
    const rounds = [{ id: 'r1', seq: 1 }, { id: 'r2', seq: 2, roster: stored }, { ...wave([], undefined, 'r3'), seq: 3 }];
    expect(lastFrozenWave(rounds)?.id).toBe('r3');
    expect(lastFrozenWave(rounds, 'r3')?.id).toBe('r2');
    expect(lastFrozenWave(rounds.slice(0, 1))).toBeUndefined();
  });
});

describe('delivery receipts on the unified model (#37 slice, ported from #100 evaluateWaveReceipts)', () => {
  it('positive: every frozen assignment has a bound, current receipt in the folder', () => {
    const a1 = delivered('a1', 'perplexity');
    const a2 = delivered('a2', 'gemini');
    const res = check(wave([a1, a2]), [a1, a2]);
    expect(res.ok).toBe(true);
    expect(res.receipts.map((r) => r.assignmentId)).toEqual(['a1', 'a2']);
    expect(a1.poolReceipt).toMatchObject({ schema: 1, projectId: 'proj-1', waveId: 'RS-W1', assignmentId: 'a1', agentId: 'perplexity', parentId: FOLDER, ancestry: [FOLDER], authorizedFolderId: FOLDER, method: 'drive_api', revision: { modifiedTime: iso(T0 + 60_000) }, dispatchedAt: T0 });
  });

  it('a missing receipt blocks (an agent claim or a status alone is not delivery)', () => {
    const a1 = delivered('a1', 'perplexity');
    const a2 = assignment('a2', 'gemini', { status: 'completed', report: { fileId: '1ClaimedOnlyAbCdEf' } });
    const res = check(wave([a1, a2]), [a1, a2]);
    expect(res.ok).toBe(false);
    expect(reasons(res)).toEqual(['missing_receipt']);
    expect(waveGateMessage(res.gaps)).toMatch(/"Next" was not sent.*Gemini \(RS-a2\): no verified delivery receipt/);
  });

  it('a receipt bound to another wave, assignment or file is rejected', () => {
    const a1 = delivered('a1', 'perplexity');
    const w = wave([a1]);
    const otherWave = { ...a1, poolReceipt: { ...a1.poolReceipt!, waveId: 'RS-W0' } };
    expect(reasons(check(w, [otherWave]))).toEqual(['mismatched_receipt']);
    const otherAssignment = { ...a1, poolReceipt: { ...a1.poolReceipt!, assignmentId: 'a7' } };
    expect(reasons(check(w, [otherAssignment]))).toEqual(['mismatched_receipt']);
    const otherFile = { ...a1, artifact: artifact('1SwappedFileAbCdEf') };
    expect(reasons(check(w, [otherFile]))).toEqual(['mismatched_receipt']);
    const otherResearcher = { ...a1, poolReceipt: { ...a1.poolReceipt!, agentId: 'gemini' } };
    expect(reasons(check(w, [otherResearcher]))).toEqual(['mismatched_receipt']);
  });

  it('a stale revision (changed before the assignment was sent) blocks', () => {
    const old = delivered('a1', 'perplexity', artifact('1OldFileAbCdEfGh', { modifiedTime: iso(T0 - 24 * 3_600_000) }));
    expect(reasons(check(wave([old]), [old]))).toEqual(['stale_receipt']);
    const unreadable = delivered('a2', 'perplexity', artifact('1NoTimeFileAbCdEf', { modifiedTime: '' }));
    expect(reasons(check(wave([unreadable]), [unreadable]))).toEqual(['stale_receipt']);
    // Within the clock-skew allowance it is accepted.
    const skew = delivered('a3', 'perplexity', artifact('1SkewFileAbCdEfGh', { modifiedTime: iso(T0 - 60_000) }));
    expect(check(wave([skew]), [skew]).ok).toBe(true);
  });

  it('a document outside the authorised folder blocks', () => {
    const moved = delivered('a1', 'perplexity', artifact('1MovedFileAbCdEf', { parents: ['1ElsewhereFolderXy'] }));
    expect(reasons(check(wave([moved]), [moved]))).toEqual(['wrong_folder']);
  });

  it('duplicates: the same file for two assignments, a file claimed by another project, identical text', () => {
    const shared = artifact('1SharedFileAbCdEf');
    const a1 = delivered('a1', 'perplexity', shared);
    const a2 = delivered('a2', 'gemini', shared);
    expect(reasons(check(wave([a1, a2]), [a1, a2]))).toEqual(['duplicate_file', 'duplicate_file']);
    const solo = delivered('a3', 'perplexity');
    expect(reasons(check(wave([solo]), [solo], undefined, [solo.poolReceipt!.fileId]))).toEqual(['duplicate_file']);
    const fp = normalizedTextFingerprint('Same text\n\nfor both');
    const c1 = delivered('c1', 'perplexity', artifact('1TextOneAbCdEfGh', { content: 'checked', contentFingerprint: fp }));
    const c2 = delivered('c2', 'gemini', artifact('1TextTwoAbCdEfGh', { content: 'checked', contentFingerprint: normalizedTextFingerprint('same TEXT for both') }));
    expect(reasons(check(wave([c1, c2]), [c1, c2]))).toEqual(['duplicate_content', 'duplicate_content']);
  });

  it('a file proven in an earlier wave cannot prove this one', () => {
    const earlier = delivered('e1', 'perplexity', artifact('1ReusedFileAbCdEf'), { roundId: 'round-0' });
    const now = delivered('a1', 'perplexity', artifact('1ReusedFileAbCdEf'));
    expect(reasons(check(wave([now]), [earlier, now]))).toEqual(['duplicate_file']);
  });

  it('policy: owner attestation, unchecked content and a missing research id marker block when required', () => {
    const attested = delivered('a1', 'perplexity', artifact('1AttestedFileAbCd', { method: 'user_attested', content: 'not_checked', modifiedTime: '', parents: undefined }));
    expect(check(wave([attested]), [attested]).ok).toBe(true);
    expect(attested.poolReceipt).toMatchObject({ method: 'user_attested', content: 'metadata_only', ancestry: [] });
    expect(reasons(check(wave([attested]), [attested], { requireIndependent: true }))).toEqual(['not_independent']);
    const meta = delivered('a2', 'perplexity');
    expect(reasons(check(wave([meta]), [meta], { requireContent: true }))).toEqual(['content_unchecked']);
    const noMarker = delivered('a3', 'perplexity', artifact('1NoMarkerFileAbCd', { content: 'checked', markerFound: false }));
    expect(reasons(check(wave([noMarker]), [noMarker], { requireContent: true, requireContentMarker: true }))).toEqual(['marker_missing']);
    const good = delivered('a4', 'perplexity', artifact('1GoodFileAbCdEfGh', { content: 'checked', markerFound: true }));
    expect(check(wave([good]), [good], { requireIndependent: true, requireContent: true, requireContentMarker: true }).ok).toBe(true);
  });

  it('optional pool work: a missing receipt of an optional assignment is not a gap, a required one is', () => {
    const base = { projectId: 'prj-p', waveId: 'W-1', roster: { agents: [{ agentId: 'px-a', required: true }, { agentId: 'gm-b', required: false }] } };
    const optional = { assignmentId: 'W-1-A2', agentId: 'gm-b', required: false, driveFolderId: FOLDER };
    expect(reasons(evaluateWaveDeliveries({ ...base, assignments: [{ assignmentId: 'W-1-A1', agentId: 'px-a', required: true, driveFolderId: FOLDER }, optional] }))).toEqual(['missing_receipt']);
  });

  it('relay text lists IDs only (the unified receiptsMessage)', () => {
    const a1 = delivered('a1', 'perplexity');
    const text = receiptsMessage('proj-1', 'RS-W1', [a1.poolReceipt!]);
    expect(text).toContain('"assignment_id": "a1"');
    expect(text).toContain('"agent_id": "perplexity"');
    expect(text).toContain(`"file_id": "${a1.poolReceipt!.fileId}"`);
    expect(text).not.toMatch(/https?:/);
  });

  it('validates gate settings', () => {
    expect(deliveryGateProblem({})).toBeUndefined();
    expect(deliveryGateProblem({ register: { spreadsheetId: '1SyntheticSheetAbCdEf', range: 'Register!A1:H' } })).toBeUndefined();
    expect(deliveryGateProblem({ register: { spreadsheetId: 'bad id!', range: 'A1:H' } })).toMatch(/spreadsheet id/);
    expect(deliveryGateProblem({ register: { spreadsheetId: '1SyntheticSheetAbCdEf', range: ' ' } })).toMatch(/range/);
    expect(deliveryGateProblem({ requiredAgents: ['chatgpt' as never] })).toMatch(/unknown required agent/);
  });
});

describe('stored #100 history read under the unified gate (migration safety)', () => {
  const stored: StoredReceipt = { version: 1, projectId: 'proj-1', roundId: 'round-1', assignmentId: 'a1', agent: 'gemini', researchId: 'RS-a1', round: 1, fileId: '1StoredFileAbCdEf', folderId: FOLDER, inFolder: true, revision: iso(T0 + 60_000), notBefore: T0, method: 'drive_api', content: 'checked', contentFingerprint: normalizedTextFingerprint('x'), markerFound: true, issuedAt: T0 + 1 };
  const storedRound: Round = { id: 'round-1', projectId: 'proj-1', researchId: 'RS-W1', seq: 1, roster: { version: 1, frozenAt: T0, agents: ['gemini'], assignmentIds: ['a1'] } };

  it('keeps the original binding (loop project ID and round ID) and every fact', () => {
    expect(fromStoredReceipt(stored)).toMatchObject({ projectId: 'proj-1', waveId: 'round-1', assignmentId: 'a1', agentId: 'gemini', fileId: '1StoredFileAbCdEf', authorizedFolderId: FOLDER, ancestry: [FOLDER], revision: { modifiedTime: stored.revision }, revisionKey: `m:${stored.revision}`, textFingerprint: stored.contentFingerprint, dispatchedAt: T0, method: 'drive_api', content: 'checked', markerFound: true });
    expect(waveBinding(storedRound)).toEqual({ projectId: 'proj-1', waveId: 'round-1' });
    expect(fromStoredReceipt({ ...stored, inFolder: false }).ancestry).toEqual([]);
  });

  it('a wave frozen under the old gate is judged the same: passes when delivered, blocks when not', () => {
    const a1 = { ...assignment('a1', 'gemini'), artifact: artifact('1StoredFileAbCdEf'), receipt: stored };
    expect(receiptOf(a1)).toEqual(fromStoredReceipt(stored));
    expect(check(storedRound, [a1]).ok).toBe(true);
    expect(reasons(check(storedRound, [{ ...a1, receipt: undefined }]))).toEqual(['missing_receipt']);
    expect(reasons(check(storedRound, [{ ...a1, receipt: { ...stored, inFolder: false } }]))).toEqual(['wrong_folder']);
    // A receipt issued after the upgrade for a round frozen before it takes the round's stored binding.
    const late = delivered('a1', 'gemini', artifact('1StoredFileAbCdEf'), {}, storedRound);
    expect(late.poolReceipt).toMatchObject({ projectId: 'proj-1', waveId: 'round-1' });
    expect(check(storedRound, [late]).ok).toBe(true);
  });
});

describe('master register on the unified model (#38 slice, ported from #100 reconcileRegister)', () => {
  const HEADER = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'];
  const r1 = delivered('a1', 'perplexity').poolReceipt!;
  const r2 = delivered('a2', 'gemini').poolReceipt!;
  const old = delivered('o1', 'gemini', artifact('1OldWaveFileAbCd'), { roundId: 'round-0', round: 0 }, { id: 'round-0', projectId: 'proj-1', researchId: 'RS-W0', seq: 0 }).poolReceipt!;
  const LATER = iso(T0 + 3_600_000);
  const row = (r: PoolReceipt, ev = `EV-${r.assignmentId}`, over: Partial<Record<'wave' | 'assignment' | 'status', string>> = {}) => [ev, over.assignment ?? r.assignmentId, over.wave ?? r.waveId, r.fileId, over.status ?? 'integrated', LATER];
  const gate = (values: string[][], receipts = [r1, r2], over: { history?: PoolReceipt[] } = {}) =>
    evaluateRegisterGate({ projectId: 'proj-1', waveId: 'RS-W1', receipts, requiredAssignmentIds: receipts.map((r) => r.assignmentId), register: { values }, requireContentVerification: false, ...(over.history && { historyReceipts: over.history }) });
  const kinds = (r: { problems: { kind: GateProblemKind }[] }) => r.problems.map((p) => p.kind);

  it('positive: every receipt of this and earlier waves is recorded once; other projects\' rows are ignored', () => {
    const values = [[...HEADER, 'project_id'], [...row(old), 'proj-1'], [...row(r1), 'proj-1'], [...row(r2), ''], ['EV-lib', 'LIB-9', 'RS-W1', '1LibraryFileAbCd', 'integrated', LATER, 'proj-2']];
    const g = gate(values, [r1, r2], { history: [old] });
    expect(g.problems).toEqual([]);
    expect(g.open).toBe(true);
    expect(g.snapshot.map((r) => r.evidenceId)).toEqual(['EV-o1', 'EV-a1', 'EV-a2']);
  });

  it('schema: the six register columns are required; project_id is optional (minimal #100 schema no longer suffices)', () => {
    expect(kinds(gate([['research_id', 'agent', 'file_id'], ['RS-a1', 'perplexity', r1.fileId]], [r1]))).toContain('schema');
    expect(gate([HEADER, row(r1)], [r1]).open).toBe(true);
  });

  it('an empty register or a header without required columns blocks', () => {
    expect(kinds(gate([], [r1]))).toEqual(['schema']);
    expect(gate([['evidence_id', 'assignment_id']], [r1]).problems.map((p) => p.message).join(' ')).toMatch(/no "file_id" column/);
    expect(gate([[...HEADER, 'File ID']], [r1]).problems[0]!.message).toMatch(/two "file_id" columns/);
    expect(gate([[...HEADER, 'project_id', 'Project ID']], [r1]).problems[0]!.message).toMatch(/two "project_id" columns/);
  });

  it('a register larger than the limit blocks (narrow the range)', () => {
    const values = [HEADER, ...Array.from({ length: REGISTER_MAX_ROWS + 1 }, () => ['', '', '', '', '', ''])];
    expect(gate(values, [r1]).problems[0]!.message).toMatch(/more than 50000 rows/);
  });

  it('missing rows for this wave and vanished rows from earlier waves block', () => {
    const g = gate([HEADER, row(r1)], [r1, r2], { history: [old] });
    expect(g.open).toBe(false);
    expect(kinds(g).sort()).toEqual(['history_removed', 'missing']);
  });

  it('duplicate and conflicting rows block', () => {
    expect(kinds(gate([HEADER, row(r1), row(r1, 'EV-other')], [r1]))).toEqual(['duplicate']);
    // Wrong assignment (which also names the researcher): no row for the receipt, and a row no receipt backs.
    expect(kinds(gate([HEADER, row(r1, 'EV-1', { assignment: 'a-other' })], [r1])).sort()).toEqual(['conflict', 'missing']);
    // Wrong wave (#100 "round"): stale.
    expect(gate([HEADER, row(r1, 'EV-1', { wave: 'RS-W7' })], [r1]).problems[0]).toMatchObject({ kind: 'stale', message: expect.stringMatching(/wave RS-W7, not RS-W1/) });
    expect(kinds(gate([HEADER, row(r1, 'EV-1', { status: 'draft' })], [r1]))).toEqual(['stale']);
  });

  it('evidence ids must be present and unique', () => {
    expect(kinds(gate([HEADER, row(r1, '')], [r1]))).toContain('schema');
    expect(kinds(gate([HEADER, row(r1, 'EV-same'), row(r2, 'EV-same')], [r1, r2]))).toContain('duplicate');
  });

  it('rows of another project are not counted', () => {
    expect(kinds(gate([[...HEADER, 'project_id'], [...row(r1), 'proj-2']], [r1]))).toEqual(['missing']);
    expect(gate([[...HEADER, 'project_id'], [...row(r1), 'proj-1']], [r1]).open).toBe(true);
    expect(parseRegister([[...HEADER, 'project_id'], [...row(r1), 'proj-2']])).toMatchObject({ ok: true, rows: [{ projectId: 'proj-2' }], extraColumns: [] });
  });

  it('an unreadable register blocks; it never passes by default', async () => {
    const drive = { registerSpreadsheetId: '1SyntheticSheetAbCdEf', registerRange: 'Register!A1:F', libraryFolderIds: [] };
    const base = { projectId: 'proj-1', waveId: 'RS-W1', receipts: [r1], requireContentVerification: false, drive };
    const denied = await runRegisterGate({ ...base, sheets: { getValues: async () => Promise.reject(new AgentError('DATA_SOURCE_ERROR', '403 forbidden', false, { status: 403 })) } });
    expect(denied).toMatchObject({ open: false, problems: [{ kind: 'access_denied' }] });
    const seen: unknown[] = [];
    const ok = await runRegisterGate({ ...base, sheets: { getValues: async (...a: unknown[]) => (seen.push(a), [HEADER, row(r1)]) } });
    expect(ok.open).toBe(true);
    expect(seen).toEqual([['1SyntheticSheetAbCdEf', 'Register!A1:F']]);
    expect((await runRegisterGate({ ...base, drive: { libraryFolderIds: [] }, sheets: { getValues: async () => [] } })).open).toBe(false);
  });
});

describe('DrivePublicationVerifier on the unified receipt (#37 slice)', () => {
  const file = (over: Partial<DriveFileMeta> = {}): DriveFileMeta => ({ id: '1DocFileAbCdEfGh', name: 'RS-1-Perplexity-Research', mimeType: 'application/vnd.google-apps.document', parents: [FOLDER], trashed: false, modifiedTime: iso(T0 + 60_000), ...over });
  const folderMeta: DriveFileMeta = { id: FOLDER, name: 'Folder', mimeType: 'application/vnd.google-apps.folder', trashed: false };
  const meta = (f: DriveFileMeta | Error) => ({
    fileMeta: async (id: string) => {
      if (f instanceof Error) throw f;
      return id === FOLDER ? folderMeta : f;
    },
    listFolder: async () => (f instanceof Error ? [] : [f]),
  });
  const TEXT = 'Report for RS-1. '.repeat(30);

  it('records parents, both text fingerprints, the revision key and whether the research id appears (text not stored)', async () => {
    const v = new DrivePublicationVerifier(meta(file({ version: '7' })), { readText: async () => TEXT });
    const res = await v.verify({ assignment: { agent: 'perplexity', researchId: 'RS-1', expectedFile: 'RS-1-Perplexity-Research', driveFolderId: FOLDER }, notBefore: T0, settings: { mode: 'content', minChars: 50, publicationTimeoutMs: 60_000 }, claimed: [] });
    expect(res.status).toBe('verified');
    if (res.status !== 'verified') return;
    expect(res.artifact).toMatchObject({ parents: [FOLDER], content: 'checked', markerFound: true, contentFingerprint: normalizedTextFingerprint(TEXT), contentSha256: await fingerprint(TEXT), revisionKey: 'v:7', version: '7' });
    expect(JSON.stringify(res.artifact)).not.toContain('Report for');
  });

  // Ported from #100 `revalidate`: the unified recheckReceipt over the verifier's read port.
  it('re-check before Next: valid, changed, moved, trashed, gone and auth', async () => {
    const a = assignment('a1', 'perplexity');
    const receipt = legacyReceipt(a, artifact('1DocFileAbCdEfGh'), { projectId: 'proj-1', waveId: 'RS-W1' }, T0, T0);
    const port = (f: DriveFileMeta | Error) => new DrivePublicationVerifier(meta(f)).readPort();
    expect(await recheckReceipt(receipt, port(file()))).toEqual({ status: 'valid', notes: [] });
    expect((await recheckReceipt(receipt, port(file({ modifiedTime: iso(T0 + 999_000) })))).status).toBe('changed');
    expect((await recheckReceipt(receipt, port(file({ parents: ['1ElsewhereFolderXy'] })))).status).toBe('moved');
    expect((await recheckReceipt(receipt, port(file({ trashed: true })))).status).toBe('trashed');
    expect(await recheckReceipt(receipt, port(new AgentError('NOT_FOUND', 'nope')))).toMatchObject({ status: 'inaccessible', reason: 'not_found' });
    expect(await recheckReceipt(receipt, port(new AgentError('AUTH_REQUIRED', 'sign in')))).toMatchObject({ status: 'inaccessible', reason: 'auth' });
  });
});

describe('legacy register format for unlinked loops (owner decision on PR #123)', () => {
  const a1 = delivered('a1', 'perplexity');
  const a2 = delivered('a2', 'gemini');
  const r1 = a1.poolReceipt!;
  const r2 = a2.poolReceipt!;
  const known = [a1, a2].map((a) => ({ fileId: a.poolReceipt!.fileId, assignmentId: a.id, waveId: a.poolReceipt!.waveId, researchId: a.researchId, agent: a.agent, round: a.round }));
  const ids = { loopProjectId: 'proj-1', projectId: 'proj-1' };
  const AT = T0 + 3_600_000;
  const OLD = ['Research ID', 'Agent', 'File ID'];
  const oldRow = (a: LoopAssignment, over: Partial<{ research: string; agent: string; file: string }> = {}) => [over.research ?? a.researchId, over.agent ?? a.agent, over.file ?? a.artifact!.fileId];
  const gate = (values: string[][], receipts = [r1, r2], project = ids) =>
    evaluateRegisterGate({ projectId: 'proj-1', waveId: 'RS-W1', receipts, requiredAssignmentIds: receipts.map((r) => r.assignmentId), register: { values: adaptLegacyRegister(values, known, AT, project) ?? values }, requireContentVerification: false });
  const kinds = (r: { problems: { kind: GateProblemKind }[] }) => [...new Set(r.problems.map((p) => p.kind))].sort();

  it('an old-header register (research_id, agent, file_id) passes; rows for other files are ignored', () => {
    const g = gate([OLD, oldRow(a1), oldRow(a2), ['LIB-9', 'gemini', '1LibraryFileAbCd'], ['', '', '']]);
    expect(g.problems).toEqual([]);
    expect(g.open).toBe(true);
    expect(g.snapshot.map((r) => [r.assignmentId, r.fileId])).toEqual([
      ['a1', r1.fileId],
      ['a2', r2.fileId],
    ]);
    // The optional legacy columns are checked when present.
    expect(gate([[...OLD, 'assignment_id', 'round', 'evidence_id'], [...oldRow(a1), 'a1', '1', 'EV-1'], [...oldRow(a2), 'a2', '1', 'EV-2']]).open).toBe(true);
  });

  it('a missing row still blocks', () => {
    expect(kinds(gate([OLD, oldRow(a1)]))).toEqual(['missing']);
  });

  it('a duplicate row still blocks', () => {
    expect(kinds(gate([OLD, oldRow(a1), oldRow(a1), oldRow(a2)]))).toContain('duplicate');
    expect(kinds(gate([[...OLD, 'evidence_id'], [...oldRow(a1), 'EV-same'], [...oldRow(a2), 'EV-same']]))).toContain('duplicate');
  });

  it('a conflicting file, agent, assignment or round still blocks', () => {
    // The row names a1 with another file: a1 has no row.
    expect(gate([OLD, oldRow(a1, { file: '1SomeOtherFileAbCd' }), oldRow(a2)]).open).toBe(false);
    expect(kinds(gate([OLD, oldRow(a1, { agent: 'gemini' }), oldRow(a2)]))).toEqual(['conflict', 'missing']);
    expect(gate([[...OLD, 'assignment_id'], [...oldRow(a1), 'a-other'], [...oldRow(a2), 'a2']]).open).toBe(false);
    expect(gate([[...OLD, 'round'], [...oldRow(a1), '7'], [...oldRow(a2), '1']]).open).toBe(false);
    expect(kinds(gate([[...OLD, 'evidence_id'], [...oldRow(a1), ''], [...oldRow(a2), 'EV-2']]))).toContain('schema');
  });

  it("another project's rows are ignored where project scoping applies; this loop's ID or derived ID both count", () => {
    const H = [...OLD, 'project_id'];
    expect(kinds(gate([H, [...oldRow(a1), 'proj-2'], [...oldRow(a2), 'proj-1']]))).toEqual(['missing']);
    expect(gate([H, [...oldRow(a1), 'proj-1'], [...oldRow(a2), '']]).open).toBe(true);
    expect(gate([H, [...oldRow(a1), 'loop-uuid-1'], [...oldRow(a2), 'proj-1']], [r1, r2], { loopProjectId: 'loop-uuid-1', projectId: 'proj-1' }).open).toBe(true);
  });

  it('only the legacy format is adapted: a six-column register passes through; pools (no adapter) still need six columns', () => {
    const six = [['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at']];
    expect(adaptLegacyRegister(six, known, AT, ids)).toBeUndefined();
    expect(adaptLegacyRegister([['notes']], known, AT, ids)).toBeUndefined();
    expect(adaptLegacyRegister([[...OLD, 'File ID']], known, AT, ids)![0]).toContain('file_id');
    const pool = evaluateRegisterGate({ projectId: 'proj-1', waveId: 'RS-W1', receipts: [r1], register: { values: [OLD, oldRow(a1)] }, requireContentVerification: false });
    expect(pool.open).toBe(false);
    expect(pool.problems[0]!.kind).toBe('schema');
  });
});

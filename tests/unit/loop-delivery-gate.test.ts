import { describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { contentFingerprint, deliveryGateProblem, evaluateWaveReceipts, freezeRoster, issueReceipt, lastFrozenWave, receiptGateMessage, receiptRelayText, type ReceiptGapReason } from '../../src/research/loop/deliveryGate';
import { checkRegister, reconcileRegister } from '../../src/research/loop/registerReconciliation';
import type { DeliveryReceipt, LoopAgentConfig, LoopAssignment, LoopRound, VerifiedArtifact } from '../../src/research/loop/types';

/* Synthetic fixtures only: ids, folders and files are made up. */
const FOLDER = '1SyntheticFolderAbCdEf';
const T0 = Date.parse('2026-01-01T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const agents = (gemini = true): Record<'perplexity' | 'gemini', LoopAgentConfig> => ({ perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: gemini } });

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

/** A delivered assignment: artifact plus the receipt the engine issues. */
function delivered(id: string, agent: 'perplexity' | 'gemini', art = artifact(`1File${id}AbCdEfGh`), over: Partial<LoopAssignment> = {}): LoopAssignment {
  const a = assignment(id, agent, over);
  a.artifact = art;
  a.receipt = issueReceipt(a, art, a.submittedAt!, T0 + 120_000);
  return a;
}

const wave = (assignments: LoopAssignment[], requiredAgents?: ('perplexity' | 'gemini')[]): Pick<LoopRound, 'id' | 'projectId' | 'roster'> => ({
  id: 'round-1',
  projectId: 'proj-1',
  roster: freezeRoster({ agents: agents(), ...(requiredAgents && { deliveryGate: { requiredAgents } }) }, assignments, T0),
});

const reasons = (r: { gaps: { reason: ReceiptGapReason }[] }) => r.gaps.map((g) => g.reason);

describe('frozen wave roster (#8)', () => {
  it('freezes the dispatched assignments and their agents, plus required enabled agents', () => {
    const a = [assignment('a1', 'perplexity'), assignment('a2', 'perplexity')];
    expect(freezeRoster({ agents: agents() }, a, T0)).toEqual({ version: 1, frozenAt: T0, agents: ['perplexity'], assignmentIds: ['a1', 'a2'] });
    expect(freezeRoster({ agents: agents(), deliveryGate: { requiredAgents: ['gemini'] } }, a, T0).agents).toEqual(['perplexity', 'gemini']);
    // A required agent that the owner disabled is not demanded.
    expect(freezeRoster({ agents: agents(false), deliveryGate: { requiredAgents: ['gemini'] } }, a, T0).agents).toEqual(['perplexity']);
  });

  it('a required agent without an assignment blocks; a later-added assignment is not silently counted', () => {
    const a1 = delivered('a1', 'perplexity');
    const w = wave([a1], ['perplexity', 'gemini']);
    expect(reasons(evaluateWaveReceipts(w, [a1], undefined))).toEqual(['roster_unassigned']);
    const late = delivered('a9', 'gemini');
    const w2 = wave([a1]);
    expect(reasons(evaluateWaveReceipts(w2, [a1, late], undefined))).toEqual(['unrostered_assignment']);
  });

  it('a rostered assignment that vanished from history blocks', () => {
    const a1 = delivered('a1', 'perplexity');
    const w = wave([a1, assignment('gone', 'gemini')]);
    expect(reasons(evaluateWaveReceipts(w, [a1], undefined))).toEqual(['roster_unassigned', 'assignment_missing']);
  });

  it('waves from before #8 (no roster) are not gated here', () => {
    expect(evaluateWaveReceipts({ id: 'r0', projectId: 'proj-1' }, [assignment('a1', 'gemini')], undefined)).toEqual({ ok: true, receipts: [], gaps: [] });
  });

  it('lastFrozenWave picks the latest rostered wave other than the one asking', () => {
    const rounds = [
      { id: 'r1', seq: 1 },
      { id: 'r2', seq: 2, roster: { version: 1 as const, frozenAt: 1, agents: [], assignmentIds: [] } },
      { id: 'r3', seq: 3, roster: { version: 1 as const, frozenAt: 2, agents: [], assignmentIds: [] } },
    ];
    expect(lastFrozenWave(rounds)?.id).toBe('r3');
    expect(lastFrozenWave(rounds, 'r3')?.id).toBe('r2');
    expect(lastFrozenWave(rounds.slice(0, 1))).toBeUndefined();
  });
});

describe('delivery receipts (#37 slice)', () => {
  it('positive: every rostered assignment has a bound, current receipt in the folder', () => {
    const a1 = delivered('a1', 'perplexity');
    const a2 = delivered('a2', 'gemini');
    const res = evaluateWaveReceipts(wave([a1, a2]), [a1, a2], undefined);
    expect(res.ok).toBe(true);
    expect(res.receipts.map((r) => r.assignmentId)).toEqual(['a1', 'a2']);
    expect(a1.receipt).toMatchObject({ version: 1, projectId: 'proj-1', roundId: 'round-1', assignmentId: 'a1', agent: 'perplexity', folderId: FOLDER, inFolder: true, method: 'drive_api', revision: iso(T0 + 60_000), notBefore: T0 });
  });

  it('a missing receipt blocks (an agent claim or a status alone is not delivery)', () => {
    const a1 = delivered('a1', 'perplexity');
    const a2 = assignment('a2', 'gemini', { status: 'completed', report: { fileId: '1ClaimedOnlyAbCdEf' } });
    const res = evaluateWaveReceipts(wave([a1, a2]), [a1, a2], undefined);
    expect(res.ok).toBe(false);
    expect(reasons(res)).toEqual(['missing_receipt']);
    expect(receiptGateMessage(res.gaps)).toMatch(/"Next" was not sent.*Gemini \(RS-a2\): no verified delivery receipt/);
  });

  it('a receipt bound to another wave, assignment or file is rejected', () => {
    const a1 = delivered('a1', 'perplexity');
    const otherWave = { ...a1, receipt: { ...a1.receipt!, roundId: 'round-0' } };
    expect(reasons(evaluateWaveReceipts(wave([otherWave]), [otherWave], undefined))).toEqual(['mismatched_receipt']);
    const otherAssignment = { ...a1, receipt: { ...a1.receipt!, assignmentId: 'a7' } };
    expect(reasons(evaluateWaveReceipts(wave([otherAssignment]), [otherAssignment], undefined))).toEqual(['mismatched_receipt']);
    const otherFile = { ...a1, artifact: artifact('1SwappedFileAbCdEf') };
    expect(reasons(evaluateWaveReceipts(wave([otherFile]), [otherFile], undefined))).toEqual(['mismatched_receipt']);
  });

  it('a stale revision (changed before the assignment was sent) blocks', () => {
    const old = delivered('a1', 'perplexity', artifact('1OldFileAbCdEfGh', { modifiedTime: iso(T0 - 24 * 3_600_000) }));
    expect(reasons(evaluateWaveReceipts(wave([old]), [old], undefined))).toEqual(['stale_receipt']);
    const unreadable = delivered('a2', 'perplexity', artifact('1NoTimeFileAbCdEf', { modifiedTime: '' }));
    expect(reasons(evaluateWaveReceipts(wave([unreadable]), [unreadable], undefined))).toEqual(['stale_receipt']);
    // Within the clock-skew allowance it is accepted.
    const skew = delivered('a3', 'perplexity', artifact('1SkewFileAbCdEfGh', { modifiedTime: iso(T0 - 60_000) }));
    expect(evaluateWaveReceipts(wave([skew]), [skew], undefined).ok).toBe(true);
  });

  it('a document outside the authorised folder blocks', () => {
    const moved = delivered('a1', 'perplexity', artifact('1MovedFileAbCdEf', { parents: ['1ElsewhereFolderXy'] }));
    expect(reasons(evaluateWaveReceipts(wave([moved]), [moved], undefined))).toEqual(['wrong_folder']);
  });

  it('duplicates: the same file for two assignments, a file claimed by another project, identical text', () => {
    const shared = artifact('1SharedFileAbCdEf');
    const a1 = delivered('a1', 'perplexity', shared);
    const a2 = delivered('a2', 'gemini', shared);
    expect(reasons(evaluateWaveReceipts(wave([a1, a2]), [a1, a2], undefined))).toEqual(['duplicate_file', 'duplicate_file']);
    const solo = delivered('a3', 'perplexity');
    expect(reasons(evaluateWaveReceipts(wave([solo]), [solo], undefined, [solo.receipt!.fileId]))).toEqual(['duplicate_file']);
    const fp = contentFingerprint('Same text\n\nfor both');
    const c1 = delivered('c1', 'perplexity', artifact('1TextOneAbCdEfGh', { content: 'checked', contentFingerprint: fp }));
    const c2 = delivered('c2', 'gemini', artifact('1TextTwoAbCdEfGh', { content: 'checked', contentFingerprint: contentFingerprint('same TEXT for both') }));
    expect(reasons(evaluateWaveReceipts(wave([c1, c2]), [c1, c2], undefined))).toEqual(['duplicate_content', 'duplicate_content']);
  });

  it('a file proven in an earlier wave cannot prove this one', () => {
    const earlier = delivered('e1', 'perplexity', artifact('1ReusedFileAbCdEf'), { roundId: 'round-0' });
    const now = delivered('a1', 'perplexity', artifact('1ReusedFileAbCdEf'));
    expect(reasons(evaluateWaveReceipts(wave([now]), [earlier, now], undefined))).toEqual(['duplicate_file']);
  });

  it('policy: owner attestation, unchecked content and a missing research id marker block when required', () => {
    const attested = delivered('a1', 'perplexity', artifact('1AttestedFileAbCd', { method: 'user_attested', content: 'not_checked', modifiedTime: '', parents: undefined }));
    expect(evaluateWaveReceipts(wave([attested]), [attested], undefined).ok).toBe(true);
    expect(attested.receipt!.inFolder).toBeUndefined();
    expect(reasons(evaluateWaveReceipts(wave([attested]), [attested], { requireIndependent: true }))).toEqual(['not_independent']);
    const meta = delivered('a2', 'perplexity');
    expect(reasons(evaluateWaveReceipts(wave([meta]), [meta], { requireContent: true }))).toEqual(['content_unchecked']);
    const noMarker = delivered('a3', 'perplexity', artifact('1NoMarkerFileAbCd', { content: 'checked', markerFound: false }));
    expect(reasons(evaluateWaveReceipts(wave([noMarker]), [noMarker], { requireContent: true, requireContentMarker: true }))).toEqual(['marker_missing']);
    const good = delivered('a4', 'perplexity', artifact('1GoodFileAbCdEfGh', { content: 'checked', markerFound: true }));
    expect(evaluateWaveReceipts(wave([good]), [good], { requireIndependent: true, requireContent: true, requireContentMarker: true }).ok).toBe(true);
  });

  it('relay text lists research id, agent and file id only', () => {
    const a1 = delivered('a1', 'perplexity');
    const text = receiptRelayText([a1.receipt!]);
    expect(text).toContain('RS-a1 · perplexity · round 1 · file_id 1Filea1AbCdEfGh · checked in Drive');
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

describe('master register reconciliation (#38 slice)', () => {
  const r1 = delivered('a1', 'perplexity').receipt!;
  const r2 = delivered('a2', 'gemini').receipt!;
  const old: DeliveryReceipt = { ...delivered('o1', 'gemini', artifact('1OldWaveFileAbCd'), { roundId: 'round-0', round: 0 }).receipt! };
  const header = ['Research ID', 'Agent', 'File ID', 'Assignment ID', 'Round', 'Evidence ID'];
  const row = (r: DeliveryReceipt, ev = `EV-${r.assignmentId}`) => [r.researchId, r.agent, r.fileId, r.assignmentId, String(r.round), ev];

  it('positive: every receipt of this and earlier waves is recorded once; unrelated rows are ignored', () => {
    const res = reconcileRegister([header, row(old), row(r1), row(r2), ['LIB-9', 'gemini', '1LibraryFileAbCd', '', '', 'EV-lib'], ['', '', '', '', '', '']], [old, r1, r2], 'round-1', 'proj-1');
    expect(res).toEqual({ ok: true, rows: 4, checked: 3, problems: [] });
  });

  it('minimal schema: research_id, agent and file_id suffice', () => {
    expect(reconcileRegister([['research_id', 'agent', 'file_id'], [r1.researchId, 'Perplexity', r1.fileId]], [r1], 'round-1', 'proj-1').ok).toBe(true);
  });

  it('an empty register or a header without required columns blocks', () => {
    expect(reconcileRegister([], [r1], 'round-1', 'proj-1').problems[0]!.reason).toBe('schema_invalid');
    const res = reconcileRegister([['research_id', 'agent'], ['x', 'y']], [r1], 'round-1', 'proj-1');
    expect(res.problems).toEqual([{ reason: 'schema_invalid', detail: 'The register header lacks "file_id".' }]);
    expect(reconcileRegister([['file_id', 'agent', 'research_id', 'File ID']], [r1], 'round-1', 'proj-1').problems[0]!.detail).toMatch(/two "file_id" columns/);
  });

  it('missing rows for this wave and vanished rows from earlier waves block', () => {
    const res = reconcileRegister([header, row(r1)], [old, r1, r2], 'round-1', 'proj-1');
    expect(res.ok).toBe(false);
    expect(res.problems.map((p) => p.reason)).toEqual(['history_missing', 'missing_row']);
  });

  it('duplicate and conflicting rows block', () => {
    const dup = reconcileRegister([header, row(r1), row(r1, 'EV-other')], [r1], 'round-1', 'proj-1');
    expect(dup.problems.map((p) => p.reason)).toEqual(['duplicate_row']);
    const wrongAgent = reconcileRegister([header, [r1.researchId, 'gemini', r1.fileId, r1.assignmentId, '1', 'EV-1']], [r1], 'round-1', 'proj-1');
    expect(wrongAgent.problems[0]).toMatchObject({ reason: 'conflicting_row', detail: expect.stringMatching(/agent/) });
    const wrongAssignment = reconcileRegister([header, [r1.researchId, 'perplexity', r1.fileId, 'a-other', '1', 'EV-1']], [r1], 'round-1', 'proj-1');
    expect(wrongAssignment.problems[0]!.detail).toMatch(/assignment_id/);
    const wrongRound = reconcileRegister([header, [r1.researchId, 'perplexity', r1.fileId, r1.assignmentId, '7', 'EV-1']], [r1], 'round-1', 'proj-1');
    expect(wrongRound.problems[0]!.detail).toMatch(/round/);
  });

  it('evidence ids must be present and unique when the register has the column', () => {
    expect(reconcileRegister([header, row(r1, '')], [r1], 'round-1', 'proj-1').problems[0]!.reason).toBe('missing_evidence');
    expect(reconcileRegister([header, row(r1, 'EV-same'), row(r2, 'EV-same')], [r1, r2], 'round-1', 'proj-1').problems.map((p) => p.reason)).toEqual(['duplicate_evidence']);
  });

  it('rows of another project are not counted', () => {
    const h = ['project_id', 'research_id', 'agent', 'file_id'];
    expect(reconcileRegister([h, ['proj-2', r1.researchId, 'perplexity', r1.fileId]], [r1], 'round-1', 'proj-1').problems[0]!.reason).toBe('missing_row');
    expect(reconcileRegister([h, ['proj-1', r1.researchId, 'perplexity', r1.fileId]], [r1], 'round-1', 'proj-1').ok).toBe(true);
  });

  it('an unreadable register or no reader blocks; it never passes by default', async () => {
    const settings = { spreadsheetId: '1SyntheticSheetAbCdEf', range: 'Register!A1:F' };
    expect((await checkRegister(undefined, settings, [r1], 'round-1', 'proj-1')).problems[0]!.reason).toBe('unreadable');
    const denied = await checkRegister({ read: async () => Promise.reject(new Error('403 forbidden')) }, settings, [r1], 'round-1', 'proj-1');
    expect(denied).toMatchObject({ ok: false, problems: [{ reason: 'unreadable', detail: expect.stringMatching(/403 forbidden/) }] });
    const seen: unknown[] = [];
    const ok = await checkRegister({ read: async (s) => (seen.push(s), [header, row(r1)]) }, settings, [r1], 'round-1', 'proj-1');
    expect(ok.ok).toBe(true);
    expect(seen).toEqual([settings]);
  });
});

describe('DrivePublicationVerifier receipts support (#37 slice)', () => {
  const file = (over: Partial<DriveFileMeta> = {}): DriveFileMeta => ({ id: '1DocFileAbCdEfGh', name: 'RS-1-Perplexity-Research', mimeType: 'application/vnd.google-apps.document', parents: [FOLDER], trashed: false, modifiedTime: iso(T0 + 60_000), ...over });
  const meta = (f: DriveFileMeta | Error) => ({
    fileMeta: async () => {
      if (f instanceof Error) throw f;
      return f;
    },
    listFolder: async () => (f instanceof Error ? [] : [f]),
  });
  const receipt = { fileId: '1DocFileAbCdEfGh', folderId: FOLDER, revision: iso(T0 + 60_000) };

  it('records parents, a text fingerprint and whether the research id appears (text not stored)', async () => {
    const v = new DrivePublicationVerifier(meta(file()), { readText: async () => 'Report for RS-1. '.repeat(30) });
    const res = await v.verify({ assignment: { agent: 'perplexity', researchId: 'RS-1', expectedFile: 'RS-1-Perplexity-Research', driveFolderId: FOLDER }, notBefore: T0, settings: { mode: 'content', minChars: 50, publicationTimeoutMs: 60_000 }, claimed: [] });
    expect(res.status).toBe('verified');
    if (res.status !== 'verified') return;
    expect(res.artifact).toMatchObject({ parents: [FOLDER], content: 'checked', markerFound: true, contentFingerprint: contentFingerprint('Report for RS-1. '.repeat(30)) });
    expect(JSON.stringify(res.artifact)).not.toContain('Report for');
  });

  it('revalidate: current, changed, moved, trashed, gone and auth', async () => {
    expect(await new DrivePublicationVerifier(meta(file())).revalidate(receipt)).toEqual({ status: 'current' });
    expect(await new DrivePublicationVerifier(meta(file({ modifiedTime: iso(T0 + 999_000) }))).revalidate(receipt)).toEqual({ status: 'changed', revision: iso(T0 + 999_000) });
    expect((await new DrivePublicationVerifier(meta(file({ parents: ['1ElsewhereFolderXy'] }))).revalidate(receipt)).status).toBe('moved');
    expect((await new DrivePublicationVerifier(meta(file({ trashed: true }))).revalidate(receipt)).status).toBe('trashed');
    expect((await new DrivePublicationVerifier(meta(new AgentError('NOT_FOUND', 'nope'))).revalidate(receipt)).status).toBe('gone');
    expect(await new DrivePublicationVerifier(meta(new AgentError('AUTH_REQUIRED', 'sign in'))).revalidate(receipt)).toMatchObject({ status: 'error', auth: true });
  });
});

/**
 * Adversarial delivery-receipt tests (#37), through Session 02's base module
 * (`verifyDelivery`, `recheckReceipt`, `evaluateWaveDeliveries`) and the
 * Session 03 project-scoped hub. Fake read-only Drive only, synthetic IDs:
 * fixture results, NOT live certification. Each `it` is a row of the "Gate
 * fault matrix" in docs/RESEARCH-VERIFICATION.md.
 */
import { describe, expect, it } from 'vitest';
import { evaluateWaveDeliveries, recheckReceipt, type DeliveryCheck, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate } from '../../src/research/orchestration/registerGate';
import { receiptId, ProjectScopeError } from '../../src/research/verification/projectScope';
import { assignmentOf, deliverDoc, docText, gateWorld, GID, HEADER, nextAllowed, rowsOf, SECTIONS, verifiedReceipt, verifyBase, verifyHub, WAVE, DISPATCH, DELIVERED, type GateWorld } from '../gateFaultFixtures';
import { T0 } from '../orchestrationFixtures';

/** The wave gate the loop evaluates before "Next" for one assignment. */
const waveGate = (w: GateWorld, receipt: DeliveryReceipt | undefined, over: { projectId?: string; otherClaimedFiles?: string[]; projectDeliveries?: { assignmentId: string; fileId: string; textFingerprint?: string }[] } = {}) => {
  const a = assignmentOf(w, 'a', 1);
  return evaluateWaveDeliveries({
    projectId: over.projectId ?? 'prj-a',
    waveId: WAVE,
    roster: { agents: [{ agentId: a.agentId, required: true }] },
    assignments: [{ assignmentId: a.assignmentId, agentId: a.agentId, required: true, driveFolderId: a.driveFolderId, dispatchedAt: DISPATCH, ...(receipt && { receipt, recordedFileId: receipt.fileId }) }],
    ...(over.otherClaimedFiles && { otherClaimedFiles: over.otherClaimedFiles }),
    ...(over.projectDeliveries && { projectDeliveries: over.projectDeliveries }),
    policy: { requireIndependent: true, requireContent: true, requireMarker: true },
  });
};

describe('receipt faults: stale revision (#37)', () => {
  it('rejects a document unchanged since the pre-dispatch baseline', async () => {
    let fileId = '';
    const w = await gateWorld({ before: (d) => (fileId = d.doc('W-001-A1-Report', GID.rootA, docText('W-001-A1', ['EV-a1']), { modified: DISPATCH + 1_000 })) });
    const a = assignmentOf(w, 'a', 1);
    const base = await verifyBase(w, { t: 'a', a, fileId });
    expect(base).toMatchObject({ status: 'rejected', reason: 'stale' });
    const hub = await verifyHub(w, { t: 'a', a, fileId });
    expect(hub).toMatchObject({ verified: false, check: { status: 'rejected', reason: 'stale' } });
    expect(w.hub.ledger.receipts('prj-a')).toEqual([]);
  });

  it('rejects a document last changed before dispatch, and the wave gate holds a receipt whose revision predates dispatch', async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a, { modified: T0 + 1_000 });
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'rejected', reason: 'stale' });
    const good = await verifiedReceipt(w, 'a', 2);
    const old = { ...good, assignmentId: a.assignmentId, revision: { ...good.revision, modifiedTime: new Date(T0).toISOString() } };
    const g = waveGate(w, old);
    expect(g.ok).toBe(false);
    expect(g.gaps.map((x) => x.reason)).toEqual(['stale_receipt']);
  });
});

describe('receipt faults: moved, wrong folder, subfolder, trashed (#37)', () => {
  it('recheck reports a file moved out of its verified folder chain, by base and hub', async () => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    w.drive.move(r.fileId, GID.subA);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'moved' });
    const v = await w.hub.verifier('prj-a');
    expect(await v.recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'moved' } });
    w.drive.move(r.fileId, GID.stray);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'moved' });
    expect(await v.recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'moved' } });
  });

  it('rejects a reported file outside the authorized folder; the hub classifies outside_project vs cross_project', async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const stray = deliverDoc(w, a, { folder: GID.stray });
    expect(await verifyBase(w, { t: 'a', a, fileId: stray })).toMatchObject({ status: 'rejected', reason: 'wrong_folder' });
    expect(await verifyHub(w, { t: 'a', a, fileId: stray })).toMatchObject({ verified: false, check: { reason: 'wrong_folder' }, scope: { status: 'outside_project' } });
    const inB = deliverDoc(w, a, { folder: GID.rootB });
    expect(await verifyHub(w, { t: 'a', a, fileId: inB })).toMatchObject({ verified: false, check: { reason: 'wrong_folder' }, scope: { status: 'cross_project', otherProjectIds: ['prj-b'] } });
    expect(w.hub.ledger.receipts('prj-a')).toEqual([]);
  });

  it("rejects an assignment naming another project's folder (unauthorized_folder) and never records it", async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1, ['EV-a1'], GID.rootB);
    const fileId = deliverDoc(w, a);
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'rejected', reason: 'unauthorized_folder' });
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, scope: { status: 'cross_project', otherProjectIds: ['prj-b'] } });
  });

  it('a file in a subfolder verifies in the base module but is held by the hub when the policy forbids subfolders', async () => {
    const w = await gateWorld({ profiles: { a: { deliveryPolicy: { allowSubfolders: false } } } });
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a, { folder: GID.subA });
    const base = await verifyBase(w, { t: 'a', a, fileId });
    expect(base.status).toBe('verified');
    const hub = await verifyHub(w, { t: 'a', a, fileId });
    expect(hub).toMatchObject({ verified: false, check: { status: 'verified' }, scope: { status: 'subfolder_not_allowed' } });
    expect(hub.receipt).toBeUndefined();
    expect(w.hub.ledger.receipts('prj-a')).toEqual([]);
    // A receipt made elsewhere for the subfolder file fails the hub recheck on policy.
    const re = await (await w.hub.verifier('prj-a')).recheckReceipt((base as Extract<DeliveryCheck, { status: 'verified' }>).receipt);
    expect(re).toMatchObject({ valid: false, check: { status: 'valid' } });
    expect(re.policyProblems.length).toBe(1);
  });

  it('rejects a trashed file and a file in a trashed folder; recheck reports trashed', async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a);
    w.drive.trash(fileId);
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'rejected', reason: 'trashed' });
    const a2 = assignmentOf(w, 'a', 2);
    const inSub = deliverDoc(w, a2, { folder: GID.subA });
    w.drive.trash(GID.subA);
    expect(await verifyBase(w, { t: 'a', a: a2, fileId: inSub })).toMatchObject({ status: 'rejected', reason: 'trashed' });
    const r = await verifiedReceipt(w, 'a', 3);
    w.drive.trash(r.fileId);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'trashed' });
    expect(await (await w.hub.verifier('prj-a')).recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'trashed' } });
  });
});

describe('receipt faults: content (#37)', () => {
  it.each([
    ['empty text', ''],
    ['whitespace only', '   \n\t  '],
    ['too short', 'W-001-A1 EV-a1 short.'],
  ])('rejects %s as empty', async (_name, text) => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a, { text });
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'rejected', reason: 'empty' });
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, check: { reason: 'empty' } });
  });

  it('honours the project minChars policy through the hub', async () => {
    const w = await gateWorld({ profiles: { a: { deliveryPolicy: { minChars: 5_000 } } } });
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a);
    expect((await verifyBase(w, { t: 'a', a, fileId })).status).toBe('verified');
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, check: { reason: 'empty' } });
  });

  it('rejects missing expected sections (call and project policy)', async () => {
    const w = await gateWorld({ profiles: { a: { deliveryPolicy: { expectedSections: [...SECTIONS, 'Limitations'] } } } });
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a);
    expect(await verifyBase(w, { t: 'a', a, fileId, expectedSections: ['Findings', 'Method'] })).toMatchObject({ status: 'rejected', reason: 'sections_missing' });
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, check: { reason: 'sections_missing' } });
    // "Findings" only as a phrase inside a sentence is not a heading.
    const a2 = assignmentOf(w, 'a', 2);
    const f2 = deliverDoc(w, a2, { text: docText(a2.assignmentId, a2.evidenceIds).replace('## Sources', 'Sources are listed in the findings below') });
    expect(await verifyBase(w, { t: 'a', a: a2, fileId: f2, expectedSections: SECTIONS })).toMatchObject({ status: 'rejected', reason: 'sections_missing' });
  });

  it('rejects a document without its marker', async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a, { text: docText('W-999-Z9', a.evidenceIds) });
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'rejected', reason: 'marker_missing' });
  });

  it('rejects absent evidence IDs, including an ID only present as a prefix of a longer one', async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1, ['EV-a1', 'EV-a2']);
    const missing = deliverDoc(w, a, { text: docText(a.assignmentId, ['EV-a1']) });
    expect(await verifyBase(w, { t: 'a', a, fileId: missing })).toMatchObject({ status: 'rejected', reason: 'evidence_missing' });
    const a2 = assignmentOf(w, 'a', 2, ['EV-1']);
    const prefixed = deliverDoc(w, a2, { text: docText(a2.assignmentId, ['EV-10', 'XEV-1']) });
    expect(await verifyBase(w, { t: 'a', a: a2, fileId: prefixed })).toMatchObject({ status: 'rejected', reason: 'evidence_missing' });
    expect(await verifyHub(w, { t: 'a', a: a2, fileId: prefixed })).toMatchObject({ verified: false, check: { reason: 'evidence_missing' } });
  });

  it('a duplicated evidence ID still needs exactly one register row, and two receipts claiming one evidence ID never both pass the gate', async () => {
    const w = await gateWorld();
    const r1 = await verifiedReceipt(w, 'a', 1, ['EV-x1', 'EV-x1']);
    const gate1 = (values: string[][]) => evaluateRegisterGate({ projectId: 'prj-a', waveId: WAVE, receipts: [r1], register: { values }, requireContentVerification: true });
    expect(gate1([HEADER, ...rowsOf([r1]).slice(0, 1)]).open).toBe(true);
    expect(gate1([HEADER, ...rowsOf([r1])]).problems.map((p) => p.kind)).toContain('duplicate');
    const r2 = await verifiedReceipt(w, 'a', 2, ['EV-x1']);
    const both = evaluateRegisterGate({ projectId: 'prj-a', waveId: WAVE, receipts: [r1, r2], register: { values: [HEADER, ...rowsOf([r1]).slice(0, 1)] }, requireContentVerification: true });
    expect(both.open).toBe(false);
    expect(both.problems.map((p) => p.kind)).toContain('conflict');
  });
});

describe('receipt faults: duplicates (#37)', () => {
  it('one file claimed by two assignments of the same project: base and hub reject the second', async () => {
    const w = await gateWorld();
    const r1 = await verifiedReceipt(w, 'a', 1);
    const a2 = assignmentOf(w, 'a', 2, r1.evidenceIds);
    expect(await verifyBase(w, { t: 'a', a: { ...a2, expectedFile: r1.name }, fileId: r1.fileId, receipts: [r1] })).toMatchObject({ status: 'rejected', reason: 'duplicate' });
    w.hub.ledger.record('prj-a', r1);
    const hub = await verifyHub(w, { t: 'a', a: a2, fileId: r1.fileId });
    expect(hub).toMatchObject({ verified: false, check: { status: 'rejected', reason: 'duplicate' } });
    // The loop's claimed-files list alone is enough.
    const w2 = await gateWorld();
    const a = assignmentOf(w2, 'a', 1);
    const f = deliverDoc(w2, a);
    expect(await verifyHub(w2, { t: 'a', a, fileId: f, claimedFileIds: [f] })).toMatchObject({ verified: false, check: { reason: 'duplicate' } });
  });

  it('one file across projects: reported to both, and a wave-gate duplicate_file', async () => {
    const w = await gateWorld();
    const ra = await verifiedReceipt(w, 'a', 1, ['EV-shared']);
    w.hub.ledger.record('prj-a', ra);
    const rb = { ...ra, projectId: 'prj-b', assignmentId: 'W-001-B1' };
    w.hub.ledger.load('prj-b', [rb]);
    const [va, vb] = [await w.hub.verifier('prj-a'), await w.hub.verifier('prj-b')];
    expect(va.crossProjectDuplicates().map((d) => d.kind).sort()).toEqual(['evidence_id', 'file']);
    expect(vb.crossProjectDuplicates().map((d) => d.kind).sort()).toEqual(['evidence_id', 'file']);
    expect(va.waveContext().otherClaimedFiles).toContain(ra.fileId);
    const g = waveGate(w, ra, { otherClaimedFiles: va.waveContext().otherClaimedFiles });
    expect(g.ok).toBe(false);
    expect(g.gaps.map((x) => x.reason)).toEqual(['duplicate_file']);
  });

  it('identical text delivered as two files of one project is a duplicate_content gap', async () => {
    const w = await gateWorld();
    const r1 = await verifiedReceipt(w, 'a', 1);
    const g = waveGate(w, { ...r1, fileId: 'SyntheticGateOtherFile0000' }, { projectDeliveries: [{ assignmentId: 'W-001-A9', fileId: r1.fileId, textFingerprint: r1.textFingerprint! }] });
    expect(g.gaps.map((x) => x.reason)).toEqual(['duplicate_content']);
  });
});

describe('receipt faults: replaced after the receipt (#37)', () => {
  it('a new revision with different text is "changed"; one with identical text stays valid', async () => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    const v = await w.hub.verifier('prj-a');
    const original = await w.drive.readText({ id: r.fileId });
    w.drive.edit(r.fileId, original, DELIVERED + 5_000);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'valid' });
    expect((await v.recheckReceipt(r)).valid).toBe(true);
    w.drive.edit(r.fileId, `${original}\nAppended later.`, DELIVERED + 6_000);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'changed' });
    expect(await v.recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'changed' } });
    // A metadata-only receipt cannot prove identical content: any new revision is "changed".
    expect(await recheckReceipt({ ...r, contentFingerprint: undefined as never, content: 'metadata_only' }, w.ports.a)).toMatchObject({ status: 'changed' });
  });

  it('a replacement file (old one trashed, new one with the same name) does not satisfy the old receipt', async () => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    w.drive.trash(r.fileId);
    deliverDoc(w, assignmentOf(w, 'a', 1));
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'trashed' });
  });
});

describe('receipt faults: inaccessible mapping (#37)', () => {
  const setup = async () => {
    const w = await gateWorld();
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a);
    return { w, a, fileId };
  };

  it.each([
    ['auth', 'auth'],
    ['403', 'denied'],
  ] as const)('a %s failure on the reported file is inaccessible/%s, never verified', async (failure, reason) => {
    const { w, a, fileId } = await setup();
    w.drive.failures.set(fileId, failure);
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'inaccessible', reason });
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, check: { status: 'inaccessible', reason } });
  });

  it('a 404 on the reported file falls back to the folder search; a 404 on the folder is inaccessible/not_found', async () => {
    const { w, a } = await setup();
    const ghost = 'SyntheticGateGhost0000';
    // The real document is in the folder: found by name, with a note.
    const c = await verifyBase(w, { t: 'a', a, fileId: ghost });
    expect(c.status).toBe('verified');
    const w2 = await gateWorld();
    const a2 = assignmentOf(w2, 'a', 1);
    w2.drive.failures.set(GID.rootA, '404');
    expect(await verifyBase(w2, { t: 'a', a: a2 })).toMatchObject({ status: 'inaccessible', reason: 'not_found' });
  });

  it('a network failure is inaccessible/error', async () => {
    const { w, a, fileId } = await setup();
    w.ports.a.networkFailures.add(fileId);
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'inaccessible', reason: 'error' });
  });

  it('a text read failure after metadata passes is inaccessible', async () => {
    const { w, a, fileId } = await setup();
    w.drive.failures.set(`text:${fileId}`, '403');
    expect(await verifyBase(w, { t: 'a', a, fileId })).toMatchObject({ status: 'inaccessible', reason: 'denied' });
  });

  it.each([
    ['auth', 'auth'],
    ['403', 'denied'],
    ['404', 'not_found'],
    ['network', 'error'],
  ] as const)('recheck maps a %s failure to inaccessible/%s', async (failure, reason) => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    if (failure === 'network') w.ports.a.networkFailures.add(r.fileId);
    else w.drive.failures.set(r.fileId, failure);
    expect(await recheckReceipt(r, w.ports.a)).toMatchObject({ status: 'inaccessible', reason });
    expect(await (await w.hub.verifier('prj-a')).recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'inaccessible', reason } });
  });

  it('a bound account mismatch is inaccessible/auth before any Drive read', async () => {
    const w = await gateWorld({ profiles: { a: { accountId: 'synthetic-account-a' } } });
    w.account.a = 'synthetic-account-other';
    const a = assignmentOf(w, 'a', 1);
    const fileId = deliverDoc(w, a);
    expect(await verifyHub(w, { t: 'a', a, fileId })).toMatchObject({ verified: false, check: { status: 'inaccessible', reason: 'auth' }, scope: { status: 'account_mismatch' } });
    expect(w.ports.a.calls).toEqual([]);
  });
});

describe('receipt faults: project boundary and withdrawal (#37)', () => {
  it("project A's receipt presented to project B is never rechecked, recorded, admitted or passed", async () => {
    const w = await gateWorld();
    const ra = await verifiedReceipt(w, 'a', 1);
    const vb = await w.hub.verifier('prj-b');
    const before = w.ports.b.calls.length;
    expect(await vb.recheckReceipt(ra)).toMatchObject({ valid: false, scope: { status: 'cross_project', otherProjectIds: ['prj-a'] } });
    expect(await vb.recheckReceipt({ ...ra, projectId: 'prj-b' })).toMatchObject({ valid: false, scope: { status: 'cross_project' } });
    expect(w.ports.b.calls.length).toBe(before);
    expect(() => w.hub.ledger.record('prj-b', ra)).toThrow(ProjectScopeError);
    expect(() => w.hub.ledger.load('prj-b', [ra])).toThrow(ProjectScopeError);
    expect(vb.admit({ waveId: WAVE, requiredAssignmentIds: [ra.assignmentId], gate: { open: true, problems: [], snapshot: [] } }).ok).toBe(false);
    expect(waveGate(w, ra, { projectId: 'prj-b' }).gaps.map((g) => g.reason)).toContain('mismatched_receipt');
  });

  it('a withdrawn receipt re-seeded by load or record is ignored, refused by recheck without a read, closes the gate and is not admitted', async () => {
    const w = await gateWorld();
    const r = await verifiedReceipt(w, 'a', 1);
    w.hub.ledger.load('prj-a', [r]);
    const v = await w.hub.verifier('prj-a');
    expect(await w.hub.withdraw(receiptId(r))).toBe(true);
    w.hub.ledger.load('prj-a', [r]);
    w.hub.ledger.record('prj-a', r);
    expect(w.hub.ledger.receipts('prj-a')).toEqual([]);
    const before = w.ports.a.calls.length;
    expect(await v.recheckReceipt(r)).toMatchObject({ valid: false, check: { status: 'inaccessible' } });
    expect(w.ports.a.calls.length).toBe(before);
    w.sheets.a.values = [HEADER, ...rowsOf([r])];
    const gate = await v.runRegisterGate({ waveId: WAVE, receipts: [r], requiredAssignmentIds: [r.assignmentId], requireContentVerification: true });
    expect(gate.open).toBe(false);
    expect(gate.problems.map((p) => p.kind)).toContain('unverified_receipt');
    const adm = v.admit({ waveId: WAVE, requiredAssignmentIds: [r.assignmentId], gate });
    expect(nextAllowed(gate, adm)).toBe(false);
    // A fresh verification of the assignment is a new receipt (new verification time) and counts.
    const again = await verifyHub(w, { t: 'a', a: assignmentOf(w, 'a', 1), fileId: r.fileId, now: DELIVERED + 2_000 });
    expect(again.verified).toBe(true);
    expect(w.hub.ledger.receipts('prj-a').map(receiptId)).toEqual([receiptId(again.receipt!)]);
  });
});

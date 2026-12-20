/**
 * Project-scoped verification (Session 03, part of #5; #37/#38/#42 consumers).
 * Synthetic IDs and fake read-only ports only: nothing here talks to Google.
 * These results are mock results, not live certification.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { baselineFolder, evaluateWaveDeliveries, type DeliveryReceipt, type DriveReadPort, type FolderBaseline } from '../../src/research/orchestration/deliveryReceipt';
import { parseDeliveryReport } from '../../src/research/orchestration/assignmentProtocol';
import type { RegistryProject } from '../../src/research/orchestration/registry';
import { checkProjectIsolation, defaultProfile, effectiveRegisterRange, normalizeProfile, validateProfile, type ProfileInput, type ProjectVerificationProfile, type ScopeEntry } from '../../src/research/verification/projectProfile';
import { createReceiptLedger, createVerificationHub, ProjectQueue, ProjectScopeError, redactIds, type ProjectPorts } from '../../src/research/verification/projectScope';
import { FILE_INDEX_KEY, FileIndexStore, PROFILE_STORE_KEY, VerificationProfileStore } from '../../src/research/verification/profileStore';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { fixtureProject, T0 } from '../orchestrationFixtures';
import { CANARY_ID, j } from '../privacyCanaries';

const DISPATCH = T0 + 60 * 60_000;
const LATER = DISPATCH + 30 * 60_000;
const WAVE = 'W-001';

const ID = {
  rootA: 'SyntheticRootA0000',
  rootB: 'SyntheticRootB0000',
  rootC: 'SyntheticRootC0000',
  subA: 'SyntheticSubmitA0000',
  subB: 'SyntheticSubmitB0000',
  subC: 'SyntheticSubmitC0000',
  libA: 'SyntheticLibraryA0000',
  stray: 'SyntheticStrayFolder0000',
  sheetA: 'SyntheticSheetA0000',
  sheetB: 'SyntheticSheetB0000',
  sheetC: 'SyntheticSheetC0000',
};

type Tag = 'a' | 'b' | 'c';
const TAGS: Tag[] = ['a', 'b', 'c'];
const up = (t: Tag) => t.toUpperCase() as 'A' | 'B' | 'C';

function project(tag: Tag, drive: Partial<RegistryProject['drive']> = {}): RegistryProject {
  const p = fixtureProject({ id: `prj-${tag}`, tag, perplexity: 2, gemini: 0 });
  return { ...p, drive: { folderId: ID[`root${up(tag)}`], registerSpreadsheetId: ID[`sheet${up(tag)}`], registerRange: 'Register!A1:H', libraryFolderIds: tag === 'a' ? [ID.libA] : [], ...drive } };
}

const agentOf = (p: RegistryProject, i = 0) => p.researchers[i]!.id;

function profileFor(p: RegistryProject, over: Partial<ProfileInput> = {}): ProjectVerificationProfile {
  const tag = p.id.slice(-1) as Tag;
  return normalizeProfile({ projectId: p.id, accountId: `synthetic-account-${tag}`, submissionFolders: { [agentOf(p)]: ID[`sub${up(tag)}`] }, ...over }, T0);
}

const body = (assignmentId: string, evidence: readonly string[]) =>
  [`Assignment ${assignmentId}`, '## Findings', 'Synthetic paragraph about fictional research. '.repeat(6), `Evidence: ${evidence.join(', ')}.`].join('\n');

const report = (assignmentId: string, agentId: string, fileId: string, evidence: readonly string[]) =>
  parseDeliveryReport(`Done.\n\`\`\`json\n${JSON.stringify({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id: agentId, wave_id: WAVE, file_id: fileId, status: 'published', evidence_ids: evidence })}\n\`\`\``, assignmentId);

/** A read-only port over the shared fake Drive with controllable latency and a call log per project. */
class LatencyPort implements DriveReadPort {
  readonly calls: string[] = [];
  delay = 0;
  constructor(
    private readonly drive: FakeDrive,
    private readonly tag: string,
    private readonly log: string[],
  ) {}
  private async wait(op: string) {
    this.calls.push(op);
    this.log.push(`${this.tag}:start:${op}`);
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    this.log.push(`${this.tag}:end:${op}`);
  }
  async fileMeta(id: string): Promise<DriveFileMeta> {
    await this.wait(`fileMeta:${id}`);
    return this.drive.fileMeta(id);
  }
  async listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> {
    await this.wait(`listFolder:${folderId}`);
    return this.drive.listFolder(folderId, modifiedAfter);
  }
  async readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string> {
    await this.wait(`readText:${file.id}`);
    return this.drive.readText(file);
  }
}

interface World {
  drive: FakeDrive;
  projects: Record<Tag, RegistryProject>;
  profiles: Record<Tag, ProjectVerificationProfile>;
  ports: Record<Tag, LatencyPort>;
  sheets: Record<Tag, FakeSheet>;
  log: string[];
  account: Record<Tag, string | undefined>;
  baselines: Record<Tag, FolderBaseline>;
  hub: ReturnType<typeof createVerificationHub>;
  entries: () => ScopeEntry[];
}

async function world(over: { profiles?: Partial<Record<Tag, Partial<ProfileInput>>>; drive?: Partial<Record<Tag, Partial<RegistryProject['drive']>>> } = {}): Promise<World> {
  const drive = new FakeDrive(T0);
  for (const t of TAGS) {
    drive.folder(ID[`root${up(t)}`]);
    drive.folder(ID[`sub${up(t)}`], ID[`root${up(t)}`]);
  }
  drive.folder(ID.libA);
  drive.folder(ID.stray);
  const log: string[] = [];
  const projects = Object.fromEntries(TAGS.map((t) => [t, project(t, over.drive?.[t])])) as Record<Tag, RegistryProject>;
  const profiles = Object.fromEntries(TAGS.map((t) => [t, profileFor(projects[t], over.profiles?.[t])])) as Record<Tag, ProjectVerificationProfile>;
  const ports = Object.fromEntries(TAGS.map((t) => [t, new LatencyPort(drive, t, log)])) as Record<Tag, LatencyPort>;
  const sheets = Object.fromEntries(TAGS.map((t) => [t, new FakeSheet()])) as Record<Tag, FakeSheet>;
  const account: Record<Tag, string | undefined> = { a: 'synthetic-account-a', b: 'synthetic-account-b', c: 'synthetic-account-c' };
  const baselines = {} as Record<Tag, FolderBaseline>;
  for (const t of TAGS) {
    const b = await baselineFolder(drive, [ID[`sub${up(t)}`]], T0);
    if (!b.ok) throw new Error('baseline failed');
    baselines[t] = b.baseline;
  }
  drive.now = LATER;
  const entries = () => TAGS.map((t) => ({ project: projects[t], profile: profiles[t] }));
  const byId = (id: string) => id.slice(-1) as Tag;
  const hub = createVerificationHub({
    entries,
    portsFor: (id): ProjectPorts => ({ drive: ports[byId(id)], sheets: sheets[byId(id)] }),
    currentAccountId: (id) => account[byId(id)],
    now: () => LATER + 60_000,
  });
  return { drive, projects, profiles, ports, sheets, log, account, baselines, hub, entries };
}

function assignment(w: World, t: Tag, n: number, evidence: string[] = [`EV-${t}${n}`]) {
  const p = w.projects[t];
  return { assignmentId: `W-001-${up(t)}${n}`, agentId: agentOf(p), expectedFile: `W-001-${up(t)}${n}-Report`, driveFolderId: ID[`sub${up(t)}`], evidenceIds: evidence };
}

function deliver(w: World, t: Tag, n: number, opts: { folder?: string; evidence?: string[]; id?: string } = {}) {
  const a = assignment(w, t, n, opts.evidence);
  const fileId = w.drive.doc(a.expectedFile, opts.folder ?? a.driveFolderId, body(a.assignmentId, a.evidenceIds), opts.id ? { id: opts.id } : {});
  return { a, fileId };
}

const input = (w: World, t: Tag, a: ReturnType<typeof assignment>, fileId?: string) => ({
  waveId: WAVE,
  assignment: a,
  dispatchedAt: DISPATCH,
  baseline: w.baselines[t],
  now: () => LATER + 60_000,
  ...(fileId && { report: report(a.assignmentId, a.agentId, fileId, a.evidenceIds) }),
});

const registerValues = (receipts: readonly DeliveryReceipt[], extra: string[][] = []) => [
  ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'],
  ...receipts.flatMap((r) => r.evidenceIds.map((e) => [e, r.assignmentId, r.waveId, r.fileId, 'integrated', new Date(LATER + 120_000).toISOString()])),
  ...extra,
];

afterEach(() => vi.restoreAllMocks());

describe('project-scoped verification: simultaneous requests across three projects', () => {
  it('verifies correct deliveries of three projects at once and keeps each receipt in its own project', async () => {
    const w = await world();
    const d = TAGS.map((t) => ({ t, ...deliver(w, t, 1) }));
    const verifiers = await Promise.all(TAGS.map((t) => w.hub.verifier(`prj-${t}`)));
    const results = await Promise.all(d.map(({ t, a, fileId }, i) => verifiers[i]!.verifyDelivery(input(w, t, a, fileId))));
    for (const [i, r] of results.entries()) {
      expect(r.verified).toBe(true);
      expect(r.scope.status).toBe('in_scope');
      expect(r.projectId).toBe(`prj-${TAGS[i]}`);
      expect(r.receipt).toMatchObject({ projectId: `prj-${TAGS[i]}`, fileId: d[i]!.fileId });
      expect(r.crossProjectDuplicates).toEqual([]);
    }
    for (const [i, v] of verifiers.entries()) expect(v.receipts().map((r) => r.fileId)).toEqual([d[i]!.fileId]);
    // Each project's Drive port only touched its own files and folders.
    for (const t of TAGS) for (const c of w.ports[t].calls) expect(c).toMatch(new RegExp(`${ID[`sub${up(t)}`]}|${d.find((x) => x.t === t)!.fileId}|${ID[`root${up(t)}`]}`));
  });

  it('flags a file placed in another project folder as cross_project, keeps Session 02 wrong_folder, and records nothing', async () => {
    const w = await world();
    const placedInB = deliver(w, 'a', 1, { folder: ID.subB });
    const ok = deliver(w, 'b', 1);
    const okC = deliver(w, 'c', 1);
    const [va, vb, vc] = await Promise.all(TAGS.map((t) => w.hub.verifier(`prj-${t}`)));
    const [ra, rb, rc] = await Promise.all([va!.verifyDelivery(input(w, 'a', placedInB.a, placedInB.fileId)), vb!.verifyDelivery(input(w, 'b', ok.a, ok.fileId)), vc!.verifyDelivery(input(w, 'c', okC.a, okC.fileId))]);
    expect(ra.check).toMatchObject({ status: 'rejected', reason: 'wrong_folder' });
    expect(ra.scope).toMatchObject({ status: 'cross_project', otherProjectIds: ['prj-b'] });
    expect(ra.verified).toBe(false);
    expect(va!.receipts()).toEqual([]);
    expect(rb.verified && rc.verified).toBe(true);
    // B's own verification is unaffected by A's misplaced file (different name/assignment).
    expect(vb!.receipts()).toHaveLength(1);
  });

  it('keeps a file outside every project as Session 02 wrong_folder (outside_project) so the owner can move it and recheck', async () => {
    const w = await world();
    const stray = deliver(w, 'a', 1, { folder: ID.stray });
    const va = await w.hub.verifier('prj-a');
    const r = await va.verifyDelivery(input(w, 'a', stray.a, stray.fileId));
    expect(r.check).toMatchObject({ status: 'rejected', reason: 'wrong_folder' });
    expect(r.scope.status).toBe('outside_project');
    expect(r.verified).toBe(false);
    // The owner moves it; the next request verifies it.
    w.drive.move(stray.fileId, ID.subA);
    const again = await va.verifyDelivery(input(w, 'a', stray.a, stray.fileId));
    expect(again.verified).toBe(true);
  });

  it('reports a missing file as missing in its own project only', async () => {
    const w = await world();
    const okB = deliver(w, 'b', 1);
    const [va, vb] = await Promise.all([w.hub.verifier('prj-a'), w.hub.verifier('prj-b')]);
    const [ra, rb] = await Promise.all([va.verifyDelivery(input(w, 'a', assignment(w, 'a', 1))), vb.verifyDelivery(input(w, 'b', okB.a))]);
    expect(ra.check).toMatchObject({ status: 'missing', reason: 'no_file' });
    expect(ra.scope.status).toBe('unclassified');
    expect(rb.verified).toBe(true);
  });

  it('refuses an assignment that names another project folder without listing it', async () => {
    const w = await world();
    const a = { ...assignment(w, 'a', 1), driveFolderId: ID.subB };
    const va = await w.hub.verifier('prj-a');
    const r = await va.verifyDelivery(input(w, 'a', a));
    expect(r.check).toMatchObject({ status: 'rejected', reason: 'unauthorized_folder' });
    expect(r.scope).toMatchObject({ status: 'cross_project', otherProjectIds: ['prj-b'] });
    expect(w.ports.a.calls).toEqual([]);
  });

  it("refuses another researcher's submission folder of the same project as researcher_folder_mismatch", async () => {
    const w = await world({ profiles: { a: { submissionFolders: {} } } });
    const p = w.projects.a;
    w.profiles.a = profileFor(p, { submissionFolders: { [agentOf(p, 0)]: ID.subA, [agentOf(p, 1)]: 'SyntheticSubmitA20000' } });
    w.drive.folder('SyntheticSubmitA20000', ID.rootA);
    const a = { ...assignment(w, 'a', 1), agentId: agentOf(p, 1) };
    const va = await w.hub.verifier('prj-a');
    const r = await va.verifyDelivery(input(w, 'a', a));
    expect(r.check).toMatchObject({ status: 'rejected', reason: 'unauthorized_folder' });
    expect(r.scope.status).toBe('researcher_folder_mismatch');
  });

  it('detects duplicate research identifiers within a project (Session 02) and across projects (reported to both)', async () => {
    const w = await world();
    const a1 = deliver(w, 'a', 1, { evidence: ['EV-shared', 'EV-a1'] });
    const c1 = deliver(w, 'c', 1, { evidence: ['EV-shared'] });
    const [va, vc] = await Promise.all([w.hub.verifier('prj-a'), w.hub.verifier('prj-c')]);
    const [ra, rc] = await Promise.all([va.verifyDelivery(input(w, 'a', a1.a, a1.fileId)), vc.verifyDelivery(input(w, 'c', c1.a, c1.fileId))]);
    expect(ra.verified && rc.verified).toBe(true);
    const dupA = va.crossProjectDuplicates();
    const dupC = vc.crossProjectDuplicates();
    expect(dupA).toEqual([expect.objectContaining({ kind: 'evidence_id', evidenceId: 'EV-shared', otherProjectId: 'prj-c', assignmentId: 'W-001-A1', otherAssignmentId: 'W-001-C1' })]);
    expect(dupC).toEqual([expect.objectContaining({ kind: 'evidence_id', evidenceId: 'EV-shared', otherProjectId: 'prj-a' })]);
    expect(va.waveContext().otherClaimedFiles).toContain(c1.fileId);

    // Within a project: the same file reported for a second assignment is Session 02's duplicate.
    const a2 = assignment(w, 'a', 2, ['EV-a1']);
    const r2 = await va.verifyDelivery({ ...input(w, 'a', a2), report: report(a2.assignmentId, a2.agentId, a1.fileId, a2.evidenceIds) });
    expect(r2.check).toMatchObject({ status: 'rejected', reason: 'duplicate' });
    expect(r2.verified).toBe(false);
  });

  it('feeds evaluateWaveDeliveries: a file already proving another project is a duplicate_file gap', async () => {
    const w = await world();
    const a1 = deliver(w, 'a', 1);
    const va = await w.hub.verifier('prj-a');
    const r = await va.verifyDelivery(input(w, 'a', a1.a, a1.fileId));
    // Simulate project B holding the same file (e.g. a stored legacy receipt).
    w.hub.ledger.load('prj-b', [{ ...r.receipt!, projectId: 'prj-b', assignmentId: 'W-001-B9' }]);
    const ctx = va.waveContext();
    const gate = evaluateWaveDeliveries({
      projectId: 'prj-a',
      waveId: WAVE,
      roster: { agents: [{ agentId: a1.a.agentId, required: true }] },
      assignments: [{ assignmentId: a1.a.assignmentId, agentId: a1.a.agentId, required: true, driveFolderId: ID.subA, receipt: r.receipt! }],
      otherClaimedFiles: ctx.otherClaimedFiles,
      policy: ctx.policy,
    });
    expect(gate.gaps.map((g) => g.reason)).toEqual(['duplicate_file']);
    expect(va.crossProjectDuplicates()[0]).toMatchObject({ kind: 'file', otherProjectId: 'prj-b' });
  });

  it('refuses requests under the wrong or an unknown Google account before any read', async () => {
    const w = await world();
    const a1 = deliver(w, 'a', 1);
    const b1 = deliver(w, 'b', 1);
    w.account.a = 'synthetic-account-b';
    w.account.b = undefined;
    const [va, vb, vc] = await Promise.all(TAGS.map((t) => w.hub.verifier(`prj-${t}`)));
    const c1 = deliver(w, 'c', 1);
    const [ra, rb, rc] = await Promise.all([va!.verifyDelivery(input(w, 'a', a1.a, a1.fileId)), vb!.verifyDelivery(input(w, 'b', b1.a, b1.fileId)), vc!.verifyDelivery(input(w, 'c', c1.a, c1.fileId))]);
    for (const r of [ra, rb]) {
      expect(r.check).toMatchObject({ status: 'inaccessible', reason: 'auth' });
      expect(r.scope.status).toBe('account_mismatch');
      expect(r.check.status === 'inaccessible' && r.check.message).not.toMatch(/synthetic-account/);
    }
    expect(w.ports.a.calls).toEqual([]);
    expect(w.ports.b.calls).toEqual([]);
    expect(rc.verified).toBe(true);
    const gate = await va!.runRegisterGate({ waveId: WAVE, receipts: [], requireContentVerification: true });
    expect(gate).toMatchObject({ open: false, scope: { status: 'account_mismatch' } });
    expect(w.sheets.a.calls).toEqual([]);
  });

  it('accountOk() reports the account binding without any read, and deliveryPolicy() returns a copy', async () => {
    const w = await world({ profiles: { a: { deliveryPolicy: { minChars: 50_000 } } } });
    const [va, vb, vc] = await Promise.all(TAGS.map((t) => w.hub.verifier(`prj-${t}`)));
    expect(await va!.accountOk()).toEqual({ ok: true });
    w.account.a = 'synthetic-account-b';
    w.account.b = undefined;
    const [ra, rb] = [await va!.accountOk(), await vb!.accountOk()];
    for (const r of [ra, rb]) {
      expect(r).toEqual({ ok: false, code: 'account_mismatch', message: expect.any(String) });
      expect(JSON.stringify(r)).not.toMatch(/synthetic-account/);
    }
    expect(await vc!.accountOk()).toEqual({ ok: true });
    expect([...w.ports.a.calls, ...w.ports.b.calls, ...w.sheets.a.calls, ...w.sheets.b.calls]).toEqual([]);

    const policy = va!.deliveryPolicy();
    expect(policy.minChars).toBe(50_000);
    policy.minChars = 1;
    expect(va!.deliveryPolicy().minChars).toBe(50_000);
    expect(vb!.deliveryPolicy().minChars).toBe(w.profiles.b.deliveryPolicy.minChars);
  });

  it('never rechecks or admits a receipt of another project', async () => {
    const w = await world();
    const a1 = deliver(w, 'a', 1);
    const [va, vb] = await Promise.all([w.hub.verifier('prj-a'), w.hub.verifier('prj-b')]);
    const receipt = (await va.verifyDelivery(input(w, 'a', a1.a, a1.fileId))).receipt!;
    const callsBefore = w.ports.b.calls.length;
    const rb = await vb.recheckReceipt(receipt);
    expect(rb).toMatchObject({ valid: false, scope: { status: 'cross_project', otherProjectIds: ['prj-a'] }, check: { status: 'inaccessible', reason: 'denied' } });
    // Relabelled as B's: its folder is A's, still refused.
    const forged = await vb.recheckReceipt({ ...receipt, projectId: 'prj-b' });
    expect(forged.scope).toMatchObject({ status: 'cross_project', otherProjectIds: ['prj-a'] });
    expect(w.ports.b.calls.length).toBe(callsBefore);
    expect(() => w.hub.ledger.record('prj-b', receipt)).toThrow(ProjectScopeError);
    expect(vb.admit({ waveId: WAVE, requiredAssignmentIds: [a1.a.assignmentId], gate: { open: true, problems: [], snapshot: [] } }).held.map((h) => h.reason)).toEqual(['no_receipt']);
    expect((await va.recheckReceipt(receipt)).valid).toBe(true);
  });

  it('runs each register gate against its own spreadsheet and worksheet only, in parallel', async () => {
    const w = await world({ profiles: { b: { registerWorksheet: 'Register' } } });
    const d = TAGS.map((t) => ({ t, ...deliver(w, t, 1) }));
    const verifiers = await Promise.all(TAGS.map((t) => w.hub.verifier(`prj-${t}`)));
    const receipts = await Promise.all(d.map(({ t, a, fileId }, i) => verifiers[i]!.verifyDelivery(input(w, t, a, fileId)).then((r) => r.receipt!)));
    for (const [i, t] of TAGS.entries()) w.sheets[t].values = registerValues([receipts[i]!]);
    const gates = await Promise.all(verifiers.map((v, i) => v.runRegisterGate({ waveId: WAVE, receipts: [receipts[i]!], requireContentVerification: true })));
    for (const [i, g] of gates.entries()) {
      expect(g.problems).toEqual([]);
      expect(g).toMatchObject({ open: true, projectId: `prj-${TAGS[i]}`, scope: { status: 'in_scope' } });
    }
    expect(w.sheets.a.calls).toEqual([`getValues:${ID.sheetA}:Register!A1:H`]);
    expect(w.sheets.b.calls).toEqual([`getValues:${ID.sheetB}:Register!A1:H`]);
    // Admission with the open gate.
    const adm = verifiers[0]!.admit({ waveId: WAVE, requiredAssignmentIds: [d[0]!.a.assignmentId], gate: gates[0]! });
    expect(adm).toMatchObject({ ok: true, held: [] });
    expect(adm.admitted).toHaveLength(1);
  });

  it("refuses to read a register another project uses, and a project's gate reports another project's receipt", async () => {
    const w = await world({ drive: { b: { registerSpreadsheetId: ID.sheetA } } });
    const vb = await w.hub.verifier('prj-b');
    const gate = await vb.runRegisterGate({ waveId: WAVE, receipts: [], requireContentVerification: true });
    expect(gate).toMatchObject({ open: false, scope: { status: 'cross_project', otherProjectIds: ['prj-a'] } });
    expect(gate.problems[0]!.message).not.toContain(ID.sheetA);
    expect(w.sheets.b.calls).toEqual([]);

    // Shared deliberately through a project_id column: read, and rows without project_id close the gate.
    w.profiles.a = profileFor(w.projects.a, { registerSharing: 'project_id_column' });
    w.profiles.b = profileFor(w.projects.b, { registerSharing: 'project_id_column' });
    const vb2 = await w.hub.verifier('prj-b');
    w.sheets.b.values = [['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at', 'project_id'], ['EV-x', 'W-000-A1', 'W-000', 'SyntheticFile0000', 'integrated', '2026-12-01T00:00:00Z', '']];
    const shared = await vb2.runRegisterGate({ waveId: WAVE, receipts: [], requireContentVerification: true });
    expect(shared.open).toBe(false);
    expect(shared.problems.map((p) => p.message)).toEqual([expect.stringMatching(/no project_id/)]);

    // A receipt of another project is not reconciled by this gate (Session 02's check).
    const a1 = deliver(w, 'a', 1);
    const ra = (await (await w.hub.verifier('prj-a')).verifyDelivery(input(w, 'a', a1.a, a1.fileId))).receipt!;
    const crossed = await vb2.runRegisterGate({ waveId: WAVE, receipts: [ra], requireContentVerification: true, recheckInDrive: false });
    expect(crossed.open).toBe(false);
    expect(crossed.problems.some((p) => p.kind === 'unverified_receipt')).toBe(true);
  });

  it('serialises requests within a project and runs projects in parallel', async () => {
    const w = await world();
    for (const t of TAGS) w.ports[t].delay = 5;
    const jobs = TAGS.flatMap((t) => [1, 2].map((n) => ({ t, ...deliver(w, t, n) })));
    const verifiers = Object.fromEntries(await Promise.all(TAGS.map(async (t) => [t, await w.hub.verifier(`prj-${t}`)] as const)));
    const results = await Promise.all(jobs.map(({ t, a, fileId }) => verifiers[t]!.verifyDelivery(input(w, t, a, fileId))));
    expect(results.every((r) => r.verified)).toBe(true);
    // Within a project: request 2's first read starts after request 1's last read ended.
    for (const t of TAGS) {
      const mine = w.log.filter((e) => e.startsWith(`${t}:`));
      const firstOf2 = mine.findIndex((e) => e.includes(jobs.find((x) => x.t === t && x.a.assignmentId.endsWith('2'))!.fileId) && e.includes(':start:'));
      const lastOf1 = mine.map((e, i) => (e.includes(jobs.find((x) => x.t === t && x.a.assignmentId.endsWith('1'))!.fileId) && e.includes(':end:') ? i : -1)).reduce((m, i) => Math.max(m, i), -1);
      expect(lastOf1).toBeGreaterThan(-1);
      expect(firstOf2).toBeGreaterThan(lastOf1);
      let inFlight = 0;
      for (const e of mine) {
        inFlight += e.includes(':start:') ? 1 : -1;
        expect(inFlight).toBeLessThanOrEqual(1);
      }
    }
    // Across projects: reads overlap.
    let inFlight = 0;
    let max = 0;
    for (const e of w.log) {
      inFlight += e.includes(':start:') ? 1 : -1;
      max = Math.max(max, inFlight);
    }
    expect(max).toBeGreaterThan(1);
  });

  it("a slow project does not stall the others, and a full queue refuses as busy", async () => {
    const w = await world();
    w.ports.a.delay = 60;
    const a1 = deliver(w, 'a', 1);
    const b1 = deliver(w, 'b', 1);
    const [va, vb] = await Promise.all([w.hub.verifier('prj-a'), w.hub.verifier('prj-b')]);
    let aDone = false;
    const pa = va.verifyDelivery(input(w, 'a', a1.a, a1.fileId)).then((r) => ((aDone = true), r));
    const rb = await vb.verifyDelivery(input(w, 'b', b1.a, b1.fileId));
    expect(rb.verified).toBe(true);
    expect(aDone).toBe(false);
    expect((await pa).verified).toBe(true);

    const q = new ProjectQueue(1);
    let release!: () => void;
    const first = q.run(() => new Promise<void>((r) => (release = r)));
    await expect(q.run(async () => undefined)).rejects.toMatchObject({ code: 'busy' });
    release();
    await first;
    await expect(q.run(async () => 'ok')).resolves.toBe('ok');
  });

  it('applies the project delivery policy: no subfolders, and a maximum age at recheck', async () => {
    const w = await world({ profiles: { a: { deliveryPolicy: { allowSubfolders: false, maxAgeDays: 1 } } } });
    w.drive.folder('SyntheticNestedA0000', ID.subA);
    const nested = deliver(w, 'a', 1, { folder: 'SyntheticNestedA0000' });
    const flat = deliver(w, 'a', 2);
    const va = await w.hub.verifier('prj-a');
    const rn = await va.verifyDelivery(input(w, 'a', nested.a, nested.fileId));
    expect(rn.check.status).toBe('verified');
    expect(rn.scope.status).toBe('subfolder_not_allowed');
    expect(rn.verified).toBe(false);
    const rf = await va.verifyDelivery(input(w, 'a', flat.a, flat.fileId));
    expect(rf.verified).toBe(true);
    const old = { ...rf.receipt!, revision: { ...rf.receipt!.revision, modifiedTime: new Date(T0 - 3 * 86_400_000).toISOString() } };
    const rc = await va.recheckReceipt(old);
    expect(rc.valid).toBe(false);
    expect(rc.policyProblems).toEqual([expect.stringMatching(/maximum age/)]);
  });
});

describe('checkProjectIsolation', () => {
  const base = () => TAGS.map((t) => ({ project: project(t), profile: profileFor(project(t)) }));
  const codes = (r: ReturnType<typeof checkProjectIsolation>) => r.problems.map((p) => `${p.severity}:${p.code}:${p.projectIds.join('+')}`);

  it('passes a clean three-project configuration', () => {
    expect(checkProjectIsolation(base())).toEqual({ ok: true, problems: [] });
  });

  it('reports shared roots, folders, registers, library overlaps and missing configuration', () => {
    const e = base();
    e[1]!.project = { ...e[1]!.project, drive: { ...e[1]!.project.drive, folderId: ID.rootA } };
    e[2]!.profile = profileFor(e[2]!.project, { submissionFolders: { [agentOf(e[2]!.project)]: ID.subA } });
    e[2]!.project = { ...e[2]!.project, drive: { ...e[2]!.project.drive, registerSpreadsheetId: ID.sheetA, libraryFolderIds: [ID.subA] } };
    const r = checkProjectIsolation([...e, { project: { ...project('a'), id: 'prj-d', drive: { libraryFolderIds: [] } } }]);
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        'error:shared_root:prj-a+prj-b',
        'error:shared_folder:prj-a+prj-c',
        'error:shared_register:prj-a+prj-c',
        'error:library_overlap:prj-a+prj-c',
        'error:missing_root:prj-d',
        'warning:missing_register:prj-d',
      ]),
    );
    for (const p of r.problems) for (const id of Object.values(ID)) expect(p.message).not.toContain(id);
  });

  it('allows a register shared through project_id as a warning, and a shared spreadsheet with separate worksheets', () => {
    const e = base();
    e[1]!.project = { ...e[1]!.project, drive: { ...e[1]!.project.drive, registerSpreadsheetId: ID.sheetA } };
    e[0]!.profile = profileFor(e[0]!.project, { registerSharing: 'project_id_column' });
    e[1]!.profile = profileFor(e[1]!.project, { registerSharing: 'project_id_column' });
    expect(codes(checkProjectIsolation(e))).toEqual(['warning:shared_register:prj-a+prj-b']);
    e[1]!.profile = profileFor(e[1]!.project, { registerWorksheet: 'Register B' });
    e[1]!.project = { ...e[1]!.project, drive: { ...e[1]!.project.drive, registerRange: 'A1:H' } };
    expect(codes(checkProjectIsolation(e))).toEqual(['warning:shared_spreadsheet:prj-a+prj-b']);
  });

  it('finds nested roots and submission folders outside the root when folder parents are known', () => {
    const e = base();
    const parentOf = { [ID.rootB]: ID.subA, [ID.subB]: ID.rootB, [ID.subA]: ID.rootA, [ID.subC]: ID.stray };
    const r = checkProjectIsolation(e, { parentOf });
    expect(codes(r)).toEqual(expect.arrayContaining(['error:nested_root:prj-a+prj-b', 'warning:submission_outside_root:prj-c']));
  });

  it('warns when researchers share a submission folder and validates profiles', () => {
    const p = project('a');
    const prof = profileFor(p, { submissionFolders: { [agentOf(p, 0)]: ID.subA, [agentOf(p, 1)]: ID.subA } });
    expect(codes(checkProjectIsolation([{ project: p, profile: prof }]))).toEqual(['warning:shared_submission_folder:prj-a']);
    expect(validateProfile({ ...prof, submissionFolders: { 'unknown-agent': 'short' } }, p)).toEqual(expect.arrayContaining(['Researcher unknown-agent is not in this project.', expect.stringMatching(/not a Drive folder ID/)]));
    expect(validateProfile({ ...prof, admission: { ...prof.admission, admittedStatuses: ['draft'] } })).toEqual([expect.stringMatching(/Admitted register statuses/)]);
    expect(validateProfile({ ...prof, registerWorksheet: 'Other' }, p)).toEqual([expect.stringMatching(/different sheets/)]);
    expect(validateProfile({ ...prof, deliveryPolicy: { ...prof.deliveryPolicy, maxAgeDays: 0 } })).toEqual([expect.stringMatching(/maxAgeDays/)]);
    expect(validateProfile(defaultProfile('prj-a', T0))).toEqual([]);
  });

  it('maps the register worksheet onto the registry range', () => {
    expect(effectiveRegisterRange({ registerRange: 'A1:H' }, { registerWorksheet: "Owner's tab" })).toBe("'Owner''s tab'!A1:H");
    expect(effectiveRegisterRange({ registerRange: "'Register'!A1:H" }, { registerWorksheet: 'Register' })).toBe("'Register'!A1:H");
    expect(effectiveRegisterRange({ registerRange: 'Other!A1:H' }, { registerWorksheet: 'Register' })).toBeUndefined();
    expect(effectiveRegisterRange({}, { registerWorksheet: 'Register' })).toBe("'Register'!A:Z");
    expect(effectiveRegisterRange({ registerRange: 'Register!A1:H' }, {})).toBe('Register!A1:H');
  });
});

describe('privacy of project-scoped verification', () => {
  it('keeps folder, file, sheet and account IDs out of messages, thrown errors and logs (canary IDs)', async () => {
    const canaryRoot = j(CANARY_ID, 'Root');
    const canarySub = j(CANARY_ID, 'Sub');
    const canarySheet = j(CANARY_ID, 'Sheet');
    const canaryFile = j(CANARY_ID, 'File');
    const canaryAccount = j('acct-', CANARY_ID);
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const w = await world({ drive: { a: { folderId: canaryRoot, registerSpreadsheetId: canarySheet } }, profiles: { a: { accountId: canaryAccount } } });
    w.profiles.a = profileFor(w.projects.a, { accountId: canaryAccount, submissionFolders: { [agentOf(w.projects.a)]: canarySub } });
    w.account.a = canaryAccount;
    w.drive.folder(canaryRoot);
    w.drive.folder(canarySub, canaryRoot);
    const texts: string[] = [];

    // A file in B's folder, with an ID-bearing name.
    const a = { ...assignment(w, 'a', 1), driveFolderId: canarySub };
    w.drive.doc(`${a.expectedFile}`, ID.subB, body(a.assignmentId, a.evidenceIds), { id: canaryFile });
    const va = await w.hub.verifier('prj-a');
    const r = await va.verifyDelivery(input(w, 'a', a, canaryFile));
    expect(r.scope.status).toBe('cross_project');
    texts.push(JSON.stringify({ check: 'message' in r.check ? r.check.message : '', scope: r.scope }));

    // Drive errors that echo IDs.
    w.drive.failures.set(canarySub, '403');
    const listErr = await va.verifyDelivery(input(w, 'a', a));
    texts.push('message' in listErr.check ? listErr.check.message : '');
    w.drive.failures.clear();

    // Sheets error that echoes the spreadsheet ID; and a wrong account.
    w.sheets.a.getValues = async () => {
      throw new Error(`Spreadsheet ${canarySheet} failed for ${canaryAccount}`);
    };
    const gate = await va.runRegisterGate({ waveId: WAVE, receipts: [], requireContentVerification: true });
    texts.push(...gate.problems.map((p) => p.message));
    w.account.a = 'synthetic-account-z';
    const held = await va.verifyDelivery(input(w, 'a', a, canaryFile));
    texts.push('message' in held.check ? held.check.message : '', held.scope.message ?? '');

    // Thrown errors.
    for (const bad of [() => createVerificationHub({ entries: () => [], portsFor: () => ({}) as ProjectPorts }).verifier('prj-a'), () => Promise.resolve().then(() => w.hub.ledger.record('prj-b', { projectId: 'prj-a' } as DeliveryReceipt))]) {
      await bad().then(
        () => undefined,
        (e: Error) => texts.push(e.message),
      );
    }
    const store = new VerificationProfileStore({ get: async () => ({}), set: async () => undefined });
    await store.put({ projectId: 'prj-a', submissionFolders: { 'perplexity-x': j(CANARY_ID, '!bad') } }).catch((e: ProjectScopeError) => texts.push(e.message, ...e.problems));

    expect(texts.length).toBeGreaterThan(6);
    for (const t of texts) for (const c of [CANARY_ID, canaryRoot, canarySub, canarySheet, canaryFile, canaryAccount]) expect(t).not.toContain(c);
    for (const s of consoleSpies) expect(s).not.toHaveBeenCalled();
  });

  it('redactIds replaces known and long opaque IDs', () => {
    expect(redactIds('in SyntheticRootA0000 and x', [ID.rootA])).toBe('in [id] and x');
    expect(redactIds(`token ${j('1Ab', 'Cd2EfGh3IjKl4MnOp5QrSt6Uv')} end`, [])).toBe('token [id] end');
    expect(redactIds('W-001-A1-Report is fine', [])).toBe('W-001-A1-Report is fine');
  });
});

describe('verification profile store', () => {
  const area = () => {
    const data: Record<string, unknown> = {};
    return { data, get: async (k: string) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)) };
  };

  it('stores validated profiles under one local key, keyed by project, and never stores an invalid one', async () => {
    const a = area();
    const store = new VerificationProfileStore(a, () => T0);
    await Promise.all([store.put({ projectId: 'prj-a', submissionFolders: { 'perplexity-x': ID.subA } }), store.put({ projectId: 'prj-b', registerWorksheet: 'Register' })]);
    expect(Object.keys(a.data)).toEqual([PROFILE_STORE_KEY]);
    expect((await store.all()).map((p) => p.projectId).sort()).toEqual(['prj-a', 'prj-b']);
    expect(await store.get('prj-a')).toMatchObject({ submissionFolders: { 'perplexity-x': ID.subA }, deliveryPolicy: { requireContent: true }, admission: { requireReceipt: true } });
    await expect(store.put({ projectId: 'prj-c', deliveryPolicy: { maxAgeDays: -1 } })).rejects.toMatchObject({ code: 'invalid_profile' });
    expect(await store.get('prj-c')).toBeUndefined();
    expect(await store.remove('prj-a')).toBe(true);
    expect((await store.all()).map((p) => p.projectId)).toEqual(['prj-b']);
  });

  it('drops tampered entries on read', async () => {
    const a = area();
    a.data[PROFILE_STORE_KEY] = { schema: 1, profiles: { 'prj-a': { ...defaultProfile('prj-b', T0) }, 'prj-c': defaultProfile('prj-c', T0) } };
    const store = new VerificationProfileStore(a, () => T0);
    expect((await store.all()).map((p) => p.projectId)).toEqual(['prj-c']);
  });

  it('persists a per-project file → assignment index after each verified receipt (a hint, not evidence)', async () => {
    const a = area();
    const index = new FileIndexStore(a, 2);
    const w = await world();
    const hub = createVerificationHub({ entries: w.entries, portsFor: (id) => ({ drive: w.ports[id.slice(-1) as Tag], sheets: w.sheets[id.slice(-1) as Tag] }), currentAccountId: (id) => w.account[id.slice(-1) as Tag], fileIndex: index, now: () => LATER + 60_000 });
    const [a1, b1, stray] = [deliver(w, 'a', 1), deliver(w, 'b', 1), deliver(w, 'a', 2, { folder: ID.stray })];
    const [va, vb] = await Promise.all([hub.verifier('prj-a'), hub.verifier('prj-b')]);
    await Promise.all([va.verifyDelivery(input(w, 'a', a1.a, a1.fileId)), vb.verifyDelivery(input(w, 'b', b1.a, b1.fileId)), va.verifyDelivery(input(w, 'a', stray.a, stray.fileId))]);
    expect(Object.keys(a.data)).toEqual([FILE_INDEX_KEY]);
    expect(await index.load('prj-a')).toEqual([expect.objectContaining({ fileId: a1.fileId, assignmentId: 'W-001-A1', waveId: WAVE })]);
    expect(await index.lookup('prj-a', b1.fileId)).toBeUndefined(); // keyed by project
    expect(await index.lookup('prj-a', stray.fileId)).toBeUndefined(); // unverified files are never indexed
    expect(hub.ledger.lookupFile('prj-b', b1.fileId)).toMatchObject({ assignmentId: 'W-001-B1' });
    await index.save('prj-c', [1, 2, 3].map((n) => ({ fileId: `SyntheticFile${n}0000`, assignmentId: `W-001-C${n}`, waveId: WAVE, revisionKey: 'v:1', verifiedAt: T0 })));
    expect((await index.load('prj-c')).map((e) => e.assignmentId)).toEqual(['W-001-C2', 'W-001-C3']);
    // A failing store never changes a verification result.
    const failing = createVerificationHub({ entries: w.entries, portsFor: (id) => ({ drive: w.ports[id.slice(-1) as Tag], sheets: w.sheets[id.slice(-1) as Tag] }), currentAccountId: (id) => w.account[id.slice(-1) as Tag], fileIndex: { save: () => Promise.reject(new Error('quota')) } });
    const c1 = deliver(w, 'c', 1);
    expect((await (await failing.verifier('prj-c')).verifyDelivery(input(w, 'c', c1.a, c1.fileId))).verified).toBe(true);
  });

  it('ledger refuses foreign receipts and stays bounded', () => {
    const ledger = createReceiptLedger({ maxPerProject: 2 });
    const r = (n: number) => ({ projectId: 'prj-a', waveId: WAVE, assignmentId: `W-001-A${n}`, fileId: `SyntheticFile${n}0000`, evidenceIds: [] }) as unknown as DeliveryReceipt;
    for (const n of [1, 2, 3]) ledger.record('prj-a', r(n));
    expect(ledger.receipts('prj-a').map((x) => x.assignmentId)).toEqual(['W-001-A2', 'W-001-A3']);
    expect(() => ledger.load('prj-b', [r(1)])).toThrow(ProjectScopeError);
  });
});

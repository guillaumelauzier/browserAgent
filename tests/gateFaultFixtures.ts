/**
 * Shared synthetic world for the gate fault tests (#37 delivery receipts, #38
 * master register gate): two projects, a fake read-only Drive, fake Sheets
 * and a verification hub. Every ID is fictional ("Synthetic…0000"); nothing
 * here talks to Google. Results built on it are fixture results, NOT live
 * certification.
 */
import type { DriveFileMeta } from '../src/integrations/google-drive/DriveClient';
import { baselineFolder, verifyDelivery, type DeliveryCheck, type DeliveryReceipt, type DriveReadPort, type FolderBaseline } from '../src/research/orchestration/deliveryReceipt';
import type { DeliveryReportV2 } from '../src/research/orchestration/assignmentProtocol';
import { REGISTER_COLUMNS } from '../src/research/orchestration/registerGate';
import type { RegistryProject } from '../src/research/orchestration/registry';
import { normalizeProfile, type ProfileInput, type ProjectVerificationProfile } from '../src/research/verification/projectProfile';
import { createVerificationHub, type ProjectPorts, type VerificationHub } from '../src/research/verification/projectScope';
import { AgentError } from '../src/shared/types/results';
import { FakeDrive, FakeSheet } from './orchestrationDriveFakes';
import { fixtureProject, T0 } from './orchestrationFixtures';

export const WAVE = 'W-001';
export const DISPATCH = T0 + 60 * 60_000;
export const DELIVERED = DISPATCH + 10 * 60_000;
export const NOW = DELIVERED + 60 * 60_000;
export const iso = (ms: number) => new Date(ms).toISOString();
/** A register timestamp after the delivery. */
export const FRESH = iso(DELIVERED + 30 * 60_000);

export const GID = {
  rootA: 'SyntheticGateRootA0000',
  subA: 'SyntheticGateSubA0000',
  rootB: 'SyntheticGateRootB0000',
  libA: 'SyntheticGateLibraryA0000',
  stray: 'SyntheticGateStray0000',
  sheetA: 'SyntheticGateSheetA0000',
  sheetB: 'SyntheticGateSheetB0000',
};

export type Tag = 'a' | 'b';
export const SECTIONS = ['Findings', 'Sources'];

export const docText = (marker: string, evidence: readonly string[], extra = '') =>
  [`Assignment ${marker}`, '## Findings', 'Synthetic paragraph about fictional research. '.repeat(6), '## Sources', `Evidence: ${evidence.join(', ')}.`, extra].join('\n');

/**
 * Read-only Drive port over the fake that counts every call by kind and can
 * inject a generic (non-auth, non-HTTP-status) failure per ID.
 */
export class CountingDrive implements DriveReadPort {
  readonly calls: string[] = [];
  readonly networkFailures = new Set<string>();
  constructor(readonly drive: FakeDrive) {}
  private net(id: string) {
    if (this.networkFailures.has(id)) throw new AgentError('DATA_SOURCE_ERROR', 'Cannot reach Google', true);
  }
  fileMeta(id: string): Promise<DriveFileMeta> {
    this.calls.push(`fileMeta:${id}`);
    this.net(id);
    return this.drive.fileMeta(id);
  }
  listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> {
    this.calls.push(`listFolder:${folderId}`);
    this.net(folderId);
    return this.drive.listFolder(folderId, modifiedAfter);
  }
  readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string> {
    this.calls.push(`readText:${file.id}`);
    this.net(file.id);
    return this.drive.readText(file);
  }
  count(kind: 'fileMeta' | 'listFolder' | 'readText'): number {
    return this.calls.filter((c) => c.startsWith(`${kind}:`)).length;
  }
}

export interface GateWorld {
  drive: FakeDrive;
  projects: Record<Tag, RegistryProject>;
  profiles: Record<Tag, ProjectVerificationProfile>;
  ports: Record<Tag, CountingDrive>;
  sheets: Record<Tag, FakeSheet>;
  account: Record<Tag, string | undefined>;
  baseline: Record<Tag, FolderBaseline>;
  hub: VerificationHub;
}

export interface WorldOptions {
  profiles?: Partial<Record<Tag, Omit<ProfileInput, 'projectId'>>>;
  drive?: Partial<Record<Tag, Partial<RegistryProject['drive']>>>;
  /** Documents that exist before dispatch (in the baseline). */
  before?: (drive: FakeDrive) => void;
}

export async function gateWorld(opts: WorldOptions = {}): Promise<GateWorld> {
  const drive = new FakeDrive(T0);
  drive.folder(GID.rootA);
  drive.folder(GID.subA, GID.rootA);
  drive.folder(GID.rootB);
  drive.folder(GID.libA);
  drive.folder(GID.stray);
  opts.before?.(drive);
  const mk = (t: Tag): RegistryProject => {
    const p = fixtureProject({ id: `prj-${t}`, tag: t, perplexity: 2, gemini: 0 });
    return {
      ...p,
      drive: {
        ...p.drive,
        folderId: t === 'a' ? GID.rootA : GID.rootB,
        registerSpreadsheetId: t === 'a' ? GID.sheetA : GID.sheetB,
        registerRange: 'Register!A1:H',
        libraryFolderIds: t === 'a' ? [GID.libA] : [],
        ...opts.drive?.[t],
      },
    };
  };
  const projects = { a: mk('a'), b: mk('b') };
  const profiles = {
    a: normalizeProfile({ projectId: 'prj-a', ...opts.profiles?.a }, T0),
    b: normalizeProfile({ projectId: 'prj-b', ...opts.profiles?.b }, T0),
  };
  const ports = { a: new CountingDrive(drive), b: new CountingDrive(drive) };
  const sheets = { a: new FakeSheet(), b: new FakeSheet() };
  const account: Record<Tag, string | undefined> = { a: undefined, b: undefined };
  const baseline = {} as Record<Tag, FolderBaseline>;
  for (const t of ['a', 'b'] as const) {
    const b = await baselineFolder(drive, [projects[t].drive.folderId!], T0);
    if (!b.ok) throw new Error('baseline failed');
    baseline[t] = b.baseline;
  }
  drive.now = DELIVERED;
  const tag = (id: string) => id.slice(-1) as Tag;
  const w = { drive, projects, profiles, ports, sheets, account, baseline } as GateWorld;
  w.hub = createVerificationHub({
    entries: () => (['a', 'b'] as const).map((t) => ({ project: w.projects[t], profile: w.profiles[t] })),
    portsFor: (id): ProjectPorts => ({ drive: w.ports[tag(id)], sheets: w.sheets[tag(id)] }),
    currentAccountId: (id) => w.account[tag(id)],
    now: () => NOW,
  });
  return w;
}

export function assignmentOf(w: GateWorld, t: Tag, n: number, evidence: string[] = [`EV-${t}${n}`], folder?: string) {
  const p = w.projects[t];
  const id = `W-001-${t.toUpperCase()}${n}`;
  return { assignmentId: id, agentId: p.researchers[0]!.id, expectedFile: `${id}-Report`, driveFolderId: folder ?? p.drive.folderId!, evidenceIds: evidence };
}
export type GateAssignment = ReturnType<typeof assignmentOf>;

/** Puts the assignment's document in Drive (good content unless `text` is given). */
export function deliverDoc(w: GateWorld, a: GateAssignment, opts: { folder?: string; text?: string; modified?: number; id?: string } = {}): string {
  return w.drive.doc(a.expectedFile, opts.folder ?? a.driveFolderId, opts.text ?? docText(a.assignmentId, a.evidenceIds), {
    ...(opts.modified !== undefined && { modified: opts.modified }),
    ...(opts.id && { id: opts.id }),
  });
}

export interface BaseCall {
  t: Tag;
  a: GateAssignment;
  fileId?: string;
  receipts?: readonly Pick<DeliveryReceipt, 'fileId' | 'assignmentId'>[];
  expectedSections?: string[];
  minChars?: number;
  /** Verification time (default: just after delivery). */
  now?: number;
}

const reportOf = (a: GateAssignment, fileId: string): DeliveryReportV2 => ({ assignmentId: a.assignmentId, agentId: a.agentId, waveId: WAVE, fileId, status: 'published', evidenceIds: [...a.evidenceIds], source: 'json' });

/** Session 02's `verifyDelivery`, called directly as the loop calls it. */
export function verifyBase(w: GateWorld, c: BaseCall): Promise<DeliveryCheck> {
  return verifyDelivery(w.ports[c.t], {
    projectId: w.projects[c.t].id,
    waveId: WAVE,
    assignment: c.a,
    ...(c.fileId && { report: reportOf(c.a, c.fileId) }),
    dispatchedAt: DISPATCH,
    baseline: w.baseline[c.t],
    authorizedFolderIds: [w.projects[c.t].drive.folderId!],
    ...(c.expectedSections && { expectedSections: c.expectedSections }),
    ...(c.minChars !== undefined && { minChars: c.minChars }),
    receipts: c.receipts ?? [],
    now: () => c.now ?? DELIVERED + 1_000,
  });
}

/** The same check through the project-scoped hub. */
export async function verifyHub(w: GateWorld, c: BaseCall & { claimedFileIds?: string[] }) {
  const v = await w.hub.verifier(w.projects[c.t].id);
  return v.verifyDelivery({
    waveId: WAVE,
    assignment: c.a,
    ...(c.fileId && { report: reportOf(c.a, c.fileId) }),
    dispatchedAt: DISPATCH,
    baseline: w.baseline[c.t],
    ...(c.expectedSections && { expectedSections: c.expectedSections }),
    ...(c.minChars !== undefined && { minChars: c.minChars }),
    ...(c.claimedFileIds && { claimedFileIds: c.claimedFileIds }),
    now: () => c.now ?? DELIVERED + 1_000,
  });
}

/** A verified receipt (fails the test setup otherwise). */
export async function verifiedReceipt(w: GateWorld, t: Tag, n: number, evidence?: string[]): Promise<DeliveryReceipt> {
  const a = assignmentOf(w, t, n, evidence);
  const fileId = deliverDoc(w, a);
  const c = await verifyBase(w, { t, a, fileId });
  if (c.status !== 'verified') throw new Error(`setup: ${c.status} ${'reason' in c ? c.reason : ''}`);
  return c.receipt;
}

export const HEADER: string[] = [...REGISTER_COLUMNS];

/** One integrated row per evidence ID of each receipt. */
export function rowsOf(receipts: readonly DeliveryReceipt[], over: { status?: string; updatedAt?: string; projectId?: string } = {}): string[][] {
  return receipts.flatMap((r) => r.evidenceIds.map((id) => [id, r.assignmentId, r.waveId, r.fileId, over.status ?? 'integrated', over.updatedAt ?? FRESH, ...(over.projectId !== undefined ? [over.projectId] : [])]));
}

/**
 * The loop's "Next" decision (ResearchLoopEngine): "Next" is sent only when the
 * wave's deliveries pass AND the register gate is open. Hub admission (when a
 * project uses it) must pass too.
 */
export const nextAllowed = (gate: { open: boolean }, admission?: { ok: boolean }) => gate.open && (admission?.ok ?? true);

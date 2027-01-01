/**
 * Project-scoped Drive delivery verification and master register
 * reconciliation (Session 03, part of #5; consumers #37/#38/#42).
 *
 * Session 02 owns the checks themselves (`verifyDelivery`, `recheckReceipt`,
 * `runRegisterGate`, `evaluateWaveDeliveries`). This module calls them
 * UNCHANGED, with each project's own ports, folders and register, and adds
 * the boundaries between projects around them:
 *
 *  1. Account: a project bound to a Google account (profile `accountId`) is
 *     never verified under another or an unknown account. The request is held
 *     as `inaccessible`/`auth` before any Drive or Sheets read.
 *  2. Folders: an assignment may only name this project's root or the
 *     researcher's submission folder (Session 02 rejects anything else as
 *     `unauthorized_folder`). A file outside the project keeps Session 02's
 *     `wrong_folder` result, so the owner can move it and recheck; it is
 *     classified `cross_project` only when its folder chain reaches ANOTHER
 *     configured project's root, submission or library folder.
 *  3. Register: the gate only reads this project's spreadsheet and worksheet
 *     (enforced again inside the Sheets port), and refuses a register
 *     worksheet another project uses exclusively.
 *  4. Receipts: recorded per project (bounded); a receipt of project A is
 *     never rechecked, admitted or counted by project B. A withdrawn receipt
 *     (`withdraw`, local only) is never evidence again in any project.
 *  5. Duplicates: within a project, Session 02's checks report them (the
 *     project's own receipts are passed in). Across projects, the same file,
 *     evidence ID or text in two projects is found by
 *     `crossProjectDuplicates()`: the later delivery is held for the owner
 *     (a linked research loop withdraws its receipt) and the earlier one
 *     stands.
 *  6. Concurrency: requests run serially within a project and in parallel
 *     across projects. Retries and quota backoff belong to the ports, never
 *     to this queue, so one project's backoff does not stall the others.
 *
 * Nothing here writes to Drive or Sheets. Messages returned or thrown here
 * never contain folder, file, spreadsheet or account IDs: known IDs are
 * replaced with `[id]` in Session 02's messages too.
 */
import type { DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { AgentError } from '../../shared/types/results';
import { recheckReceipt, verifyDelivery, walkAncestry, RECEIPT_LIMITS, type DeliveryCheck, type DeliveryReceipt, type DriveReadPort, type RecheckResult, type VerifyDeliveryInput, type WaveDeliveryPolicy } from '../orchestration/deliveryReceipt';
import { parseRegister, runRegisterGate, type GateProblem, type GateResult, type RunRegisterGateInput, type SheetsReadPort } from '../orchestration/registerGate';
import type { RegistryProject } from '../orchestration/registry';
import { checkProjectIsolation, defaultProfile, effectiveRegisterRange, ownedFolders, validateProfile, verificationFolders, type DeliveryVerificationPolicy, type IsolationProblem, type ProjectVerificationProfile, type ScopeEntry } from './projectProfile';

/* ------------------------------------------------------------------ */
/* Errors, messages, redaction                                         */
/* ------------------------------------------------------------------ */

export type ProjectScopeErrorCode = 'busy' | 'invalid_profile' | 'project_mismatch' | 'unknown_project';

/** Thrown for programming and configuration errors; its message never holds private IDs. */
export class ProjectScopeError extends Error {
  constructor(
    readonly code: ProjectScopeErrorCode,
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'ProjectScopeError';
  }
}

export const SCOPE_MESSAGES = {
  account: 'This project is bound to a different Google account than the one connected. Connect the bound account; nothing was read.',
  receiptOtherProject: 'This receipt was issued for another project; it is not checked or counted here.',
  receiptOutside: "This receipt's folder is not one of this project's delivery folders; it is not checked or counted here.",
  folderOtherProject: "The assignment's Drive folder belongs to another project.",
  fileOtherProject: "The document is in another project's Drive folder. Move it into this project's submission folder, then recheck.",
  registerShared: "This project's master register worksheet is used by another project. Give each project its own register (or, in Researcher pools, mark the worksheet as shared for every project that uses it) before reconciling; nothing was read.",
  registerWorksheet: "The register worksheet and the registry's register range name different sheets.",
  registerOutOfScope: "A read outside this project's master register was blocked.",
  configConflict: "This project's Drive folders overlap another project's; fix the project configuration before deliveries can count.",
  researcherFolder: "The assignment names a submission folder that is not this researcher's.",
  subfolder: "The document is in a subfolder; this project's policy requires documents directly in the submission folder.",
  expired: "The document's verified revision is older than this project's maximum age.",
  withdrawn: 'This receipt was withdrawn; it is not checked or counted.',
} as const;

/** Replaces every known ID (and any long opaque token) in `text` with `[id]`. */
export function redactIds(text: string, ids: Iterable<string | undefined>): string {
  let out = text;
  const list = [...new Set([...ids].filter((x): x is string => typeof x === 'string' && x.length >= 6))].sort((a, b) => b.length - a.length);
  for (const id of list) out = out.split(id).join('[id]');
  // Drive and Sheets IDs are long opaque tokens; catch ones not passed in.
  return out.replace(/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{25,})(?=[A-Za-z_-]*[0-9])(?=[0-9_-]*[A-Za-z])[A-Za-z0-9_-]+/g, '[id]');
}

/* ------------------------------------------------------------------ */
/* Receipt ledger                                                      */
/* ------------------------------------------------------------------ */

export const SCOPE_LIMITS = {
  /** Receipts kept per project (oldest dropped first). */
  maxReceiptsPerProject: 2_000,
  /** Requests waiting per project before new ones are refused as busy. */
  maxPendingPerProject: 64,
  /** Withdrawn receipt IDs remembered (oldest forgotten first), so a re-seed cannot bring one back. */
  maxWithdrawn: 10_000,
};

/**
 * A receipt's local identity in the ledger, for `withdraw`: project, wave,
 * assignment, file, revision and verification time. It holds a file ID, so
 * it is a local key only: never put it in a message, a log or an export.
 */
export function receiptId(r: Pick<DeliveryReceipt, 'projectId' | 'waveId' | 'assignmentId' | 'fileId' | 'revisionKey' | 'verifiedAt'>): string {
  return ['receipt', r.projectId, r.waveId, r.assignmentId.toLowerCase(), r.fileId, r.revisionKey, String(r.verifiedAt)].join('\u0000');
}

/** Receipts per project. In memory; seed it from Session 02's stored receipts with `load`. */
export interface ReceiptLedger {
  /** Records (or replaces, by assignment) a receipt of `projectId`; throws for another project's receipt. */
  record(projectId: string, receipt: DeliveryReceipt): void;
  /** Replaces a project's receipts (receipts of other projects are refused). */
  load(projectId: string, receipts: readonly DeliveryReceipt[]): void;
  receipts(projectId: string): DeliveryReceipt[];
  projectIds(): string[];
  /**
   * File ID → assignment index of a project, derived from its receipts. A
   * lookup HINT for Session 02 (which file belongs to which assignment): the
   * loop's assignment record stays the source of truth; on a miss or a stale
   * entry (revision differs) rescan, and never count an entry as evidence.
   */
  fileIndex(projectId: string): FileIndexEntry[];
  lookupFile(projectId: string, fileId: string): FileIndexEntry | undefined;
  /**
   * Withdraws one receipt (`receiptId(receipt)`): it leaves the project's
   * receipts, cross-project duplicate detection and the file index, and a
   * later `record` or `load` of the same receipt is ignored. Local and in
   * memory; idempotent; an unknown ID is a no-op. Returns true when a held
   * receipt was removed.
   */
  withdraw(receiptId: string): boolean;
  /** True when `receiptId` was withdrawn (and is still remembered). */
  isWithdrawn(receiptId: string): boolean;
}

export interface FileIndexEntry {
  fileId: string;
  assignmentId: string;
  waveId: string;
  /** The revision the receipt verified; a different current revision means the entry is stale. */
  revisionKey: string;
  verifiedAt: number;
}

const indexEntry = (r: DeliveryReceipt): FileIndexEntry => ({ fileId: r.fileId, assignmentId: r.assignmentId, waveId: r.waveId, revisionKey: r.revisionKey, verifiedAt: r.verifiedAt });

/** Where the file index is persisted (`FileIndexStore` in ./profileStore.ts satisfies it). */
export interface FileIndexSink {
  save(projectId: string, entries: readonly FileIndexEntry[]): Promise<unknown>;
}

export function createReceiptLedger(opts: { maxPerProject?: number; maxWithdrawn?: number } = {}): ReceiptLedger {
  const max = opts.maxPerProject ?? SCOPE_LIMITS.maxReceiptsPerProject;
  const maxWithdrawn = opts.maxWithdrawn ?? SCOPE_LIMITS.maxWithdrawn;
  const byProject = new Map<string, DeliveryReceipt[]>();
  /** Insertion-ordered, so the oldest is forgotten first. */
  const withdrawn = new Set<string>();
  const own = (projectId: string, r: DeliveryReceipt) => {
    if (r.projectId !== projectId) throw new ProjectScopeError('project_mismatch', SCOPE_MESSAGES.receiptOtherProject);
  };
  return {
    record(projectId, receipt) {
      own(projectId, receipt);
      if (withdrawn.has(receiptId(receipt))) return;
      const list = (byProject.get(projectId) ?? []).filter((r) => r.assignmentId.toLowerCase() !== receipt.assignmentId.toLowerCase() || r.waveId !== receipt.waveId);
      list.push(receipt);
      byProject.set(projectId, list.slice(-max));
    },
    load(projectId, receipts) {
      for (const r of receipts) own(projectId, r);
      byProject.set(projectId, receipts.filter((r) => !withdrawn.has(receiptId(r))).slice(-max));
    },
    receipts: (projectId) => [...(byProject.get(projectId) ?? [])],
    projectIds: () => [...byProject.keys()],
    fileIndex: (projectId) => (byProject.get(projectId) ?? []).map(indexEntry),
    lookupFile(projectId, fileId) {
      const r = [...(byProject.get(projectId) ?? [])].reverse().find((x) => x.fileId === fileId);
      return r && indexEntry(r);
    },
    withdraw(id) {
      withdrawn.delete(id);
      withdrawn.add(id);
      while (withdrawn.size > maxWithdrawn) withdrawn.delete(withdrawn.values().next().value as string);
      let removed = false;
      for (const [projectId, list] of byProject) {
        const kept = list.filter((r) => receiptId(r) !== id);
        if (kept.length !== list.length) {
          byProject.set(projectId, kept);
          removed = true;
        }
      }
      return removed;
    },
    isWithdrawn: (id) => withdrawn.has(id),
  };
}

export interface CrossProjectDuplicate {
  kind: 'file' | 'evidence_id' | 'content';
  /** This project's assignment and the other project's. */
  assignmentId: string;
  otherProjectId: string;
  otherAssignmentId: string;
  /** Only for `evidence_id`: the research identifier both projects claim. */
  evidenceId?: string;
  message: string;
}

const lower = (s: string) => s.toLowerCase();

/**
 * The same research delivered to two projects: one Drive file, one evidence
 * ID or one normalised text. Symmetric, so each project sees it. Within one
 * project duplicates are Session 02's checks.
 */
export function crossProjectDuplicates(ledger: ReceiptLedger, projectId: string, only?: readonly DeliveryReceipt[]): CrossProjectDuplicate[] {
  const mine = only ?? ledger.receipts(projectId);
  const out: CrossProjectDuplicate[] = [];
  for (const other of ledger.projectIds()) {
    if (other === projectId) continue;
    const theirs = ledger.receipts(other);
    for (const r of mine) {
      for (const t of theirs) {
        const base = { assignmentId: r.assignmentId, otherProjectId: other, otherAssignmentId: t.assignmentId };
        if (t.fileId === r.fileId) out.push({ ...base, kind: 'file', message: `The document for ${r.assignmentId} also proves ${t.assignmentId} in project ${other}.` });
        else if (r.textFingerprint && t.textFingerprint === r.textFingerprint) out.push({ ...base, kind: 'content', message: `The document for ${r.assignmentId} has the same text as ${t.assignmentId} in project ${other}.` });
        const theirIds = new Set(t.evidenceIds.map(lower));
        for (const id of r.evidenceIds) if (theirIds.has(lower(id))) out.push({ ...base, kind: 'evidence_id', evidenceId: id, message: `Evidence ID ${id} (${r.assignmentId}) is also delivered as ${t.assignmentId} in project ${other}.` });
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Per-project queue                                                   */
/* ------------------------------------------------------------------ */

/** Serial within one project, bounded. Different projects use different queues and run in parallel. No retries. */
export class ProjectQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  constructor(private readonly maxPending = SCOPE_LIMITS.maxPendingPerProject) {}

  get size(): number {
    return this.pending;
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) return Promise.reject(new ProjectScopeError('busy', 'Too many verification requests are waiting for this project; try again shortly.'));
    this.pending++;
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.pending--;
    });
  }
}

/* ------------------------------------------------------------------ */
/* Verifier                                                            */
/* ------------------------------------------------------------------ */

export interface ProjectPorts {
  /** This project's read-only Drive port (bound to the project's Google account). */
  drive: DriveReadPort;
  /** This project's read-only Sheets port. */
  sheets: SheetsReadPort;
}

export interface ProjectScopeContext {
  /** Opaque ID of the Google account the ports currently act as; undefined when unknown. */
  currentAccountId?: () => string | undefined | Promise<string | undefined>;
  /** Every configured project with its profile (this one included), read for each request. */
  allProjects: () => readonly ScopeEntry[] | Promise<readonly ScopeEntry[]>;
  ledger: ReceiptLedger;
  /** Persists the project's file index after each recorded receipt (a hint; failures are ignored). */
  fileIndex?: FileIndexSink;
  queue?: ProjectQueue;
  now?: () => number;
}

export type ScopeStatus =
  /** Inside this project's boundaries. */
  | 'in_scope'
  /** The folder, file or register belongs to another configured project. */
  | 'cross_project'
  /** The file is outside every configured project (Session 02's `wrong_folder` stays the gap). */
  | 'outside_project'
  /** The file or folder is this project's, but not the researcher's submission folder. */
  | 'researcher_folder_mismatch'
  /** Policy: subfolders are not allowed. */
  | 'subfolder_not_allowed'
  /** The bound Google account is not the connected one. */
  | 'account_mismatch'
  /** Project folders or registers overlap another project's. */
  | 'config_conflict'
  /** Nothing to classify (missing file, ambiguous, inaccessible). */
  | 'unclassified';

export interface ScopeClassification {
  status: ScopeStatus;
  /** Other projects involved (stable project IDs only). */
  otherProjectIds?: string[];
  message?: string;
}

export type ProjectDeliveryInput = Omit<VerifyDeliveryInput, 'projectId' | 'authorizedFolderIds' | 'receipts'> & {
  /**
   * Optional: file IDs the loop already counts for other assignments (its
   * claimed-files list, here or in another loop). Passed to `verifyDelivery`
   * exactly as the loop's direct call passes them, as receipts with an empty
   * assignment ID, ahead of this project's ledger receipts; so the base
   * verdict equals the direct call's. Ledger receipts can only add a duplicate.
   */
  claimedFileIds?: readonly string[];
};

export interface ProjectDeliveryResult {
  projectId: string;
  /** Session 02's result, unchanged except that IDs in its message are redacted. */
  check: DeliveryCheck;
  scope: ScopeClassification;
  /** Session 02 verified it AND it is in scope; only then the receipt is recorded for the project. */
  verified: boolean;
  receipt?: DeliveryReceipt;
  crossProjectDuplicates: CrossProjectDuplicate[];
}

export interface ProjectRecheckResult {
  projectId: string;
  check: RecheckResult;
  scope: ScopeClassification;
  /** Project policy problems (age, subfolder), messages only. */
  policyProblems: string[];
  valid: boolean;
}

export type ProjectGateInput = Omit<RunRegisterGateInput, 'drive' | 'sheets' | 'drivePort' | 'projectId'> & {
  /** Re-check receipts and library rows in Drive (default true). */
  recheckInDrive?: boolean;
};

export type ProjectGateResult = GateResult & { projectId: string; scope: ScopeClassification };

export interface AdmissionHold {
  reason: 'no_receipt' | 'no_register_row' | 'register_closed' | 'status_not_admitted' | 'expired' | 'deliverable_missing';
  assignmentId?: string;
  message: string;
}

export interface AdmissionResult {
  projectId: string;
  waveId: string;
  ok: boolean;
  admitted: DeliveryReceipt[];
  held: AdmissionHold[];
}

/** What Session 02's `evaluateWaveDeliveries` needs from this project's scope. */
export interface WaveScopeContext {
  projectId: string;
  projectDeliveries: { assignmentId: string; fileId: string; textFingerprint?: string }[];
  otherClaimedFiles: string[];
  policy: WaveDeliveryPolicy;
}

/** Whether the connected Google account may act for this project; no Drive or Sheets read. */
export type AccountCheck = { ok: true } | { ok: false; code: 'account_mismatch'; message: string };

export interface ProjectVerifier {
  readonly projectId: string;
  /**
   * The account binding alone, with no Drive or Sheets read: the same check
   * every verify, recheck and gate call runs first. Callers may run it before
   * any read of their own; it does not replace the check inside those calls.
   */
  accountOk(): Promise<AccountCheck>;
  /** A copy of the profile's delivery policy (e.g. `minChars`); changing it changes nothing here. */
  deliveryPolicy(): DeliveryVerificationPolicy;
  /** Configured destinations for assignment attribution. This call reads no Google data. */
  submissionFolders(): Readonly<Record<string, string>>;
  /** Local scope boundaries used by the Exact verifier, with no Google read. */
  excludedDeliveryFolders?(): Promise<readonly string[]>;
  verifyDelivery(input: ProjectDeliveryInput): Promise<ProjectDeliveryResult>;
  recheckReceipt(receipt: DeliveryReceipt): Promise<ProjectRecheckResult>;
  runRegisterGate(input: ProjectGateInput): Promise<ProjectGateResult>;
  admit(input: { waveId: string; requiredAssignmentIds?: readonly string[]; gate?: GateResult }): AdmissionResult;
  receipts(): DeliveryReceipt[];
  crossProjectDuplicates(): CrossProjectDuplicate[];
  waveContext(): WaveScopeContext;
  isolation(): Promise<IsolationProblem[]>;
}

const OVERLAP_CODES = new Set<IsolationProblem['code']>(['shared_root', 'shared_folder', 'nested_root', 'library_overlap', 'duplicate_project']);

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|markdown|txt|docx?|pdf|gdoc)$/i, '')
    .replace(/[\s_]+/g, '-')
    .trim();

/**
 * A verifier bound to one project, its profile, its ports and its account.
 * Throws `ProjectScopeError` when the profile is for another project or not
 * valid.
 */
export function createProjectVerifier(project: Pick<RegistryProject, 'id' | 'drive'> & Partial<Pick<RegistryProject, 'researchers' | 'retiredAgentIds'>>, profile: ProjectVerificationProfile, ports: ProjectPorts, ctx: ProjectScopeContext): ProjectVerifier {
  if (profile.projectId !== project.id) throw new ProjectScopeError('project_mismatch', 'The verification profile belongs to another project.');
  const problems = validateProfile(profile, project.researchers && project.retiredAgentIds ? (project as Parameters<typeof validateProfile>[1]) : undefined);
  if (problems.length) throw new ProjectScopeError('invalid_profile', 'The verification profile is not valid.', problems);

  const projectId = project.id;
  const self: ScopeEntry = { project, profile };
  const queue = ctx.queue ?? new ProjectQueue();
  const now = ctx.now ?? Date.now;
  const policy = profile.deliveryPolicy;

  const others = async () => (await ctx.allProjects()).filter((e) => e.project.id !== projectId);
  const entriesWithSelf = async () => [self, ...(await others())];

  /** Folder → other projects owning it. */
  const otherOwners = (list: readonly ScopeEntry[]) => {
    const m = new Map<string, string[]>();
    for (const e of list) for (const f of ownedFolders(e)) m.set(f, [...(m.get(f) ?? []), e.project.id]);
    return m;
  };

  const knownIds = (list: readonly ScopeEntry[], extra: (string | undefined)[] = []) => [
    ...list.flatMap((e) => [...ownedFolders(e), e.project.drive.registerSpreadsheetId]),
    ...ownedFolders(self),
    project.drive.registerSpreadsheetId,
    profile.accountId,
    ...extra,
  ];

  const accountOk = async () => {
    if (profile.accountId === undefined) return true;
    const current = ctx.currentAccountId ? await ctx.currentAccountId() : undefined;
    return current !== undefined && current === profile.accountId;
  };

  const overlapFor = async (): Promise<IsolationProblem[]> => checkProjectIsolation(await entriesWithSelf()).problems.filter((p) => p.projectIds.includes(projectId));

  const expectedFolders = (agentId: string): string[] => {
    const mapped = profile.submissionFolders[agentId];
    if (mapped) return [mapped];
    return project.drive.folderId ? [project.drive.folderId] : [];
  };

  /** Classifies where a file sits: under this project, another project, or neither. */
  const classifyFile = async (fileId: string, otherList: readonly ScopeEntry[]): Promise<ScopeClassification> => {
    const owners = otherOwners(otherList);
    const mine = new Set(ownedFolders(self));
    let meta: DriveFileMeta;
    try {
      meta = await ports.drive.fileMeta(fileId);
    } catch {
      return { status: 'unclassified' };
    }
    const anc = await walkAncestry(ports.drive, meta, new Set([...owners.keys(), ...mine]), RECEIPT_LIMITS.maxDepth);
    if (!anc.ok) return { status: 'outside_project' };
    const theirs = owners.get(anc.root);
    if (theirs && !mine.has(anc.root)) return { status: 'cross_project', otherProjectIds: [...new Set(theirs)].sort(), message: SCOPE_MESSAGES.fileOtherProject };
    return { status: 'researcher_folder_mismatch', message: SCOPE_MESSAGES.researcherFolder };
  };

  /** The same result with IDs redacted from its message and notes (shape unchanged). */
  const redactCheck = <T extends object>(c: T, ids: (string | undefined)[]): T => {
    const out = { ...c } as Record<string, unknown>;
    if (typeof out.message === 'string') out.message = redactIds(out.message, ids);
    if (Array.isArray(out.notes)) out.notes = out.notes.map((n) => (typeof n === 'string' ? redactIds(n, ids) : n));
    return out as T;
  };

  const verifier: ProjectVerifier = {
    projectId,

    verifyDelivery: (input) =>
      queue.run(async () => {
        const otherList = await others();
        const { claimedFileIds = [], ...direct } = input;
        const ids = knownIds(otherList, [input.report?.fileId, input.assignment.driveFolderId, ...claimedFileIds]);
        const done = async (check: DeliveryCheck, scope: ScopeClassification, receipt?: DeliveryReceipt): Promise<ProjectDeliveryResult> => {
          const red = redactCheck(check, [...ids, 'fileId' in check ? check.fileId : undefined, receipt?.fileId]);
          const verified = check.status === 'verified' && scope.status === 'in_scope';
          if (verified && receipt) {
            ctx.ledger.record(projectId, receipt);
            // The index is only a hint: a failed save never changes the result.
            await ctx.fileIndex?.save(projectId, ctx.ledger.fileIndex(projectId)).catch(() => undefined);
          }
          return { projectId, check: red, scope, verified, ...(verified && receipt && { receipt }), crossProjectDuplicates: verified && receipt ? crossProjectDuplicates(ctx.ledger, projectId, [receipt]) : [] };
        };
        if (!(await accountOk())) return done({ status: 'inaccessible', reason: 'auth', message: SCOPE_MESSAGES.account }, { status: 'account_mismatch', message: SCOPE_MESSAGES.account });

        const owners = otherOwners(otherList);
        const folder = input.assignment.driveFolderId;
        const authorized = expectedFolders(input.assignment.agentId);
        const receipts = [...claimedFileIds.map((fileId) => ({ fileId, assignmentId: '' })), ...ctx.ledger.receipts(projectId)];
        const check = await verifyDelivery(ports.drive, { ...direct, projectId, authorizedFolderIds: authorized, receipts, ...(input.minChars === undefined && policy.minChars !== undefined && { minChars: policy.minChars }), ...(input.expectedSections === undefined && policy.expectedSections && { expectedSections: policy.expectedSections }) });

        // The assignment's folder itself.
        const folderOwners = owners.get(folder);
        if (folderOwners && !ownedFolders(self).includes(folder)) return done(check, { status: 'cross_project', otherProjectIds: [...new Set(folderOwners)].sort(), message: SCOPE_MESSAGES.folderOtherProject });
        if (!authorized.includes(folder)) return done(check, verificationFolders(self).includes(folder) ? { status: 'researcher_folder_mismatch', message: SCOPE_MESSAGES.researcherFolder } : { status: 'outside_project' });

        const overlap = (await overlapFor()).filter((p) => p.severity === 'error' && OVERLAP_CODES.has(p.code));
        if (check.status === 'verified') {
          const r = check.receipt;
          // A chain through another project's folder (nested projects) is cross-project.
          const crossed = r.ancestry.flatMap((f) => (f === r.authorizedFolderId ? [] : (owners.get(f) ?? [])));
          if (crossed.length) return done(check, { status: 'cross_project', otherProjectIds: [...new Set(crossed)].sort(), message: SCOPE_MESSAGES.fileOtherProject });
          if (overlap.length) return done(check, { status: 'config_conflict', otherProjectIds: [...new Set(overlap.flatMap((p) => p.projectIds))].filter((p) => p !== projectId).sort(), message: SCOPE_MESSAGES.configConflict });
          if (!policy.allowSubfolders && r.ancestry.length > 1) return done(check, { status: 'subfolder_not_allowed', message: SCOPE_MESSAGES.subfolder });
          return done(check, { status: 'in_scope' }, r);
        }
        // Classify a misplaced file; Session 02's result stays the gap.
        if (check.status === 'rejected' && check.reason === 'wrong_folder' && check.fileId) return done(check, await classifyFile(check.fileId, otherList));
        return done(check, { status: 'unclassified' });
      }),

    accountOk: async () => ((await accountOk()) ? { ok: true } : { ok: false, code: 'account_mismatch', message: SCOPE_MESSAGES.account }),

    deliveryPolicy: () => structuredClone(policy),
    submissionFolders: () => ({ ...profile.submissionFolders }),

    excludedDeliveryFolders: async () => [...project.drive.libraryFolderIds, ...(await others()).flatMap(ownedFolders)],

    recheckReceipt: (receipt) =>
      queue.run(async () => {
        const otherList = await others();
        const ids = knownIds(otherList, [receipt.fileId, receipt.parentId, ...receipt.ancestry]);
        const refuse = (scope: ScopeClassification, message: string): ProjectRecheckResult => ({ projectId, check: { status: 'inaccessible', reason: 'denied', message }, scope: { ...scope, message }, policyProblems: [], valid: false });
        if (!(await accountOk())) return { projectId, check: { status: 'inaccessible', reason: 'auth', message: SCOPE_MESSAGES.account }, scope: { status: 'account_mismatch', message: SCOPE_MESSAGES.account }, policyProblems: [], valid: false };
        if (receipt.projectId !== projectId) return refuse({ status: 'cross_project', otherProjectIds: [receipt.projectId] }, SCOPE_MESSAGES.receiptOtherProject);
        if (ctx.ledger.isWithdrawn(receiptId(receipt))) return refuse({ status: 'unclassified' }, SCOPE_MESSAGES.withdrawn);
        if (!verificationFolders(self).includes(receipt.authorizedFolderId)) {
          const theirs = otherOwners(otherList).get(receipt.authorizedFolderId);
          return refuse(theirs ? { status: 'cross_project', otherProjectIds: [...new Set(theirs)].sort() } : { status: 'outside_project' }, theirs ? SCOPE_MESSAGES.fileOtherProject : SCOPE_MESSAGES.receiptOutside);
        }
        const check = redactCheck(await recheckReceipt(receipt, ports.drive, { libraryFolderIds: project.drive.libraryFolderIds }), ids);
        const policyProblems: string[] = [];
        if (policy.maxAgeDays !== undefined && Date.parse(receipt.revision.modifiedTime) < now() - policy.maxAgeDays * 86_400_000) policyProblems.push(SCOPE_MESSAGES.expired);
        if (!policy.allowSubfolders && receipt.ancestry.length > 1) policyProblems.push(SCOPE_MESSAGES.subfolder);
        return { projectId, check, scope: { status: 'in_scope' }, policyProblems, valid: check.status === 'valid' && !policyProblems.length };
      }),

    runRegisterGate: (input) =>
      queue.run(async () => {
        const closed = (problem: GateProblem, scope: ScopeClassification): ProjectGateResult => ({ open: false, problems: [problem], snapshot: [], projectId, scope });
        if (!(await accountOk())) return closed({ kind: 'access_denied', message: SCOPE_MESSAGES.account }, { status: 'account_mismatch', message: SCOPE_MESSAGES.account });
        const otherList = await others();
        const ids = knownIds(otherList, input.receipts.map((r) => r.fileId));
        const spreadsheetId = project.drive.registerSpreadsheetId;
        const range = effectiveRegisterRange(project.drive, profile);
        if (profile.registerWorksheet && project.drive.registerRange && range === undefined) return closed({ kind: 'schema', message: SCOPE_MESSAGES.registerWorksheet }, { status: 'unclassified' });
        const shared = (await overlapFor()).filter((p) => p.code === 'shared_register' && p.severity === 'error');
        if (shared.length) return closed({ kind: 'schema', message: SCOPE_MESSAGES.registerShared }, { status: 'cross_project', otherProjectIds: [...new Set(shared.flatMap((p) => p.projectIds))].filter((p) => p !== projectId).sort(), message: SCOPE_MESSAGES.registerShared });

        let captured: string[][] | undefined;
        const scopedSheets: SheetsReadPort = {
          async getValues(id, r) {
            if (id !== spreadsheetId || r !== range) throw new AgentError('POLICY_BLOCKED', SCOPE_MESSAGES.registerOutOfScope, false, { status: 403 });
            captured = await ports.sheets.getValues(id, r);
            return captured;
          },
        };
        const { recheckInDrive, ...rest } = input;
        // A receipt of another project, or one whose authorized folder is not
        // this project's (relabelled), is never evidence here and its file is
        // never read with this project's port (gate fault matrix, #38): the
        // Drive port refuses its file IDs, unless one of this project's own
        // receipts names the same file.
        const mine = new Set(verificationFolders(self));
        const outOfScope = input.receipts.filter((r) => r.projectId !== projectId || !mine.has(r.authorizedFolderId));
        const ownFiles = new Set(input.receipts.filter((r) => !outOfScope.includes(r)).map((r) => r.fileId));
        const blocked = new Set(outOfScope.map((r) => r.fileId).filter((f) => !ownFiles.has(f)));
        const refuse = () => new AgentError('POLICY_BLOCKED', SCOPE_MESSAGES.receiptOutside, false, { status: 403 });
        const drivePort: DriveReadPort = blocked.size
          ? {
              fileMeta: (id) => (blocked.has(id) ? Promise.reject(refuse()) : ports.drive.fileMeta(id)),
              listFolder: (id, after) => ports.drive.listFolder(id, after),
              readText: (f) => (blocked.has(f.id) ? Promise.reject(refuse()) : ports.drive.readText(f)),
            }
          : ports.drive;
        const gate = await runRegisterGate({
          ...rest,
          projectId,
          drive: { ...(spreadsheetId && { registerSpreadsheetId: spreadsheetId }), ...(range && { registerRange: range }), libraryFolderIds: project.drive.libraryFolderIds },
          sheets: scopedSheets,
          ...(recheckInDrive !== false && { drivePort }),
        });
        const problems = gate.problems.map((p) => ({ ...p, message: redactIds(p.message, ids) }));
        for (const r of outOfScope) problems.push({ kind: 'unverified_receipt', message: `The receipt for ${r.assignmentId}: ${r.projectId !== projectId ? SCOPE_MESSAGES.receiptOtherProject : SCOPE_MESSAGES.receiptOutside}`, assignmentId: r.assignmentId });
        // A withdrawn receipt is never evidence: the gate stays closed while it is passed in.
        for (const r of input.receipts) if (ctx.ledger.isWithdrawn(receiptId(r))) problems.push({ kind: 'unverified_receipt', message: `The receipt for ${r.assignmentId} was withdrawn; it does not count.`, assignmentId: r.assignmentId });
        // A register shared through project_id: every row must name its project.
        if (profile.registerSharing === 'project_id_column' && captured) {
          const parsed = parseRegister(captured);
          if (parsed.ok) for (const row of parsed.rows) if (!row.projectId) problems.push({ kind: 'schema', message: `Register row ${row.row} has no project_id; this register is shared between projects.`, row: row.row });
        }
        return { ...gate, problems, open: gate.open && problems.length === gate.problems.length, projectId, scope: { status: 'in_scope' } };
      }),

    admit({ waveId, requiredAssignmentIds = [], gate }) {
      const all = ctx.ledger.receipts(projectId).filter((r) => r.projectId === projectId && r.waveId === waveId);
      const held: AdmissionHold[] = [];
      const admitted: DeliveryReceipt[] = [];
      const a = profile.admission;
      const statuses = new Set(a.admittedStatuses.map((s) => s.trim().toLowerCase()));
      if (a.requireReceipt) for (const id of requiredAssignmentIds) if (!all.some((r) => lower(r.assignmentId) === lower(id))) held.push({ reason: 'no_receipt', assignmentId: id, message: `${id} has no verified delivery receipt in this project.` });
      if (a.requireRegisterRow && !gate) held.push({ reason: 'register_closed', message: 'The master register has not been reconciled for this wave.' });
      else if (a.requireRegisterRow && gate && !gate.open) held.push({ reason: 'register_closed', message: 'The master register gate is closed for this wave.' });
      for (const r of all) {
        if (policy.maxAgeDays !== undefined && Date.parse(r.revision.modifiedTime) < now() - policy.maxAgeDays * 86_400_000) {
          held.push({ reason: 'expired', assignmentId: r.assignmentId, message: `${r.assignmentId}: ${SCOPE_MESSAGES.expired}` });
          continue;
        }
        if (a.requireRegisterRow && gate?.open) {
          const rows = gate.snapshot.filter((row) => row.fileId === r.fileId && lower(row.assignmentId) === lower(r.assignmentId) && (!row.projectId || row.projectId === projectId));
          if (!rows.length) {
            held.push({ reason: 'no_register_row', assignmentId: r.assignmentId, message: `${r.assignmentId} has no row in this project's master register.` });
            continue;
          }
          if (!rows.every((row) => statuses.has(row.status.trim().toLowerCase()))) {
            held.push({ reason: 'status_not_admitted', assignmentId: r.assignmentId, message: `${r.assignmentId}'s register status is not one this project admits.` });
            continue;
          }
        }
        admitted.push(r);
      }
      for (const d of policy.requiredDeliverables ?? []) {
        if (d.kind !== 'document') continue;
        if (!admitted.some((r) => normName(r.name).includes(normName(d.name)))) held.push({ reason: 'deliverable_missing', message: `Required document "${d.name}" has no admitted delivery in this wave.` });
      }
      return { projectId, waveId, ok: held.length === 0, admitted, held };
    },

    receipts: () => ctx.ledger.receipts(projectId),

    crossProjectDuplicates: () => crossProjectDuplicates(ctx.ledger, projectId),

    waveContext() {
      const otherFiles = new Set<string>();
      for (const p of ctx.ledger.projectIds()) if (p !== projectId) for (const r of ctx.ledger.receipts(p)) otherFiles.add(r.fileId);
      return {
        projectId,
        projectDeliveries: ctx.ledger.receipts(projectId).map((r) => ({ assignmentId: r.assignmentId, fileId: r.fileId, ...(r.textFingerprint && { textFingerprint: r.textFingerprint }) })),
        otherClaimedFiles: [...otherFiles],
        policy: { requireIndependent: policy.requireIndependent, requireContent: policy.requireContent, requireMarker: policy.requireMarker },
      };
    },

    isolation: overlapFor,
  };
  return verifier;
}

/* ------------------------------------------------------------------ */
/* Hub                                                                 */
/* ------------------------------------------------------------------ */

export interface VerificationHubOptions {
  /** Every configured project with its profile. */
  entries: () => readonly ScopeEntry[] | Promise<readonly ScopeEntry[]>;
  /** Each project's own read-only ports (bound to its Google account). */
  portsFor: (projectId: string) => ProjectPorts;
  /** Opaque ID of the account a project's ports act as. */
  currentAccountId?: (projectId: string) => string | undefined | Promise<string | undefined>;
  ledger?: ReceiptLedger;
  fileIndex?: FileIndexSink;
  maxPendingPerProject?: number;
  now?: () => number;
}

export interface VerificationHub {
  ledger: ReceiptLedger;
  /** The verifier of one project (one queue per project). Throws `unknown_project`. */
  verifier(projectId: string): Promise<ProjectVerifier>;
  /** Whole-configuration isolation check. */
  isolation(): Promise<ReturnType<typeof checkProjectIsolation>>;
  /**
   * `ledger.withdraw(receiptId)`, then the affected project's file index is
   * saved again (a hint; a failed save is ignored). Local only: no Drive or
   * Sheets request. Idempotent; an unknown ID is a no-op (false).
   */
  withdraw(receiptId: string): Promise<boolean>;
}

/** One verifier and one queue per project, sharing one receipt ledger. */
export function createVerificationHub(opts: VerificationHubOptions): VerificationHub {
  const ledger = opts.ledger ?? createReceiptLedger();
  const queues = new Map<string, ProjectQueue>();
  const queueOf = (id: string) => {
    let q = queues.get(id);
    if (!q) queues.set(id, (q = new ProjectQueue(opts.maxPendingPerProject)));
    return q;
  };
  return {
    ledger,
    async verifier(projectId) {
      const entries = await opts.entries();
      const entry = entries.find((e) => e.project.id === projectId);
      if (!entry) throw new ProjectScopeError('unknown_project', 'No configured project has this ID.');
      const profile = entry.profile ?? defaultProfile(projectId, (opts.now ?? Date.now)());
      return createProjectVerifier(entry.project, profile, opts.portsFor(projectId), {
        allProjects: opts.entries,
        ledger,
        ...(opts.fileIndex && { fileIndex: opts.fileIndex }),
        queue: queueOf(projectId),
        ...(opts.currentAccountId && { currentAccountId: () => opts.currentAccountId!(projectId) }),
        ...(opts.now && { now: opts.now }),
      });
    },
    isolation: async () => checkProjectIsolation(await opts.entries()),
    async withdraw(id) {
      const affected = ledger.projectIds().filter((p) => ledger.receipts(p).some((r) => receiptId(r) === id));
      const removed = ledger.withdraw(id);
      for (const p of affected) await opts.fileIndex?.save(p, ledger.fileIndex(p)).catch(() => undefined);
      return removed;
    },
  };
}

/**
 * Project-scoped verification for linked research loops (#201, #42).
 *
 * A loop linked to a registry project (`orchestration.registryProjectId`)
 * passes its delivery and register gates through Session 03's verification
 * hub (`createVerificationHub`, ../verification/projectScope.ts). The hub only
 * ADDS holds. At delivery, the hub runs Session 02's `verifyDelivery` itself
 * (with the loop's claimed files and `minChars`), so the loop makes no second
 * direct call; the register gate runs both Session 02's direct gate and the
 * hub's, and either can close it. M03 holds still run after the hub accepts.
 * A receipt the hub recorded but the loop then rejects is withdrawn from the
 * ledger (local only) and never stored on the assignment.
 *
 * - Account: a project bound to a Google account (profile `accountId`) is held
 *   as `auth` before anything is read while the connected account is another
 *   or unknown. The engine asks first (`hubAccountCheck`, no Google request)
 *   before the wave's Drive baseline and before the register gate, so neither
 *   the direct gate nor the baseline reads anything under the wrong account.
 * - Busy: a full hub queue is a transient wait (`busy`), never "not found": it
 *   does not run the publication timeout.
 * - Profile `minChars`: the stricter of the loop's and the profile's applies.
 * - Folders: a document in another project's folder, an assignment folder of
 *   another project, or overlapping project folders hold the assignment for
 *   the owner (`manual_intervention`, a `scope` hold with its own reason, never
 *   a duplicate-deliverable hold); it never verifies and "Next" waits.
 * - Duplicates: the same file, evidence ID or text in two projects holds the
 *   assignment (at delivery) and the wave (at the register gate).
 * - Register: the hub's project-scoped register check must open too.
 * - Admission: the project profile's admission rules (`verifier.admit`) must
 *   admit every receipt of the wave once the register is read. Admission is
 *   wave-level (it needs the wave's receipts and register rows), so it runs
 *   at the register gate, never as a pass, and reads no Google data.
 *
 * Unlinked loops have no project scope: they never reach this module, keep
 * the direct `verifyDelivery` call, and their receipts are not recorded in the
 * hub's ledger. Reads only; nothing here writes to Drive or Sheets.
 */
import { RECEIPT_SCHEMA, type DeliveryReceipt } from '../orchestration/deliveryReceipt';
import type { GateProblem, GateResult } from '../orchestration/registerGate';
import type { ScopeHoldReason } from '../orchestration/deliveryHolds';
import { ProjectScopeError, receiptId, type ProjectDeliveryInput, type ProjectGateInput, type ProjectVerifier, type ScopeStatus } from '../verification/projectScope';
import type { VerifyResult } from './DriveVerifier';
import { asVerifyResult } from './orchestrationLink';

/** What the engine needs from the verification hub (`loopVerificationHook` in src/background/verificationComposition.ts). */
export interface LoopVerificationHook {
  /** The verifier of one registry project. Throws `ProjectScopeError` (unknown project, invalid profile): the gate then fails closed. */
  verifierFor(projectId: string): Promise<ProjectVerifier>;
  /**
   * Withdraws a receipt the hub recorded but the loop did not accept
   * (`hub.withdraw(receiptId(receipt))`): local, idempotent, no Google
   * request. A withdrawn receipt is never evidence again.
   */
  withdraw(receiptId: string): Promise<boolean>;
  /**
   * The project profile's `deliveryPolicy.minChars`, if any (undefined when
   * the profile sets none). Throws `ProjectScopeError` when the profile cannot
   * be read: the delivery check then fails closed. Optional: a hook without
   * it leaves the loop's own `minChars`.
   */
  minCharsFor?(projectId: string): Promise<number | undefined>;
}

/** Shown when a linked project's scope cannot be loaded; nothing counts until it can. */
export const HUB_UNAVAILABLE = 'Project-scoped verification could not load this project (its registry entry or verification profile is missing or not valid, or the stored delivery receipts could not be loaded). Nothing is counted until it is fixed.';

/** Shown while the hub's queue for the project is full: a transient wait, never "not found". */
export const HUB_BUSY = 'Project-scoped verification is busy; checking again shortly.';

/**
 * A linked loop's delivery check: Session 02's verdict through the hub, a
 * project-scope hold (with its own reason), a wait or an error; or `busy`
 * (the hub's queue is full: nothing was checked, the check runs again later
 * and the publication timeout does not run on it).
 */
export type HubDeliveryResult = (VerifyResult & { receipt?: DeliveryReceipt; scopeHold?: ScopeHoldReason }) | { status: 'busy'; message: string };

/** A scope hold: `ambiguous` (a hold for the owner on any path) marked with its own reason, so it is never labelled as a duplicate deliverable. */
const held = (reason: ScopeHoldReason, message: string): HubDeliveryResult => ({ status: 'ambiguous', message: `${message} The assignment is held for the owner; nothing advances on its own.`, candidates: [], scopeHold: reason });

const SCOPE_REASON: Partial<Record<ScopeStatus, ScopeHoldReason>> = {
  cross_project: 'cross_project',
  config_conflict: 'project_overlap',
  researcher_folder_mismatch: 'researcher_folder',
  subfolder_not_allowed: 'subfolder',
  outside_project: 'outside_project',
};

/** Withdraws a receipt from the hub's ledger (local, idempotent). Never throws: the loop's own state decides. */
export async function withdrawReceipt(hook: LoopVerificationHook | undefined, receipt: DeliveryReceipt | undefined): Promise<void> {
  if (!hook || !receipt) return;
  try {
    await hook.withdraw(receiptId(receipt));
  } catch {
    /* withdraw is local; a failure leaves nothing the loop relies on */
  }
}

/**
 * The delivery check for one assignment of a linked loop: the ONLY Drive
 * read path for it. The hub runs Session 02's `verifyDelivery` with the
 * loop's claimed files and `minChars` (Session 03 pins that its base verdict
 * equals the direct call when the project has no submission-folder mapping
 * and no extra profile `minChars`/`expectedSections`), then adds its scope
 * holds. Never turns a failing check into a pass.
 *
 * A verified, in-scope result was already recorded in the hub's ledger: the
 * caller must `withdrawReceipt` it if it does not accept the delivery (an
 * M03 hold, a retry). A cross-project duplicate is withdrawn here.
 */
export async function hubVerifyDelivery(hook: LoopVerificationHook, projectId: string, input: ProjectDeliveryInput): Promise<HubDeliveryResult> {
  let res;
  try {
    // Only a stricter profile minimum applies: max(loop, profile).
    const profileMin = await hook.minCharsFor?.(projectId);
    const minChars = profileMin !== undefined && (input.minChars === undefined || profileMin > input.minChars) ? profileMin : input.minChars;
    res = await (await hook.verifierFor(projectId)).verifyDelivery({ ...input, ...(minChars !== undefined && { minChars }) });
  } catch (e) {
    if (!(e instanceof ProjectScopeError)) throw e;
    if (e.code === 'busy') return { status: 'busy', message: HUB_BUSY };
    return { status: 'error', message: HUB_UNAVAILABLE, auth: false };
  }
  const { check, scope } = res;
  // Account binding: Session 03 returns `inaccessible`/`auth` before any read; the loop blocks as for any Drive auth problem.
  if (scope.status === 'account_mismatch') return asVerifyResult(check);
  if (scope.status === 'cross_project') return held('cross_project', scope.message ?? 'The delivery crosses into another project.');
  if (scope.status === 'config_conflict') return held('project_overlap', scope.message ?? 'The project folders overlap another project.');
  if (res.crossProjectDuplicates.length) {
    // The hub recorded it before finding the duplicate: it is not accepted, so it is not evidence either.
    await withdrawReceipt(hook, res.receipt);
    return held('duplicate_across_projects', `Duplicate across projects: ${res.crossProjectDuplicates.map((d) => d.message).join(' ')}`);
  }
  // Session 02's verdict (project-scoped): wait, retry or fail as it says.
  if (check.status !== 'verified') return asVerifyResult(check);
  if (scope.status !== 'in_scope') return held(SCOPE_REASON[scope.status] ?? 'outside_project', scope.message ?? "The document is not in this researcher's delivery folder.");
  return asVerifyResult(check);
}

/** The account pre-check of a linked project: `held` (with the hub's reason) means nothing may be read for it now. */
export type HubAccountCheck = { status: 'ok' } | { status: 'held'; message: string } | { status: 'busy'; message: string };

/**
 * A receipt that can never be this project's (its project ID is not one), so
 * the hub's `recheckReceipt` refuses it without any Google request. Its only
 * use is to run the hub's own account check (`accountOk`), which comes first.
 */
function accountProbe(projectId: string): DeliveryReceipt {
  return {
    schema: RECEIPT_SCHEMA,
    projectId: `${projectId} (account check)`,
    waveId: '',
    assignmentId: '',
    agentId: '',
    fileId: '',
    name: '',
    mimeType: '',
    parentId: '',
    ancestry: [],
    authorizedFolderId: '',
    revision: { modifiedTime: new Date(0).toISOString() },
    revisionKey: '',
    marker: '',
    sectionsFound: [],
    evidenceIds: [],
    evidenceIdsFound: [],
    verifiedAt: 0,
    method: 'drive_api',
    content: 'metadata_only',
  };
}

/**
 * Whether the connected Google account may be used for this project, asked of
 * the hub itself (the same check its verifiers run before every read) with NO
 * Drive or Sheets request: a probe receipt that is refused as another
 * project's once the account check passed. `held` for a project bound to a
 * different (or an unknown) account, or one whose scope cannot be loaded;
 * `busy` when the hub's queue is full (try again later, read nothing now).
 */
export async function hubAccountCheck(hook: LoopVerificationHook, projectId: string): Promise<HubAccountCheck> {
  let res;
  try {
    res = await (await hook.verifierFor(projectId)).recheckReceipt(accountProbe(projectId));
  } catch (e) {
    if (!(e instanceof ProjectScopeError)) throw e;
    if (e.code === 'busy') return { status: 'busy', message: HUB_BUSY };
    return { status: 'held', message: HUB_UNAVAILABLE };
  }
  return res.scope.status === 'account_mismatch' ? { status: 'held', message: res.scope.message ?? ('message' in res.check ? res.check.message : HUB_UNAVAILABLE) } : { status: 'ok' };
}

/**
 * The hub's register gate and cross-project duplicates for one wave of a
 * linked loop, as extra gate problems (empty when the hub adds none). Drive
 * re-checks are left to the direct gate, which already ran them. The register
 * is read again here (one more Sheets read per gate): the hub reads through
 * its own project-scoped port and range, and takes no snapshot from outside.
 */
export async function hubRegisterProblems(hook: LoopVerificationHook, projectId: string, input: Omit<ProjectGateInput, 'recheckInDrive'>): Promise<GateProblem[]> {
  let verifier: ProjectVerifier;
  let gate;
  try {
    verifier = await hook.verifierFor(projectId);
    gate = await verifier.runRegisterGate({ ...input, recheckInDrive: false });
  } catch (e) {
    if (!(e instanceof ProjectScopeError)) throw e;
    return [{ kind: 'schema', message: HUB_UNAVAILABLE }];
  }
  const out: GateProblem[] = gate.open ? [] : gate.problems.length ? [...gate.problems] : [{ kind: 'schema', message: 'The project-scoped register check did not open.' }];
  // Profile admission (Session 03): reads no Google data (the ledger and the gate's register snapshot only); a held wave never advances.
  for (const h of verifier.admit({ waveId: input.waveId, ...(input.requiredAssignmentIds && { requiredAssignmentIds: input.requiredAssignmentIds }), gate }).held) {
    if (h.reason === 'register_closed' && out.length) continue; // the closed register is already reported
    out.push({ kind: 'unverified_receipt', message: `Admission (${h.reason}): ${h.message} Held for the owner.`, ...(h.assignmentId && { assignmentId: h.assignmentId }) });
  }
  const wave = new Set(input.receipts.map((r) => r.assignmentId.toLowerCase()));
  for (const d of verifier.crossProjectDuplicates()) if (wave.has(d.assignmentId.toLowerCase())) out.push({ kind: 'duplicate', message: `Duplicate across projects: ${d.message}`, assignmentId: d.assignmentId });
  return out;
}

/** A gate result with the hub's problems added (never removed); any added problem closes it. */
export function withScopeHolds(g: GateResult, extra: readonly GateProblem[]): GateResult {
  const seen = new Set(g.problems.map((p) => p.message));
  const add = extra.filter((p) => !seen.has(p.message));
  return add.length ? { ...g, open: false, problems: [...g.problems, ...add] } : g;
}

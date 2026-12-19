/**
 * Project-scoped verification for linked research loops (#201, #42).
 *
 * A loop linked to a registry project (`orchestration.registryProjectId`)
 * passes its delivery and register gates through Session 03's verification
 * hub (`createVerificationHub`, ../verification/projectScope.ts) as well as
 * Session 02's direct checks. The hub only ADDS holds: Session 02's checks
 * still run unchanged, and a delivery counts only when both accept it.
 *
 * - Account: a project bound to a Google account (profile `accountId`) is held
 *   as `auth` before anything is read while the connected account is unknown.
 * - Folders: a document in another project's folder, an assignment folder of
 *   another project, or overlapping project folders hold the assignment for
 *   the owner (`manual_intervention`); it never verifies and "Next" waits.
 * - Duplicates: the same file, evidence ID or text in two projects holds the
 *   assignment (at delivery) and the wave (at the register gate).
 * - Register: the hub's project-scoped register check must open too.
 * - Admission: the project profile's admission rules (`verifier.admit`) must
 *   admit every receipt of the wave once the register is read. Admission is
 *   wave-level (it needs the wave's receipts and register rows), so it runs
 *   at the register gate, never as a pass, and reads no Google data.
 *
 * Unlinked loops have no project scope: they never reach this module, and
 * their receipts are not recorded in the hub's ledger. Reads only; nothing
 * here writes to Drive or Sheets.
 */
import type { DeliveryReceipt } from '../orchestration/deliveryReceipt';
import type { GateProblem, GateResult } from '../orchestration/registerGate';
import { ProjectScopeError, type ProjectDeliveryInput, type ProjectGateInput, type ProjectVerifier } from '../verification/projectScope';
import type { VerifyResult } from './DriveVerifier';
import { asVerifyResult } from './orchestrationLink';

/** What the engine needs from the verification hub (`loopVerificationHook` in src/background/verificationComposition.ts). */
export interface LoopVerificationHook {
  /** The verifier of one registry project. Throws `ProjectScopeError` (unknown project, invalid profile): the gate then fails closed. */
  verifierFor(projectId: string): Promise<ProjectVerifier>;
  /** Records a receipt the loop accepted into the hub's ledger (one in-memory add, no Google request). */
  record(projectId: string, receipt: DeliveryReceipt): void;
}

/** Shown when a linked project's scope cannot be loaded; nothing counts until it can. */
export const HUB_UNAVAILABLE = 'Project-scoped verification could not load this project (its registry entry or verification profile is missing or not valid). Nothing is counted until it is fixed.';

const held = (message: string): VerifyResult => ({ status: 'ambiguous', message: `${message} The assignment is held for the owner; nothing advances on its own.`, candidates: [] });

/**
 * The hub's delivery check for one assignment of a linked loop. Returns the
 * result to use instead of Session 02's direct check (a hold, a wait or an
 * error), or undefined when the hub accepts the delivery and the direct check
 * decides. Never turns a failing direct check into a pass.
 */
export async function hubDeliveryHold(hook: LoopVerificationHook, projectId: string, input: ProjectDeliveryInput): Promise<VerifyResult | undefined> {
  let res;
  try {
    res = await (await hook.verifierFor(projectId)).verifyDelivery(input);
  } catch (e) {
    if (!(e instanceof ProjectScopeError)) throw e;
    if (e.code === 'busy') return { status: 'missing', message: 'Project-scoped verification is busy; checking again shortly.' };
    return { status: 'error', message: HUB_UNAVAILABLE, auth: false };
  }
  const { check, scope } = res;
  // Account binding: Session 03 returns `inaccessible`/`auth` before any read; the loop blocks as for any Drive auth problem.
  if (scope.status === 'account_mismatch') return asVerifyResult(check);
  if (scope.status === 'cross_project' || scope.status === 'config_conflict') return held(`Project-scoped verification: ${scope.message ?? 'the delivery crosses into another project.'}`);
  if (res.crossProjectDuplicates.length) return held(`Duplicate across projects: ${res.crossProjectDuplicates.map((d) => d.message).join(' ')}`);
  // The hub's own (project-scoped, possibly stricter) verdict: wait, retry or fail as Session 02 says.
  if (check.status !== 'verified') return asVerifyResult(check);
  if (scope.status !== 'in_scope') return held(`Project-scoped verification: ${scope.message ?? "the document is not in this researcher's delivery folder."}`);
  return undefined;
}

/**
 * The hub's register gate and cross-project duplicates for one wave of a
 * linked loop, as extra gate problems (empty when the hub adds none). Drive
 * re-checks are left to the direct gate, which already ran them.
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

/** Records an accepted receipt in the hub's ledger. The ledger is in-memory: a refusal (another project's receipt) is ignored, never fatal. */
export function recordReceipt(hook: LoopVerificationHook | undefined, projectId: string, res: VerifyResult & { receipt?: DeliveryReceipt }): VerifyResult & { receipt?: DeliveryReceipt } {
  if (hook && res.status === 'verified' && res.receipt) {
    try {
      hook.record(projectId, res.receipt);
    } catch {
      /* a receipt of another project is never recorded here */
    }
  }
  return res;
}

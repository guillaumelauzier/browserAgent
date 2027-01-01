/**
 * Research-loop glue for M03 delivery checks (issues #33 #34 #37 #38): kept
 * out of ResearchLoopEngine.ts so the engine only calls in at three points
 * (reply read, Drive verified, Drive rejected).
 *
 * - `readDeliveryPointer`: the JSON receipt if present, else a free-text
 *   Drive link as a pointer, else a reported blocker.
 * - `afterVerified`: duplicate documents and package completeness for a pool
 *   assignment whose main document passed `verifyDelivery`.
 * - `misplacedPointer`: the pointed-at file exists outside the authorized
 *   folder: an owner reconciliation hold.
 *
 * Every outcome other than "complete" is a hold for the owner. Nothing here
 * writes to Drive or Sheets.
 */
import { readBoundDeliveryReport, type DeliveryReportBinding, type DeliveryReportV2 } from '../orchestration/assignmentProtocol';
import { deliveryBlocker, type DeliveryBlocker } from '../orchestration/deliveryBlockers';
import { checkPackage, duplicateHold, findDuplicateDocuments, incompleteHold, misplacedFile, misplacedHold, type DeliveryHold, type PackagePart } from '../orchestration/deliveryHolds';
import type { DeliveryReceipt, DriveReadPort, FolderBaseline } from '../orchestration/deliveryReceipt';
import { describeReferences, extractDeliveryReferences, fileReferences, parseDeliveryUrl, pointerReport, type DeliveryReference } from '../orchestration/deliveryReferences';
import type { SheetsReadPort } from '../orchestration/registerGate';
import { parseDriveFileId } from './identity';
import type { ChatInspection } from '../../shared/types/messages';
import type { ChatTurn, LoopAssignment } from './types';

/** Anchors kept from the latest response: Drive/Docs only, bounded. */
export const MAX_REPLY_LINKS = 20;

/**
 * Drive anchors of the latest response (`ChatInspection.links`: https only,
 * latest response only, bounded by the content side). Only Google
 * Docs/Drive file and folder links are kept, at most `MAX_REPLY_LINKS`.
 */
export function replyDriveLinks(ins: Pick<ChatInspection, 'links'>): { href: string; text: string }[] {
  const out: { href: string; text: string }[] = [];
  for (const l of ins.links ?? []) {
    if (l.href.length > 2_000 || !parseDeliveryUrl(l.href)) continue;
    out.push({ href: l.href, text: l.text.slice(0, 200) });
    if (out.length >= MAX_REPLY_LINKS) break;
  }
  return out;
}

export interface ReplyPointer {
  /** v2: the JSON receipt, else the free-text pointer. */
  report?: DeliveryReportV2;
  /** Every Drive reference found (pointers only). */
  references: DeliveryReference[];
  /** The pointer came from a link in prose, not a JSON receipt. */
  freeText: boolean;
  /** Why a claimed document was not used as a verification pointer. */
  problem?: string;
  /** A delivery blocker stated in a reply that names no file. */
  blocker?: DeliveryBlocker;
  /** ID-free description of the references, for events. */
  described: string;
}

/**
 * What a finished researcher reply points the Drive check at. A JSON receipt
 * wins; without one, a unique Google Doc link (else other file link) is the
 * pointer; without either, a stated blocker holds the assignment.
 * `assignmentId` is the v2 assignment ID (v1 assignments pass their research ID
 * and only use `references`/`blocker`).
 */
export function readDeliveryPointer(
  turn: Pick<ChatTurn, 'reply' | 'replyLinks'>, assignmentId: string,
  opts: { v2: boolean; hasJsonReport?: boolean; binding?: Omit<DeliveryReportBinding, 'assignmentId'> },
): ReplyPointer {
  const json = opts.v2 ? readBoundDeliveryReport(turn.reply ?? '', { ...opts.binding, assignmentId }) : undefined;
  if (json?.kind === 'rejected' || json?.kind === 'other_assignment') {
    const problem = json.kind === 'rejected' ? json.reason : '[PROVIDER_RECEIPT_UNVERIFIED] The structured receipt names another assignment.';
    return { references: [], freeText: false, described: 'an unverified structured receipt', problem };
  }
  const references = extractDeliveryReferences(turn.reply, turn.replyLinks);
  const described = describeReferences(references);
  if (json?.kind === 'receipt' || opts.hasJsonReport) return { ...(json?.kind === 'receipt' && { report: json.report }), references, freeText: false, described };
  const ptr = pointerReport(assignmentId, references);
  if (ptr) return { report: ptr, references, freeText: true, described };
  if (fileReferences(references).length > 1) {
    return { references: [], freeText: false, described, problem: '[PROVIDER_RECEIPT_UNVERIFIED] The reply names more than one candidate document.' };
  }
  const blocker = deliveryBlocker(turn.reply, false);
  return { references, freeText: false, described, ...(blocker && { blocker }) };
}

/** The file a stored report points at (v2 receipt, else the v1 report's ID or URL). */
export function pointerFileId(a: Pick<LoopAssignment, 'v2' | 'envelope' | 'report'>): string | undefined {
  return a.v2?.report?.fileId ?? a.envelope?.report?.fileId ?? a.report?.fileId ?? parseDriveFileId(a.report?.url);
}

export interface AfterVerifiedInput {
  a: LoopAssignment;
  receipt: DeliveryReceipt;
  label: string;
  dispatchedAt: number;
  baseline?: FolderBaseline;
  claimed: readonly string[];
  references: readonly DeliveryReference[];
  sheets?: SheetsReadPort;
  now: number;
}

export type AfterVerified = { ok: true; parts?: PackagePart[] } | { ok: false; hold: DeliveryHold } | { ok: false; retry: string };

/**
 * After the main document is verified: no competing duplicate, and every
 * declared package part present, fresh, tied to the assignment and (sheets)
 * long enough. Read-only.
 */
export async function afterVerified(port: DriveReadPort, input: AfterVerifiedInput): Promise<AfterVerified> {
  const { a, receipt, label, now } = input;
  const parts = a.v2?.requiredDeliverables ?? [];
  let dup;
  try {
    dup = await findDuplicateDocuments(port, {
      assignment: { assignmentId: a.v2?.assignmentId ?? a.researchId, expectedFile: a.expectedFile, driveFolderId: a.driveFolderId },
      receipt,
      dispatchedAt: input.dispatchedAt,
      ...(input.baseline && { baseline: input.baseline }),
      claimed: input.claimed,
      references: input.references,
      parts,
    });
  } catch {
    return { ok: false, retry: "The assignment folder could not be listed to rule out duplicate deliverables; checking again." };
  }
  if (dup.duplicate) return { ok: false, hold: duplicateHold(label, dup.message, now) };
  if (!parts.length) return { ok: true };
  const pkg = await checkPackage(port, {
    assignment: { assignmentId: a.v2?.assignmentId ?? a.researchId, driveFolderId: a.driveFolderId },
    parts,
    main: receipt,
    dispatchedAt: input.dispatchedAt,
    ...(input.baseline && { baseline: input.baseline }),
    claimed: input.claimed,
    references: input.references,
    ...(input.sheets && { sheets: input.sheets }),
    now,
  });
  switch (pkg.status) {
    case 'complete':
      return { ok: true, parts: pkg.parts };
    case 'incomplete':
      return { ok: false, hold: incompleteHold(label, pkg.message, now) };
    case 'duplicate':
      return { ok: false, hold: duplicateHold(label, pkg.message, now) };
    case 'misplaced':
      return { ok: false, hold: misplacedHold(pkg.misplaced, label) };
    case 'inaccessible':
      return { ok: false, retry: pkg.message };
  }
}

/** A rejected pointer whose file sits outside the authorized folder: the reconciliation hold, else undefined. */
export async function misplacedPointer(port: DriveReadPort | undefined, a: LoopAssignment, label: string, now: number): Promise<DeliveryHold | undefined> {
  const id = pointerFileId(a);
  if (!port || !id) return undefined;
  const m = await misplacedFile(port, id, a.driveFolderId, now);
  return m ? misplacedHold(m, label) : undefined;
}

export { describeReferences };

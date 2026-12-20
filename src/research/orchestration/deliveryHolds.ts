/**
 * Delivery holds after the independent Drive check (M03: Gemini 27–30,
 * Perplexity 32–38; issues #37 #38).
 *
 * `verifyDelivery` (./deliveryReceipt.ts) proves one main document. This
 * module adds what a research package needs beyond it, all read-only:
 *
 *  - **Misplaced files** (`misplacedFile`): the pointed-at file exists but sits
 *    outside the assignment's authorized folder. Drive access is read-only, so
 *    the extension never moves it and never accepts it in place: the owner
 *    gets exact instructions ("Move file … into folder …, then Recheck").
 *  - **Duplicate deliverables** (`findDuplicateDocuments`): another document
 *    in the folder, changed since dispatch, is also named for the assignment;
 *    or a linked document already counts for another assignment.
 *  - **Package completeness** (`checkPackage`): declared extra parts such as
 *    an evidence-log Sheet with a minimum number of data rows (rows read with
 *    the existing read-only Sheets `getValues`).
 *
 * Every result is a hold for the owner, never an automatic fix. Owner-facing
 * messages carry file and folder NAMES only; IDs stay in the stored hold
 * (local) and are never put in messages or logs.
 */
import { DOC_MIME, FOLDER_MIME, type DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { AgentError, toActionError } from '../../shared/types/results';
import type { RequiredDeliverable } from './assignmentProtocol';
import { RECEIPT_LIMITS, containsId, listFolderComplete, revisionKey, walkAncestry, type DeliveryReceipt, type DriveReadPort, type FolderBaseline } from './deliveryReceipt';
import { type DeliveryReference, referencedIds } from './deliveryReferences';
import type { SheetsReadPort } from './registerGate';

export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

export type DeliveryHoldKind = 'blocker' | 'duplicate' | 'incomplete' | 'misplaced' | 'scope';

/**
 * Why project-scoped verification (linked loops, #201) holds a delivery:
 * the file or folder is another project's, the project folders overlap, the
 * same evidence is delivered in another project, or the file is in this
 * project but not in the researcher's submission folder.
 */
export type ScopeHoldReason = 'cross_project' | 'project_overlap' | 'duplicate_across_projects' | 'researcher_folder' | 'subfolder' | 'outside_project';

/** A file found outside the authorized folder. IDs are local only (never in messages). */
export interface MisplacedFile {
  fileId: string;
  fileName: string;
  /** Direct parent, when Drive reports one ("" for My Drive root or a shared item without a visible parent). */
  currentParentId: string;
  currentParentName: string;
  expectedFolderId: string;
  expectedFolderName: string;
  /** Which part of the package: the main document, or a declared part's label. */
  part: string;
  foundAt: number;
}

/** Why an assignment's delivery waits for the owner. Stored on the assignment; cleared by a passing recheck or a new reply. */
export interface DeliveryHold {
  kind: DeliveryHoldKind;
  /** Owner-facing, names only. */
  message: string;
  /** What the owner does next. */
  instructions: string;
  at: number;
  misplaced?: MisplacedFile;
  /** `kind: 'scope'` only: the project-scope reason. */
  scopeReason?: ScopeHoldReason;
}

/** Recorded when a misplaced file passes the check after the owner moved it (never moved by the extension). */
export interface Reconciliation {
  at: number;
  by: 'owner';
  fileName: string;
  expectedFolderName: string;
}

const RECHECK = 'then click "Recheck Drive" (Verify Drive)';

/** A short quoted name, safe for owner-facing text (no IDs added). */
const q = (s: string) => `'${s.replace(/\s+/g, ' ').trim().slice(0, 120) || 'untitled'}'`;

async function folderName(port: Pick<DriveReadPort, 'fileMeta'>, id: string | undefined, fallback: string): Promise<string> {
  if (!id) return fallback;
  try {
    return (await port.fileMeta(id)).name || fallback;
  } catch {
    return fallback;
  }
}

/**
 * The file, when it exists, is not trashed, is not a folder and is NOT under
 * `expectedFolderId` (ancestry walked up to `maxDepth`). Undefined otherwise
 * (in place, missing, trashed or unreadable: those follow the normal check).
 */
export async function misplacedFile(port: Pick<DriveReadPort, 'fileMeta'>, fileId: string, expectedFolderId: string, now: number, opts: { part?: string; maxDepth?: number } = {}): Promise<MisplacedFile | undefined> {
  let f: DriveFileMeta;
  try {
    f = await port.fileMeta(fileId);
  } catch {
    return undefined;
  }
  if (f.trashed || f.mimeType === FOLDER_MIME) return undefined;
  const anc = await walkAncestry(port, f, new Set([expectedFolderId]), opts.maxDepth ?? RECEIPT_LIMITS.maxDepth);
  if (anc.ok || anc.trashed || anc.inaccessible) return undefined;
  const parent = f.parents?.[0] ?? '';
  return {
    fileId: f.id,
    fileName: f.name || 'untitled',
    currentParentId: parent,
    currentParentName: await folderName(port, parent, parent ? 'a folder this account cannot name' : 'My Drive (no folder)'),
    expectedFolderId,
    expectedFolderName: await folderName(port, expectedFolderId, "the project's Drive folder"),
    part: opts.part ?? 'main document',
    foundAt: now,
  };
}

/** The owner hold for a misplaced file: exact move instructions, never an automatic move. */
export function misplacedHold(m: MisplacedFile, label: string): DeliveryHold {
  return {
    kind: 'misplaced',
    message: `${label}: the ${m.part} ${q(m.fileName)} exists but is in folder ${q(m.currentParentName)}, not in the authorized folder ${q(m.expectedFolderName)}. It is not accepted where it is.`,
    instructions: `Move file ${q(m.fileName)} into folder ${q(m.expectedFolderName)} in Google Drive, ${RECHECK}. The extension has read-only Drive access and never moves files itself.`,
    at: m.foundAt,
    misplaced: m,
  };
}

export function blockerHold(label: string, message: string, now: number): DeliveryHold {
  return {
    kind: 'blocker',
    message: `${label}: ${message}`,
    instructions: `You decide: fix the researcher's Drive access and use "Ask to publish", publish the document yourself in the assignment folder and ${RECHECK}, or stop the round. Nothing is re-sent automatically.`,
    at: now,
  };
}

export function duplicateHold(label: string, message: string, now: number): DeliveryHold {
  return { kind: 'duplicate', message: `${label}: ${message}`, instructions: `Keep exactly one deliverable for this assignment: move or rename the extra file(s) out of the assignment folder in Google Drive, ${RECHECK}.`, at: now };
}

const SCOPE_TITLE: Record<ScopeHoldReason, string> = {
  cross_project: "Project scope hold (another project's folder)",
  project_overlap: 'Project scope hold (overlapping project folders)',
  duplicate_across_projects: 'Project scope hold (duplicate across projects)',
  researcher_folder: "Project scope hold (not the researcher's submission folder)",
  subfolder: 'Project scope hold (subfolder not allowed)',
  outside_project: 'Project scope hold (outside the project)',
};

/** A project-scope hold (linked loops): its own reason, never labelled as a duplicate deliverable. */
export function scopeHold(label: string, reason: ScopeHoldReason, message: string, now: number): DeliveryHold {
  return {
    kind: 'scope',
    scopeReason: reason,
    message: `${label}: ${SCOPE_TITLE[reason]}: ${message}`,
    instructions: `Fix the project boundaries or the file's location in Google Drive (the extension never moves files), ${RECHECK}; the project-scoped check runs again.`,
    at: now,
  };
}

export function incompleteHold(label: string, message: string, now: number): DeliveryHold {
  return { kind: 'incomplete', message: `${label}: ${message}`, instructions: `Ask the researcher to complete the package ("Ask to publish"), or add the missing part to the assignment folder yourself, ${RECHECK}.`, at: now };
}

/* ------------------------------------------------------------------ */
/* Duplicate documents                                                 */
/* ------------------------------------------------------------------ */

export interface DuplicateInput {
  assignment: { assignmentId: string; expectedFile: string; driveFolderId: string };
  receipt: Pick<DeliveryReceipt, 'fileId' | 'mimeType' | 'name'>;
  dispatchedAt: number;
  baseline?: FolderBaseline;
  /** Files proving other assignments (this project and others). */
  claimed: readonly string[];
  /** Drive references from the reply. */
  references?: readonly DeliveryReference[];
  /** Declared parts: files matching one of them are package parts, not duplicates. */
  parts?: readonly RequiredDeliverable[];
}

export type DuplicateResult = { duplicate: false } | { duplicate: true; message: string; names: string[] };

const partMatch = (f: Pick<DriveFileMeta, 'name' | 'mimeType'>, parts: readonly RequiredDeliverable[]) =>
  parts.some((p) => (p.kind === 'sheet' ? f.mimeType === SHEET_MIME : f.mimeType === DOC_MIME) && f.name.toLowerCase().includes(p.nameContains.toLowerCase()));

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|markdown|txt|docx?|pdf|gdoc|xlsx?|csv)$/i, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .trim();
const sameName = (x: string, y: string) => !!y && normName(x) === normName(y);

/**
 * Other documents that compete with the verified one: in the assignment
 * folder, changed since dispatch (not an unchanged baseline file), same type,
 * with the assignment's expected file name or the verified file's name (the
 * folder search of `verifyDelivery` already reports several files named with
 * the assignment ID as ambiguous); plus any other linked document of the same type
 * that already proves another assignment. Read-only.
 */
export async function findDuplicateDocuments(port: DriveReadPort, input: DuplicateInput): Promise<DuplicateResult> {
  const a = input.assignment;
  const parts = input.parts ?? [];
  const names: string[] = [];
  const since = new Date(input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs);
  const listing = await listFolderComplete(port, a.driveFolderId, since);
  for (const f of listing.files) {
    if (f.id === input.receipt.fileId || f.trashed || f.mimeType === FOLDER_MIME || f.mimeType !== input.receipt.mimeType) continue;
    // Same expected name, or the same name as the verified file: an assignment ID alone is not enough
    // (another project may share the folder and reuse wave/assignment numbering).
    if (!(sameName(f.name, a.expectedFile) || sameName(f.name, input.receipt.name)) || partMatch(f, parts) || input.claimed.includes(f.id)) continue;
    const before = input.baseline?.files[f.id];
    if (before !== undefined && before === revisionKey(f)) continue;
    names.push(f.name || 'untitled');
  }
  let claimedLinked = 0;
  for (const id of referencedIds(input.references ?? [], 'doc')) {
    if (id !== input.receipt.fileId && input.claimed.includes(id)) claimedLinked++;
  }
  if (!names.length && !claimedLinked) return { duplicate: false };
  const parts2 = [
    names.length && `${names.length} other document(s) in the assignment folder are also named for ${a.assignmentId} (${names.slice(0, 3).map(q).join(', ')})`,
    claimedLinked && `the reply links ${claimedLinked} document(s) that already count for another assignment`,
  ].filter(Boolean);
  return { duplicate: true, names, message: `Duplicate deliverables: ${parts2.join('; ')}. Nothing is accepted until one remains.` };
}

/* ------------------------------------------------------------------ */
/* Package completeness                                                */
/* ------------------------------------------------------------------ */

export interface PackagePart {
  kind: RequiredDeliverable['kind'];
  role?: RequiredDeliverable['role'];
  nameContains: string;
  fileId: string;
  name: string;
  /** Data rows (header excluded), sheets only. */
  rows?: number;
}

export interface PackageInput {
  assignment: { assignmentId: string; driveFolderId: string };
  parts: readonly RequiredDeliverable[];
  /** The verified main document. */
  main: Pick<DeliveryReceipt, 'fileId' | 'name'>;
  dispatchedAt: number;
  baseline?: FolderBaseline;
  claimed: readonly string[];
  references?: readonly DeliveryReference[];
  /** Read-only Sheets access for row counts. */
  sheets?: SheetsReadPort;
  now: number;
  maxDepth?: number;
}

export type PackageCheck =
  | { status: 'complete'; parts: PackagePart[] }
  | { status: 'incomplete'; message: string }
  | { status: 'duplicate'; message: string }
  | { status: 'misplaced'; misplaced: MisplacedFile }
  | { status: 'inaccessible'; message: string };

/** Row range read from a sheet (first tab). Bounded by the Sheets API response. */
export const PACKAGE_SHEET_RANGE = 'A1:Z';

const partLabel = (p: RequiredDeliverable) => (p.role === 'evidence_log' ? `evidence log (a Google Sheet named with "${p.nameContains}")` : `Google ${p.kind === 'sheet' ? 'Sheet' : 'Doc'} named with "${p.nameContains}"`);

function inaccessible(e: unknown, what: string): { status: 'inaccessible'; message: string } {
  const err = e instanceof AgentError ? e : toActionError(e);
  if (err.code === 'AUTH_REQUIRED') return { status: 'inaccessible', message: 'Connect Google Drive and Sheets so the research package can be checked.' };
  return { status: 'inaccessible', message: `${what} could not be read: ${err.message}` };
}

/**
 * Checks every declared part of an assignment's package, read-only. A part is
 * found among the reply's links of its kind and among the assignment
 * folder's files changed since dispatch whose name contains `nameContains`
 * and the assignment ID.
 * Exactly one qualifying file per part is required; it must be fresh, carry
 * the assignment ID (in its name or content) and, for sheets with `minRows`,
 * hold at least that many data rows below the header. A linked part outside
 * the folder is `misplaced`.
 */
export async function checkPackage(port: DriveReadPort, input: PackageInput): Promise<PackageCheck> {
  const a = input.assignment;
  const since = input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs;
  const found: PackagePart[] = [];
  const used = new Set<string>([input.main.fileId]);
  let listing: DriveFileMeta[];
  try {
    listing = (await listFolderComplete(port, a.driveFolderId, new Date(since))).files;
  } catch (e) {
    return inaccessible(e, "The assignment's Drive folder");
  }
  const missing: string[] = [];
  for (const part of input.parts) {
    const mime = part.kind === 'sheet' ? SHEET_MIME : DOC_MIME;
    const needle = part.nameContains.toLowerCase();
    // The main document satisfies a doc part named like it.
    if (part.kind === 'doc' && input.main.name.toLowerCase().includes(needle)) {
      found.push({ kind: part.kind, ...(part.role && { role: part.role }), nameContains: part.nameContains, fileId: input.main.fileId, name: input.main.name });
      continue;
    }
    const candidates = new Map<string, DriveFileMeta>();
    for (const id of [...referencedIds(input.references ?? [], part.kind), ...referencedIds(input.references ?? [], 'file')]) {
      if (used.has(id) || candidates.has(id)) continue;
      let f: DriveFileMeta;
      try {
        f = await port.fileMeta(id);
      } catch {
        continue; // a dead link is not a part; the folder may still hold it
      }
      if (f.trashed || f.mimeType !== mime || !f.name.toLowerCase().includes(needle)) continue;
      if (input.claimed.includes(f.id)) return { status: 'duplicate', message: `The ${partLabel(part)} ${q(f.name)} already counts for another assignment.` };
      const anc = await walkAncestry(port, f, new Set([a.driveFolderId]), input.maxDepth ?? RECEIPT_LIMITS.maxDepth);
      if (!anc.ok) {
        if (anc.inaccessible) return { status: 'inaccessible', message: anc.inaccessible.message };
        const m = await misplacedFile(port, f.id, a.driveFolderId, input.now, { part: partLabel(part) });
        if (m) return { status: 'misplaced', misplaced: m };
        continue;
      }
      candidates.set(f.id, f);
    }
    // Unlinked files count only when their name also names this assignment (other assignments share the folder).
    for (const f of listing) {
      if (used.has(f.id) || f.trashed || f.mimeType !== mime || !f.name.toLowerCase().includes(needle) || !containsId(f.name, a.assignmentId)) continue;
      if (input.claimed.includes(f.id)) continue;
      candidates.set(f.id, f);
    }
    const fresh = [...candidates.values()].filter((f) => {
      const t = Date.parse(f.modifiedTime ?? '');
      if (!Number.isFinite(t) || t < since) return false;
      const before = input.baseline?.files[f.id];
      return before === undefined || before !== revisionKey(f);
    });
    if (fresh.length > 1) return { status: 'duplicate', message: `${fresh.length} files qualify as the ${partLabel(part)} (${fresh.slice(0, 3).map((f) => q(f.name)).join(', ')}). Keep one.` };
    const f = fresh[0];
    if (!f) {
      missing.push(part.role === 'evidence_log' ? `the evidence log is missing (no Google Sheet named with "${part.nameContains}" changed since the assignment was sent)` : `the ${partLabel(part)} is missing`);
      continue;
    }
    used.add(f.id);
    let rows: number | undefined;
    let tied = containsId(f.name, a.assignmentId);
    if (part.kind === 'sheet') {
      if (!input.sheets) return { status: 'inaccessible', message: 'Google Sheets read access is not set up, so the row count cannot be checked.' };
      let values: string[][];
      try {
        values = await input.sheets.getValues(f.id, PACKAGE_SHEET_RANGE);
      } catch (e) {
        return inaccessible(e, `The ${partLabel(part)} ${q(f.name)}`);
      }
      const filled = values.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim()));
      rows = Math.max(0, filled.length - 1);
      tied ||= filled.some((r) => r.some((c) => containsId(String(c ?? ''), a.assignmentId)));
      if (part.minRows !== undefined && rows < part.minRows) {
        missing.push(`the ${partLabel(part)} ${q(f.name)} has ${rows} data row(s); at least ${part.minRows} expected`);
        continue;
      }
    } else if (!tied) {
      try {
        tied = containsId(await port.readText(f), a.assignmentId);
      } catch (e) {
        return inaccessible(e, `The ${partLabel(part)} ${q(f.name)}`);
      }
    }
    if (!tied) {
      missing.push(`the ${partLabel(part)} ${q(f.name)} does not name ${a.assignmentId}, so it cannot be tied to this assignment`);
      continue;
    }
    found.push({ kind: part.kind, ...(part.role && { role: part.role }), nameContains: part.nameContains, fileId: f.id, name: f.name, ...(rows !== undefined && { rows }) });
  }
  if (missing.length) return { status: 'incomplete', message: `Incomplete research package: ${missing.join('; ')}.` };
  return { status: 'complete', parts: found };
}

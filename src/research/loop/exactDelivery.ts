/**
 * Exact mode: independent Drive delivery attribution (owner decision,
 * P0 "Exact Continuous Research Loop").
 *
 * In exact mode the researcher gets the coordinator's prompt and nothing else:
 * no expected file name, no folder, no receipt request. A delivery is
 * therefore found by READ-ONLY Drive search alone, never by what a researcher
 * says. A coordinator may include a unique BIA-DELIVERY-ID line in its exact
 * prompt. For these prompts the matching fresh file name AND document marker
 * independently identify the assignment, even with overlapping windows.
 * Otherwise the legacy attribution rules below apply:
 *
 *  1. Per-researcher submission folder (when the project's verification
 *     scope names one for the researcher): the files in that folder (and its
 *     subfolders) created after the prompt was submitted and absent from the
 *     wave's pre-dispatch baseline. Exactly one → that assignment's
 *     document. More than one → ambiguous.
 *  2. Otherwise, the project research root, by time window: a new file
 *     counts for an assignment only when its creation time falls inside that
 *     assignment's window (from submission, minus clock skew, to the end of
 *     its research plus a short grace) and inside NO other outstanding
 *     assignment's window that uses the root. Overlapping windows (parallel
 *     researchers) are ambiguous.
 *
 * Ambiguous attribution is never guessed: the assignment is held for the
 * owner with the candidate documents, and the owner picks one (the pick is
 * then checked in Drive again, see `checkOwnerPick`). Files already counted
 * for another assignment (in any project) never count again. Nothing here
 * writes to Drive.
 */
import { FOLDER_MIME, type DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { RECEIPT_LIMITS, findSections, fingerprint, listFolderComplete, revisionKey, walkAncestry, type DriveReadPort, type FolderBaseline } from '../orchestration/deliveryReceipt';
import { driveAccessDiagnostic } from './driveAccessDiagnostic';
import { temporaryReadFailure } from './readOutage';
import { AgentError, toActionError } from '../../shared/types/results';
import type { DeliveryVerificationPolicy } from '../verification/projectProfile';

/**
 * Where a project's deliveries may land. Session 03's per-project verification
 * profiles (`src/research/verification/projectScope.ts`, per-researcher
 * `submissionFolders`) plug in through `LoopEngineDeps.exactScope`; without
 * one, every researcher falls back to the research root.
 */
export interface ExactDeliveryScope {
  /** The project's Drive research root (the pool's folder, or the loop's configured folder). */
  rootFolderId: string;
  /** Researcher ID → that researcher's own submission folder, when known. */
  submissionFolders?: Readonly<Record<string, string>>;
  /** Other project folders and read-only libraries are never delivery destinations. */
  excludedFolders?: ReadonlySet<string>;
  policy?: Pick<DeliveryVerificationPolicy, 'allowSubfolders' | 'minChars' | 'expectedSections'>;
}

/** Every folder listed before dispatch. The destination check reads the same ones, so it cannot pass where the dispatch would stop. */
export const baselineFolders = (s: Pick<ExactDeliveryScope, 'rootFolderId' | 'submissionFolders'>): string[] => [s.rootFolderId, ...Object.values(s.submissionFolders ?? {})];

/**
 * Proves that configured destinations are current folders beneath the project
 * root. Metadata only: an out-of-scope folder is never listed or read.
 */
export async function exactFolderScopeProblem(
  port: Pick<DriveReadPort, 'fileMeta'>,
  scope: Pick<ExactDeliveryScope, 'rootFolderId' | 'submissionFolders' | 'excludedFolders'>,
): Promise<string | undefined> {
  const root = scope.rootFolderId;
  const folders = Object.values(scope.submissionFolders ?? {});
  const configured = new Set(folders);
  if (scope.excludedFolders?.has(root)) return 'The configured destination is reserved for another project or a read-only library.';
  if (configured.size !== folders.length || configured.has(root)) return 'Use distinct submission folders beneath the project folder.';
  const proof = new Map<string, DriveFileMeta>();
  const getFolder = async (id: string) => {
    const known = proof.get(id);
    if (known) return known;
    const meta = await port.fileMeta(id);
    if (meta.id !== id || meta.mimeType !== FOLDER_MIME || meta.trashed || (meta.parents?.length ?? 0) > 1) return undefined;
    proof.set(id, meta);
    return meta;
  };
  if (!await getFolder(root)) return 'The configured project destination is no longer a current Drive folder.';
  for (const folder of folders) {
    const seen = new Set<string>();
    let id: string | undefined = folder;
    while (id && id !== root && seen.size < RECEIPT_LIMITS.maxDepth && !seen.has(id)) {
      if (scope.excludedFolders?.has(id)) return 'A submission folder crosses another project or a read-only library. Check the project’s Drive setup.';
      if (id !== folder && configured.has(id)) return 'A submission folder is inside another researcher’s folder. Check the project’s Drive setup.';
      seen.add(id);
      id = (await getFolder(id))?.parents?.[0];
    }
    if (id !== root) return 'A submission folder is outside the authorized project folder or its ancestry could not be verified. Check the project’s Drive setup.';
  }
  return undefined;
}

export interface ExactOutstanding {
  assignmentId: string;
  researcherId: string;
  /** When the prompt was submitted. */
  dispatchedAt: number;
  /** When the research reply was finished; undefined while it still runs. */
  doneAt?: number;
  /** From the frozen coordinator prompt, not the researcher's reply. Null = malformed. */
  deliveryId?: string | null;
}

/** One standalone marker line; identical in the prompt and submitted document. */
export function deliveryIdFromPrompt(prompt: string): string | null | undefined {
  const lines = prompt.split(/\r?\n/).filter((line) => /^\s*BIA-DELIVERY-ID\s*:/i.test(line));
  if (!lines.length) return undefined;
  if (lines.length !== 1) return null;
  return /^BIA-DELIVERY-ID: ([A-Za-z0-9][A-Za-z0-9_-]{7,95})$/.exec(lines[0]!.trim())?.[1] ?? null;
}

/** Deliberately exact. A near-match must never select a different assignment. */
function deliveryNameMatches(name: string, id: string): boolean {
  return name === id || name === id + '.md' || name === id + '.txt';
}

export type ExactAttribution =
  | { status: 'verified'; file: DriveFileMeta; via: 'researcher_folder' | 'root_time_window' | 'delivery_marker'; folderId: string; contentChars?: number; contentFingerprint?: string; notes: string[] }
  | { status: 'missing'; message: string }
  | { status: 'ambiguous'; message: string; candidates: { id: string; name: string; link?: string }[] }
  | { status: 'inaccessible'; message: string; auth: boolean; temporary?: true };

export const EXACT_DELIVERY_LIMITS = {
  /** Drive writes can land a little after the research reply finished. */
  graceAfterDoneMs: 3 * 60_000,
  clockSkewMs: RECEIPT_LIMITS.clockSkewMs,
  maxDepth: 4,
  maxFiles: 2_000,
};

const createdAt = (f: DriveFileMeta) => Date.parse(f.createdTime ?? f.modifiedTime ?? '');

/** Files (not folders, not trashed) under a folder, subfolders included, up to the depth bound, created at or after `after`. */
async function listTree(port: DriveReadPort, scope: ExactDeliveryScope, folderId: string, after: number): Promise<DriveFileMeta[]> {
  const excluded = scope.excludedFolders ?? new Set<string>();
  if (excluded.has(folderId) || excluded.has(scope.rootFolderId)) throw new AgentError('PERMISSION_REQUIRED', 'The folder is outside the authorized research destination.');
  if (folderId !== scope.rootFolderId && excluded.size) {
    const folder = await port.fileMeta(folderId);
    const path = await walkAncestry(port, folder, new Set([scope.rootFolderId, ...excluded]), RECEIPT_LIMITS.maxDepth);
    if (folder.id !== folderId || folder.mimeType !== FOLDER_MIME || folder.trashed || !path.ok || path.root !== scope.rootFolderId) {
      throw new AgentError('PERMISSION_REQUIRED', 'The submission folder is outside the authorized research destination.');
    }
  }
  const out: DriveFileMeta[] = [];
  let level = [folderId];
  const seen = new Set<string>();
  for (let depth = 0; level.length && depth < EXACT_DELIVERY_LIMITS.maxDepth; depth++) {
    const next: string[] = [];
    for (const id of level) {
      if (seen.has(id)) continue;
      seen.add(id);
      // Subfolders must be walked whatever their own modification time, so each level is listed whole.
      const listed = await listFolderComplete(port, id);
      if (listed.truncated) throw new AgentError('INVALID_STATE', 'Drive returned an incomplete folder listing.');
      for (const f of listed.files) {
        if (f.trashed || excluded.has(f.id)) continue;
        if (f.mimeType === FOLDER_MIME) next.push(f.id);
        else if (createdAt(f) >= after) out.push(f);
        if (out.length > EXACT_DELIVERY_LIMITS.maxFiles) throw new AgentError('INVALID_STATE', 'The Drive search exceeded its file limit.');
      }
    }
    level = next;
  }
  if (level.some((id) => !seen.has(id))) throw new AgentError('INVALID_STATE', 'The Drive search exceeded its folder depth limit.');
  return out;
}

function accessError(e: unknown): Extract<ExactAttribution, { status: 'inaccessible' }> {
  const err = toActionError(e);
  const diagnostic = driveAccessDiagnostic(err.code, err.details, 'The Google Drive document');
  return { status: 'inaccessible', message: `Google Drive could not be read. ${diagnostic.message}`, auth: diagnostic.reason === 'auth' || err.code === 'PERMISSION_REQUIRED', ...(temporaryReadFailure(err) && { temporary: true }) };
}

/**
 * Attributes new Drive documents to the outstanding assignments of a wave.
 * Only assignments whose research is finished (`doneAt`) get a verdict; the
 * others only count for the overlap test. Read-only.
 */
export async function attributeDeliveries(
  port: DriveReadPort,
  input: {
    scope: ExactDeliveryScope;
    outstanding: readonly ExactOutstanding[];
    /** Drive state before the wave's first prompt was submitted: a file listed there never counts. */
    baseline?: FolderBaseline;
    /** File IDs already counted for some assignment (this project and others). */
    claimed: ReadonlySet<string>;
    now: number;
    /** Read current text and require at least `minChars` characters. */
    content?: { minChars: number };
    /** All wave markers, including completed and not-yet-dispatched prompts. */
    deliveryIds?: readonly (string | null | undefined)[];
  },
): Promise<Map<string, ExactAttribution>> {
  const out = new Map<string, ExactAttribution>();
  const skew = EXACT_DELIVERY_LIMITS.clockSkewMs;
  const folders = input.scope.submissionFolders ?? {};
  const done = input.outstanding.filter((o) => o.doneAt !== undefined);
  if (!done.length) return out;
  if (input.baseline?.truncated) {
    for (const o of done) out.set(o.assignmentId, { status: 'inaccessible', message: 'The pre-dispatch Drive listing was incomplete. Document freshness cannot be verified.', auth: false });
    return out;
  }
  const usable = (f: DriveFileMeta) => !input.claimed.has(f.id) && !(input.baseline && Object.hasOwn(input.baseline.files, f.id));
  const verify = async (f: DriveFileMeta, o: ExactOutstanding, via: 'researcher_folder' | 'root_time_window'): Promise<ExactAttribution> => {
    const c = await checkOwnerPick(port, f.id, { scope: input.scope, researcherId: o.researcherId, dispatchedAt: o.dispatchedAt, claimed: input.claimed, baseline: input.baseline, minChars: input.content?.minChars });
    if (!c.ok) return c.failure ?? { status: 'missing', message: c.message };
    return { status: 'verified', file: c.file, via, folderId: c.folderId, contentChars: c.contentChars, contentFingerprint: c.contentFingerprint, notes: [] };
  };
  const candidatesOf = (files: DriveFileMeta[]) => files.slice(0, 10).map((f) => ({ id: f.id, name: f.name, ...(f.webViewLink && { link: f.webViewLink }) }));

  // Marked deliveries do not rely on timing exclusivity. Search the bounded
  // project root once, and never read the text of a file outside the assigned
  // folder. The complete pre-dispatch baseline remains mandatory.
  const ids = input.deliveryIds ?? input.outstanding.map((o) => o.deliveryId);
  const marked = done.filter((o) => o.deliveryId !== undefined);
  if (marked.length) {
    let candidates: DriveFileMeta[] = [];
    let listingFailure: ExactAttribution | undefined;
    if (!input.baseline || !input.baseline.folderIds.includes(input.scope.rootFolderId)) listingFailure = { status: 'inaccessible', message: 'Marked deliveries require a complete pre-dispatch baseline.', auth: false };
    else {
      try {
        candidates = await listTree(port, input.scope, input.scope.rootFolderId, Math.min(...marked.map((o) => o.dispatchedAt)) - skew);
      } catch (e) {
        listingFailure = accessError(e);
      }
    }
    for (const o of marked) {
      if (!o.deliveryId || ids.filter((id) => id === o.deliveryId).length !== 1) {
        out.set(o.assignmentId, { status: 'missing', message: 'The coordinator delivery ID is malformed or duplicated; no document can be attributed automatically.' });
        continue;
      }
      if (listingFailure) {
        out.set(o.assignmentId, listingFailure);
        continue;
      }
      const id = o.deliveryId;
      const matches = candidates.filter((f) => deliveryNameMatches(f.name, id));
      if (matches.length > 1) {
        // Do not allow an owner pick to make a duplicate invisible at the final gate.
        out.set(o.assignmentId, { status: 'missing', message: 'Multiple documents have this delivery ID. Resolve the duplicate in Drive before checking again.' });
        continue;
      }
      const f = matches[0];
      if (!f) {
        out.set(o.assignmentId, { status: 'missing', message: 'No matching document in the project folder. A provider may have saved elsewhere or failed to upload; place the marked document in the authorized folder and check again.' });
        continue;
      }
      const c = await checkOwnerPick(port, f.id, { scope: input.scope, researcherId: o.researcherId, dispatchedAt: o.dispatchedAt, claimed: input.claimed, baseline: input.baseline, minChars: input.content?.minChars ?? RECEIPT_LIMITS.minChars, deliveryId: id });
      out.set(o.assignmentId, c.ok
        ? { status: 'verified', file: c.file, via: 'delivery_marker', folderId: c.folderId, contentChars: c.contentChars, contentFingerprint: c.contentFingerprint, notes: [] }
        : c.failure ?? { status: 'missing', message: c.message });
    }
  }
  const unreserved = (f: DriveFileMeta) => !ids.some((id) => typeof id === 'string' && deliveryNameMatches(f.name, id));
  // 1. Per-researcher submission folders.
  for (const o of done.filter((o) => o.deliveryId === undefined)) {
    const folderId = folders[o.researcherId];
    if (!folderId) continue;
    let files: DriveFileMeta[];
    try {
      files = (await listTree(port, input.scope, folderId, o.dispatchedAt - skew)).filter(usable).filter(unreserved);
    } catch (e) {
      out.set(o.assignmentId, accessError(e));
      continue;
    }
    if (!files.length) out.set(o.assignmentId, { status: 'missing', message: "No new document in the researcher's submission folder yet." });
    else if (files.length > 1) out.set(o.assignmentId, { status: 'ambiguous', message: `${files.length} new documents in the researcher's submission folder: pick the one that belongs to this assignment.`, candidates: candidatesOf(files) });
    else {
      const file = files[0]!;
      // A folder is not proof of authorship if another outstanding unmarked
      // assignment uses the same folder (or contains this file in its own
      // folder). Include researchers still working or not yet due for a check.
      const competing = new Set(input.outstanding
        .filter((other) => other.assignmentId !== o.assignmentId &&
          other.deliveryId === undefined && createdAt(file) >= other.dispatchedAt - skew)
        .map((other) => folders[other.researcherId])
        .filter((id): id is string => !!id));
      const overlap = competing.size ? await walkAncestry(port, file, competing, EXACT_DELIVERY_LIMITS.maxDepth) : undefined;
      if (overlap?.ok) {
        out.set(o.assignmentId, { status: 'ambiguous', message: 'A new document is inside more than one outstanding researcher\'s submission scope. Confirm its assignment or use distinct submission folders or exact delivery IDs.', candidates: candidatesOf(files) });
      } else if (overlap && !overlap.ok && overlap.inaccessible) {
        out.set(o.assignmentId, { status: 'inaccessible', message: 'Google Drive could not verify the competing submission folder.', auth: overlap.inaccessible.reason === 'auth', ...(overlap.inaccessible.temporary && { temporary: true }) });
      } else out.set(o.assignmentId, await verify(file, o, 'researcher_folder'));
    }
  }

  // 2. The project root, by time window, for researchers without their own folder.
  const rooted = input.outstanding.filter((o) => !folders[o.researcherId]);
  const rootedDone = rooted.filter((o) => o.doneAt !== undefined && o.deliveryId === undefined);
  if (!rootedDone.length) return out;
  const since = Math.min(...rooted.map((o) => o.dispatchedAt)) - skew;
  let files: DriveFileMeta[];
  try {
    files = (await listTree(port, input.scope, input.scope.rootFolderId, since)).filter(usable).filter(unreserved);
  } catch (e) {
    for (const o of rootedDone) out.set(o.assignmentId, accessError(e));
    return out;
  }
  // A file inside a researcher's own submission folder belongs to that folder's check, not to the root.
  const ownFolderIds = new Set(Object.values(folders));
  if (ownFolderIds.size) {
    const kept: DriveFileMeta[] = [];
    for (const f of files) {
      const a = await walkAncestry(port, f, ownFolderIds, EXACT_DELIVERY_LIMITS.maxDepth).catch(() => ({ ok: false as const }));
      if (!a.ok) kept.push(f);
    }
    files = kept;
  }
  const inWindow = (f: DriveFileMeta, o: ExactOutstanding) => {
    const t = createdAt(f);
    return t >= o.dispatchedAt - skew && t <= (o.doneAt ?? input.now) + EXACT_DELIVERY_LIMITS.graceAfterDoneMs;
  };
  for (const o of rootedDone) {
    const mine = files.filter((f) => inWindow(f, o));
    if (!mine.length) {
      out.set(o.assignmentId, { status: 'missing', message: 'No new document in the project research folder yet.' });
      continue;
    }
    const exclusive = mine.filter((f) => !rooted.some((x) => x.assignmentId !== o.assignmentId && inWindow(f, x)));
    if (exclusive.length === 1 && mine.length === 1) {
      out.set(o.assignmentId, await verify(exclusive[0]!, o, 'root_time_window'));
      continue;
    }
    const overlap = mine.length !== exclusive.length;
    out.set(o.assignmentId, {
      status: 'ambiguous',
      message: overlap
        ? `${mine.length} new document(s) in the project research folder were created while other researchers were also working, so none can be attributed to this assignment without you. Pick the right one, or configure a submission folder per researcher.`
        : `${mine.length} new documents in the project research folder were created during this research: pick the one that belongs to this assignment.`,
      candidates: candidatesOf(mine),
    });
  }
  return out;
}

/**
 * The owner picked the document for an assignment: it is still checked in
 * Drive. The same checks apply to automatic attribution and the final
 * wave gate. Selecting a document changes only its attribution.
 */
export async function checkOwnerPick(
  port: DriveReadPort,
  fileId: string,
  input: { scope: ExactDeliveryScope; researcherId: string; dispatchedAt: number; claimed?: ReadonlySet<string>; baseline?: FolderBaseline; minChars?: number; deliveryId?: string | null },
): Promise<{ ok: true; file: DriveFileMeta; folderId: string; contentChars?: number; contentFingerprint?: string } | { ok: false; message: string; failure?: Extract<ExactAttribution, { status: 'inaccessible' }> }> {
  if (input.deliveryId === null || (input.deliveryId !== undefined && (!input.baseline || !input.baseline.folderIds.includes(input.scope.rootFolderId) || input.baseline.takenAt > input.dispatchedAt))) return { ok: false, message: 'A valid delivery ID and complete baseline are required.' };
  if (input.claimed?.has(fileId)) return { ok: false, message: 'That document already counts for another assignment.' };
  if (input.baseline?.truncated || (input.baseline && Object.hasOwn(input.baseline.files, fileId))) return { ok: false, message: 'That document cannot be verified as new against the pre-dispatch Drive listing.' };
  try {
    const file = await port.fileMeta(fileId);
    if (file.id !== fileId || file.trashed || file.mimeType === FOLDER_MIME) return { ok: false, message: 'Drive did not return a current document with that file ID.' };
    const own = input.scope.submissionFolders?.[input.researcherId];
    const folderId = own ?? input.scope.rootFolderId;
    if (file.parents?.length !== 1) return { ok: false, message: 'The document does not have a single Drive parent.' };
    const excluded = input.scope.excludedFolders ?? new Set<string>();
    const ancestry = await walkAncestry(port, file, new Set([input.scope.rootFolderId, ...excluded]), RECEIPT_LIMITS.maxDepth);
    const otherFolders = new Set(Object.values(input.scope.submissionFolders ?? {}).filter((id) => id !== own));
    if (!ancestry.ok || ancestry.root !== input.scope.rootFolderId || excluded.has(ancestry.root) || !ancestry.chain.includes(folderId) || ancestry.chain.some((id) => otherFolders.has(id))) {
      return { ok: false, message: 'That document is not inside the authorized submission folder.' };
    }
    if (input.scope.policy?.allowSubfolders === false && ancestry.chain[0] !== folderId) return { ok: false, message: 'The project requires the document directly in its submission folder.' };
    const created = input.deliveryId === undefined ? createdAt(file) : Date.parse(file.createdTime ?? '');
    if (!Number.isFinite(created) || created < input.dispatchedAt - EXACT_DELIVERY_LIMITS.clockSkewMs) return { ok: false, message: 'That document was created before the prompt was submitted or has no creation time.' };
    if (input.deliveryId !== undefined && !deliveryNameMatches(file.name, input.deliveryId)) return { ok: false, message: 'The document name does not match the coordinator delivery ID.' };
    if (input.minChars === undefined && input.deliveryId === undefined) return { ok: true, file, folderId };

    const content = await port.readText(file);
    const contentChars = content.trim().length;
    if (input.deliveryId !== undefined && deliveryIdFromPrompt(content) !== input.deliveryId) return { ok: false, message: 'The document is missing the exact coordinator delivery ID, or has conflicting markers.' };
    const minChars = Math.max(input.minChars ?? RECEIPT_LIMITS.minChars, input.scope.policy?.minChars ?? 0);
    if (contentChars < minChars) return { ok: false, message: `"${file.name}" has ${contentChars} characters, fewer than ${minChars}: still being written, or empty.` };
    const sections = input.scope.policy?.expectedSections ?? [];
    if (findSections(content, sections).length !== sections.length) return { ok: false, message: `"${file.name}" is missing one or more required document sections.` };
    const after = await port.fileMeta(fileId);
    if (after.id !== file.id || after.trashed || after.mimeType !== file.mimeType || after.name !== file.name || revisionKey(after) !== revisionKey(file) || after.parents?.join('/') !== file.parents?.join('/')) {
      return { ok: false, message: `"${file.name}" changed while Drive content was being checked.` };
    }
    return { ok: true, file: after, folderId, contentChars, contentFingerprint: await fingerprint(content) };
  } catch (e) {
    const failure = accessError(e);
    return { ok: false, message: failure.message, failure };
  }
}

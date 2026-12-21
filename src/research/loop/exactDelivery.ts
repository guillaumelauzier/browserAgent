/**
 * Exact mode: independent Drive delivery attribution (owner decision,
 * P0 "Exact Continuous Research Loop").
 *
 * In exact mode the researcher gets the coordinator's prompt and nothing else:
 * no expected file name, no folder, no receipt request. A delivery is
 * therefore found by READ-ONLY Drive search alone, never by what a researcher
 * says, and attributed to an assignment as follows:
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
  policy?: Pick<DeliveryVerificationPolicy, 'allowSubfolders' | 'minChars' | 'expectedSections'>;
}

export interface ExactOutstanding {
  assignmentId: string;
  researcherId: string;
  /** When the prompt was submitted. */
  dispatchedAt: number;
  /** When the research reply was finished; undefined while it still runs. */
  doneAt?: number;
}

export type ExactAttribution =
  | { status: 'verified'; file: DriveFileMeta; via: 'researcher_folder' | 'root_time_window'; folderId: string; contentChars?: number; contentFingerprint?: string; notes: string[] }
  | { status: 'missing'; message: string }
  | { status: 'ambiguous'; message: string; candidates: { id: string; name: string; link?: string }[] }
  | { status: 'inaccessible'; message: string; auth: boolean };

export const EXACT_DELIVERY_LIMITS = {
  /** Drive writes can land a little after the research reply finished. */
  graceAfterDoneMs: 3 * 60_000,
  clockSkewMs: RECEIPT_LIMITS.clockSkewMs,
  maxDepth: 4,
  maxFiles: 2_000,
};

const createdAt = (f: DriveFileMeta) => Date.parse(f.createdTime ?? f.modifiedTime ?? '');

/** Files (not folders, not trashed) under a folder, subfolders included, up to the depth bound, created at or after `after`. */
async function listTree(port: DriveReadPort, folderId: string, after: number): Promise<DriveFileMeta[]> {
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
        if (f.trashed) continue;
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
  return { status: 'inaccessible', message: `Google Drive could not be read: ${err.message}`, auth: err.code === 'AUTH_REQUIRED' || err.code === 'PERMISSION_REQUIRED' };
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

  // 1. Per-researcher submission folders.
  for (const o of done) {
    const folderId = folders[o.researcherId];
    if (!folderId) continue;
    let files: DriveFileMeta[];
    try {
      files = (await listTree(port, folderId, o.dispatchedAt - skew)).filter(usable);
    } catch (e) {
      out.set(o.assignmentId, accessError(e));
      continue;
    }
    if (!files.length) out.set(o.assignmentId, { status: 'missing', message: "No new document in the researcher's submission folder yet." });
    else if (files.length > 1) out.set(o.assignmentId, { status: 'ambiguous', message: `${files.length} new documents in the researcher's submission folder: pick the one that belongs to this assignment.`, candidates: candidatesOf(files) });
    else out.set(o.assignmentId, await verify(files[0]!, o, 'researcher_folder'));
  }

  // 2. The project root, by time window, for researchers without their own folder.
  const rooted = input.outstanding.filter((o) => !folders[o.researcherId]);
  const rootedDone = rooted.filter((o) => o.doneAt !== undefined);
  if (!rootedDone.length) return out;
  const since = Math.min(...rooted.map((o) => o.dispatchedAt)) - skew;
  let files: DriveFileMeta[];
  try {
    files = (await listTree(port, input.scope.rootFolderId, since)).filter(usable);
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
  input: { scope: ExactDeliveryScope; researcherId: string; dispatchedAt: number; claimed?: ReadonlySet<string>; baseline?: FolderBaseline; minChars?: number },
): Promise<{ ok: true; file: DriveFileMeta; folderId: string; contentChars?: number; contentFingerprint?: string } | { ok: false; message: string; failure?: Extract<ExactAttribution, { status: 'inaccessible' }> }> {
  if (input.claimed?.has(fileId)) return { ok: false, message: 'That document already counts for another assignment.' };
  if (input.baseline?.truncated || (input.baseline && Object.hasOwn(input.baseline.files, fileId))) return { ok: false, message: 'That document cannot be verified as new against the pre-dispatch Drive listing.' };
  try {
    const file = await port.fileMeta(fileId);
    if (file.id !== fileId || file.trashed || file.mimeType === FOLDER_MIME) return { ok: false, message: 'Drive did not return a current document with that file ID.' };
    const own = input.scope.submissionFolders?.[input.researcherId];
    const folderId = own ?? input.scope.rootFolderId;
    const ancestry = await walkAncestry(port, file, new Set([folderId]), EXACT_DELIVERY_LIMITS.maxDepth);
    const otherFolders = new Set(Object.values(input.scope.submissionFolders ?? {}));
    if (!ancestry.ok || (!own && ancestry.chain.some((id) => otherFolders.has(id)))) return { ok: false, message: 'That document is not inside the authorized submission folder.' };
    if (input.scope.policy?.allowSubfolders === false && ancestry.chain.length > 1) return { ok: false, message: 'The project requires the document directly in its submission folder.' };
    const created = createdAt(file);
    if (!Number.isFinite(created) || created < input.dispatchedAt - EXACT_DELIVERY_LIMITS.clockSkewMs) return { ok: false, message: 'That document was created before the prompt was submitted or has no creation time.' };
    if (input.minChars === undefined) return { ok: true, file, folderId };

    const content = await port.readText(file);
    const contentChars = content.trim().length;
    const minChars = Math.max(input.minChars, input.scope.policy?.minChars ?? 0);
    if (contentChars < minChars) return { ok: false, message: `"${file.name}" has ${contentChars} characters, fewer than ${minChars}: still being written, or empty.` };
    const sections = input.scope.policy?.expectedSections ?? [];
    if (findSections(content, sections).length !== sections.length) return { ok: false, message: `"${file.name}" is missing one or more required document sections.` };
    const after = await port.fileMeta(fileId);
    if (after.id !== file.id || after.trashed || after.mimeType !== file.mimeType || revisionKey(after) !== revisionKey(file) || after.parents?.join('/') !== file.parents?.join('/')) {
      return { ok: false, message: `"${file.name}" changed while Drive content was being checked.` };
    }
    return { ok: true, file: after, folderId, contentChars, contentFingerprint: await fingerprint(content) };
  } catch (e) {
    const failure = accessError(e);
    return { ok: false, message: failure.message, failure };
  }
}

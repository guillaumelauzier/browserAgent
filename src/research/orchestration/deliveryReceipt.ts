/**
 * Assignment delivery receipts with independent Drive content checks (#37).
 *
 * Extends the #22 publication verifier (../loop/DriveVerifier.ts) for v2
 * assignments (#35). A researcher's delivery report is untrusted model output
 * and only ever a pointer: a delivery counts only when read-only Drive APIs
 * show a document that
 *
 *  - exists, is not trashed and is not a folder;
 *  - sits in the assignment's authorized folder or one of its subfolders
 *    (ancestry walked with `fileMeta`, at most `maxDepth` levels);
 *  - changed after dispatch, and — when it already existed in the pre-dispatch
 *    baseline — has a different revision than the baseline;
 *  - is not claimed by another assignment's receipt;
 *  - (content mode) is not empty, contains the assignment's marker, every
 *    expected section heading and every expected evidence ID.
 *
 * The result is a `DeliveryReceipt` binding project, wave, assignment, file,
 * parent, ancestry, revision and a SHA-256 content fingerprint.
 * `recheckReceipt` re-reads the file before "Next" (#38) and reports files
 * that were moved, changed, trashed or became inaccessible.
 *
 * Nothing here writes to Drive. Access errors (auth, 403, 404 of the folder)
 * are `inaccessible`, never verified.
 */
import type { DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { FOLDER_MIME } from '../../integrations/google-drive/DriveClient';
import { AgentError, toActionError } from '../../shared/types/results';
import type { AssignmentV2, DeliveryReportV2 } from './assignmentProtocol';

/** Read-only Drive access. `DriveClient` satisfies it. */
export interface DriveReadPort {
  fileMeta(id: string): Promise<DriveFileMeta>;
  listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]>;
  readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string>;
}

export const RECEIPT_SCHEMA = 1 as const;

export const RECEIPT_LIMITS = {
  /** Folder levels walked up from a file to its authorized folder. */
  maxDepth: 8,
  /** Minimum characters of text (trimmed) for a delivered document. */
  minChars: 200,
  /** Files recorded per baseline (subfolders included). */
  maxBaselineFiles: 2_000,
  /** Name-matched candidates read during a folder search. */
  maxCandidates: 10,
  /** Drive's clock and ours can differ a little. */
  clockSkewMs: 5 * 60_000,
};

export interface FileRevision {
  version?: string;
  headRevisionId?: string;
  modifiedTime: string;
}

export interface DeliveryReceipt {
  schema: typeof RECEIPT_SCHEMA;
  projectId: string;
  waveId: string;
  assignmentId: string;
  agentId: string;
  fileId: string;
  name: string;
  mimeType: string;
  /** Direct parent folder at verification time. */
  parentId: string;
  /** Folder chain from the direct parent up to (and including) the authorized folder. */
  ancestry: string[];
  /** The authorized folder the ancestry reached. */
  authorizedFolderId: string;
  revision: FileRevision;
  /** `v:<version>`, else `h:<headRevisionId>`, else `m:<modifiedTime>`. */
  revisionKey: string;
  /** SHA-256 hex of the document text; absent for metadata-only receipts. */
  contentFingerprint?: string;
  contentChars?: number;
  /** The assignment's content marker (the assignment ID unless configured). */
  marker: string;
  sectionsFound: string[];
  /** Evidence IDs the assignment expects (#35 `evidence_ids`). */
  evidenceIds: string[];
  evidenceIdsFound: string[];
  verifiedAt: number;
  /** `drive_api` for every receipt made here; `user_attested` only for owner-entered records. */
  method: 'drive_api' | 'user_attested';
  /** `checked` when the text was read and matched; `metadata_only` otherwise. */
  content: 'checked' | 'metadata_only';
}

export interface FolderBaseline {
  /** The authorized folders listed (subfolders are included in `files`). */
  folderIds: string[];
  takenAt: number;
  /** File ID → revision key before dispatch. */
  files: Record<string, string>;
  /** True when the listing hit `maxBaselineFiles` or `maxDepth`: unlisted pre-existing files are judged on modifiedTime and content only. */
  truncated: boolean;
}

export type BaselineResult = { ok: true; baseline: FolderBaseline } | { ok: false; reason: InaccessibleReason; message: string };

export type InaccessibleReason = 'auth' | 'denied' | 'not_found' | 'error';

export type RejectReason =
  | 'trashed'
  | 'not_document'
  | 'wrong_folder'
  | 'duplicate'
  | 'stale'
  | 'empty'
  | 'marker_missing'
  | 'sections_missing'
  | 'evidence_missing'
  | 'report_mismatch'
  | 'unauthorized_folder';

export type DeliveryCheck =
  | { status: 'verified'; receipt: DeliveryReceipt; notes: string[] }
  /** Nothing qualifying yet (or the file is still changing): keep waiting. A "published" claim without a file lands here. */
  | { status: 'missing'; reason: 'no_file' | 'reported_file_not_found' | 'changing'; message: string }
  /** Several documents qualify: the owner picks, nothing is guessed. */
  | { status: 'ambiguous'; message: string; candidates: { id: string; name: string }[] }
  | { status: 'rejected'; reason: RejectReason; message: string; fileId?: string }
  | { status: 'inaccessible'; reason: InaccessibleReason; message: string };

export interface VerifyDeliveryInput {
  projectId: string;
  waveId: string;
  assignment: Pick<AssignmentV2, 'assignmentId' | 'agentId' | 'expectedFile' | 'driveFolderId' | 'evidenceIds'>;
  /** The researcher's claim: a pointer only. */
  report?: DeliveryReportV2;
  /** When the assignment was sent. */
  dispatchedAt: number;
  /** Taken with `baselineFolder` before dispatch. */
  baseline: FolderBaseline;
  /** Folders this project may publish into; the assignment's folder must be one. */
  authorizedFolderIds: readonly string[];
  /** Text that must appear in the document; defaults to the assignment ID. */
  marker?: string;
  /** Section headings the document must contain. */
  expectedSections?: readonly string[];
  /** Read and check the text (default true). False yields a `metadata_only` receipt. */
  checkContent?: boolean;
  minChars?: number;
  maxDepth?: number;
  /** Receipts already issued (other assignments' files cannot be reused). */
  receipts: readonly Pick<DeliveryReceipt, 'fileId' | 'assignmentId'>[];
  now?: () => number;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function revisionOf(f: Pick<DriveFileMeta, 'version' | 'headRevisionId' | 'modifiedTime'>): FileRevision {
  return { ...(f.version && { version: f.version }), ...(f.headRevisionId && { headRevisionId: f.headRevisionId }), modifiedTime: f.modifiedTime ?? '' };
}

export function revisionKey(f: Pick<DriveFileMeta, 'version' | 'headRevisionId' | 'modifiedTime'>): string {
  if (f.version) return `v:${f.version}`;
  if (f.headRevisionId) return `h:${f.headRevisionId}`;
  return `m:${f.modifiedTime ?? ''}`;
}

/** SHA-256 of the text, lowercase hex (Web Crypto; available in the extension and in Node). */
export async function fingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ID appears as a whole token: "EV-1" does not match inside "EV-10" or "XEV-1". */
export function containsId(text: string, id: string): boolean {
  if (!id) return false;
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(id)}(?![A-Za-z0-9_-])`, 'i').test(text);
}

const normHeading = (s: string) =>
  s
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*(?:\d+(?:\.\d+)*[.)]?|[IVXLC]+\.)\s+/i, '')
    .replace(/[\s:.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * Section headings present in the text. A heading matches a line that is the
 * heading itself, optionally with Markdown `#`s, numbering or a trailing colon
 * (Google Docs export headings as plain lines).
 */
export function findSections(text: string, sections: readonly string[]): string[] {
  const lines = new Set(text.split(/\r?\n/).map(normHeading).filter(Boolean));
  return sections.filter((s) => lines.has(normHeading(s)));
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(md|markdown|txt|docx?|pdf|gdoc)$/i, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .trim();

function nameMatches(name: string, a: VerifyDeliveryInput['assignment']): boolean {
  const n = normName(name);
  // In names, "W-001-A1-Report" names W-001-A1 (but "W-001-A10" does not).
  return n === normName(a.expectedFile) || new RegExp(`(?<![a-z0-9])${escapeRe(a.assignmentId.toLowerCase())}(?![a-z0-9])`).test(n);
}

function classify(e: unknown, what: string): { reason: InaccessibleReason; message: string } {
  const err = e instanceof AgentError ? e : toActionError(e);
  if (err.code === 'AUTH_REQUIRED') return { reason: 'auth', message: 'Connect Google Drive so deliveries can be checked.' };
  if (err.code === 'NOT_FOUND') return { reason: 'not_found', message: `${what} was not found, or this Google account cannot see it.` };
  const status = (err as { details?: { status?: number } }).details?.status;
  if (status === 403) return { reason: 'denied', message: `${what} cannot be read with this Google account.` };
  return { reason: 'error', message: `${what} could not be checked: ${err.message}` };
}

type Ancestry = { ok: true; chain: string[]; root: string } | { ok: false; trashed?: boolean; inaccessible?: { reason: InaccessibleReason; message: string } };

/**
 * Walks parents from `file` until one of `roots` is reached. Only the first
 * parent is followed (Drive files have a single parent since 2020). An
 * ancestor that cannot be read means the ancestry is not proven; an auth
 * failure is reported as inaccessible.
 */
export async function walkAncestry(port: Pick<DriveReadPort, 'fileMeta'>, file: Pick<DriveFileMeta, 'parents'>, roots: ReadonlySet<string>, maxDepth: number): Promise<Ancestry> {
  const chain: string[] = [];
  let parent = file.parents?.[0];
  for (let depth = 0; parent && depth < maxDepth; depth++) {
    if (chain.includes(parent)) return { ok: false };
    chain.push(parent);
    if (roots.has(parent)) return { ok: true, chain, root: parent };
    let meta: DriveFileMeta;
    try {
      meta = await port.fileMeta(parent);
    } catch (e) {
      const c = classify(e, 'A parent folder');
      return c.reason === 'auth' ? { ok: false, inaccessible: c } : { ok: false };
    }
    if (meta.trashed) return { ok: false, trashed: true };
    parent = meta.parents?.[0];
  }
  return { ok: false };
}

/* ------------------------------------------------------------------ */
/* Baseline                                                            */
/* ------------------------------------------------------------------ */

/**
 * Before dispatch: records every file (and subfolder file, up to `maxDepth`)
 * in the authorized folders with its revision, so a pre-existing document can
 * satisfy an assignment only if its revision changed after dispatch and its
 * content carries the assignment's marker.
 */
export async function baselineFolder(port: Pick<DriveReadPort, 'listFolder'>, folderIds: readonly string[], now: number, opts: { maxDepth?: number; maxFiles?: number } = {}): Promise<BaselineResult> {
  const maxDepth = opts.maxDepth ?? RECEIPT_LIMITS.maxDepth;
  const maxFiles = opts.maxFiles ?? RECEIPT_LIMITS.maxBaselineFiles;
  const files: Record<string, string> = {};
  let count = 0;
  let truncated = false;
  const seen = new Set<string>();
  let level = [...new Set(folderIds)];
  try {
    for (let depth = 0; level.length; depth++) {
      if (depth >= maxDepth) {
        truncated = true;
        break;
      }
      const next: string[] = [];
      for (const folder of level) {
        if (seen.has(folder)) continue;
        seen.add(folder);
        const listed = await port.listFolder(folder);
        // DriveClient lists at most 100 entries per folder.
        if (listed.length >= 100) truncated = true;
        for (const f of listed) {
          if (f.mimeType === FOLDER_MIME) {
            next.push(f.id);
            continue;
          }
          if (count >= maxFiles) {
            truncated = true;
            continue;
          }
          files[f.id] = revisionKey(f);
          count++;
        }
      }
      level = next;
    }
  } catch (e) {
    return { ok: false, ...classify(e, 'The authorized Drive folder') };
  }
  return { ok: true, baseline: { folderIds: [...new Set(folderIds)], takenAt: now, files, truncated } };
}

/* ------------------------------------------------------------------ */
/* Verification                                                        */
/* ------------------------------------------------------------------ */

type Judged = { ok: true; file: DriveFileMeta; chain: string[]; root: string } | { ok: false; check: Exclude<DeliveryCheck, { status: 'verified' }> };

async function judgeMeta(port: DriveReadPort, f: DriveFileMeta, input: VerifyDeliveryInput, maxDepth: number): Promise<Judged> {
  const a = input.assignment;
  const reject = (reason: RejectReason, message: string): Judged => ({ ok: false, check: { status: 'rejected', reason, message, fileId: f.id } });
  const label = `"${f.name || f.id}"`;
  if (f.trashed) return reject('trashed', `${label} is in the trash.`);
  if (f.mimeType === FOLDER_MIME) return reject('not_document', `${label} is a folder, not a document.`);
  const anc = await walkAncestry(port, f, new Set([a.driveFolderId]), maxDepth);
  if (!anc.ok) {
    if (anc.inaccessible) return { ok: false, check: { status: 'inaccessible', ...anc.inaccessible } };
    return reject(anc.trashed ? 'trashed' : 'wrong_folder', anc.trashed ? `${label} is in a trashed folder.` : `${label} is not in the assignment's authorized Drive folder.`);
  }
  const other = input.receipts.find((r) => r.fileId === f.id && r.assignmentId.toLowerCase() !== a.assignmentId.toLowerCase());
  if (other) return reject('duplicate', `${label} already counts for assignment ${other.assignmentId}.`);
  const modified = Date.parse(f.modifiedTime ?? '');
  if (!Number.isFinite(modified) || modified < input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs) return reject('stale', `${label} was last changed before the assignment was sent.`);
  const before = input.baseline.files[f.id];
  if (before !== undefined && before === revisionKey(f)) return reject('stale', `${label} has the same revision as before the assignment was sent.`);
  if (!f.mimeType?.startsWith('application/vnd.google-apps.') && f.size !== undefined && Number(f.size) === 0) return reject('empty', `${label} is empty.`);
  return { ok: true, file: f, chain: anc.chain, root: anc.root };
}

async function judgeContent(port: DriveReadPort, j: Extract<Judged, { ok: true }>, input: VerifyDeliveryInput, now: number): Promise<{ ok: true; receipt: DeliveryReceipt } | { ok: false; check: Exclude<DeliveryCheck, { status: 'verified' }> }> {
  const a = input.assignment;
  const f = j.file;
  const label = `"${f.name || f.id}"`;
  const marker = input.marker ?? a.assignmentId;
  const base = {
    schema: RECEIPT_SCHEMA,
    projectId: input.projectId,
    waveId: input.waveId,
    assignmentId: a.assignmentId,
    agentId: a.agentId,
    fileId: f.id,
    name: f.name,
    mimeType: f.mimeType ?? '',
    parentId: j.chain[0]!,
    ancestry: j.chain,
    authorizedFolderId: j.root,
    revision: revisionOf(f),
    revisionKey: revisionKey(f),
    marker,
    evidenceIds: [...a.evidenceIds],
    verifiedAt: now,
    method: 'drive_api' as const,
  };
  if (input.checkContent === false) return { ok: true, receipt: { ...base, sectionsFound: [], evidenceIdsFound: [], content: 'metadata_only' } };

  const reject = (reason: RejectReason, message: string) => ({ ok: false as const, check: { status: 'rejected' as const, reason, message, fileId: f.id } });
  let text: string;
  try {
    text = await port.readText(f);
  } catch (e) {
    return { ok: false, check: { status: 'inaccessible', ...classify(e, `The text of ${label}`) } };
  }
  const chars = text.trim().length;
  const minChars = input.minChars ?? RECEIPT_LIMITS.minChars;
  if (chars < minChars) return reject('empty', `${label} has only ${chars} characters of text (at least ${minChars} expected).`);
  if (!containsId(text, marker)) return reject('marker_missing', `${label} does not mention ${marker}, so it cannot be tied to this assignment.`);
  const sections = input.expectedSections ?? [];
  const sectionsFound = findSections(text, sections);
  const lostSections = sections.filter((s) => !sectionsFound.includes(s));
  if (lostSections.length) return reject('sections_missing', `${label} lacks section(s): ${lostSections.slice(0, 5).join(', ')}.`);
  const evidenceIdsFound = a.evidenceIds.filter((id) => containsId(text, id));
  const lostEvidence = a.evidenceIds.filter((id) => !evidenceIdsFound.includes(id));
  if (lostEvidence.length) return reject('evidence_missing', `${label} lacks evidence ID(s): ${lostEvidence.slice(0, 10).join(', ')}.`);

  // The file must not have changed while it was being read.
  let after: DriveFileMeta;
  try {
    after = await port.fileMeta(f.id);
  } catch (e) {
    return { ok: false, check: { status: 'inaccessible', ...classify(e, label) } };
  }
  if (revisionKey(after) !== base.revisionKey || after.trashed || after.parents?.[0] !== base.parentId) {
    return { ok: false, check: { status: 'missing', reason: 'changing', message: `${label} changed while it was being checked; check again shortly.` } };
  }
  return { ok: true, receipt: { ...base, contentFingerprint: await fingerprint(text), contentChars: chars, sectionsFound, evidenceIdsFound, content: 'checked' } };
}

/**
 * Independently verifies one assignment's delivery in Drive. The report, if
 * any, only points at a file; without one the assignment's folder is searched
 * for files named for the assignment that changed after dispatch.
 */
export async function verifyDelivery(port: DriveReadPort, input: VerifyDeliveryInput): Promise<DeliveryCheck> {
  const a = input.assignment;
  const now = (input.now ?? Date.now)();
  const maxDepth = input.maxDepth ?? RECEIPT_LIMITS.maxDepth;
  const notes: string[] = [];
  if (!input.authorizedFolderIds.includes(a.driveFolderId)) return { status: 'rejected', reason: 'unauthorized_folder', message: "The assignment's Drive folder is not authorized for this project." };
  const r = input.report;
  if (r) {
    if (r.assignmentId.toLowerCase() !== a.assignmentId.toLowerCase() || (r.agentId && r.agentId !== a.agentId) || (r.waveId && r.waveId !== input.waveId)) {
      return { status: 'rejected', reason: 'report_mismatch', message: 'The delivery report names a different assignment, researcher or wave.' };
    }
  }

  // 1. The reported file, if any.
  if (r?.fileId) {
    let f: DriveFileMeta | undefined;
    try {
      f = await port.fileMeta(r.fileId);
    } catch (e) {
      const c = classify(e, 'The reported document');
      if (c.reason !== 'not_found') return { status: 'inaccessible', ...c };
      notes.push(`${c.message} Searching the assignment folder instead.`);
    }
    if (f) {
      const j = await judgeMeta(port, f, input, maxDepth);
      if (!j.ok) return j.check;
      const c = await judgeContent(port, j, input, now);
      return c.ok ? { status: 'verified', receipt: c.receipt, notes } : c.check;
    }
  }

  // 2. Search the assignment's folder (direct children) for name-matched files.
  let listed: DriveFileMeta[];
  try {
    listed = await port.listFolder(a.driveFolderId, new Date(input.dispatchedAt - RECEIPT_LIMITS.clockSkewMs));
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, "The assignment's Drive folder") };
  }
  const named = listed.filter((f) => f.mimeType !== FOLDER_MIME && nameMatches(f.name, a)).slice(0, RECEIPT_LIMITS.maxCandidates);
  if (!named.length) {
    if (r?.fileId) return { status: 'missing', reason: 'reported_file_not_found', message: `The reported document for ${a.assignmentId} does not exist in Google Drive, and nothing named for it is in the folder.` };
    const claimed = r?.status === 'published' ? ' The researcher reported it as published, but no file was found.' : '';
    return { status: 'missing', reason: 'no_file', message: `No document for ${a.assignmentId} in the assignment folder yet.${claimed}` };
  }
  const passed: DeliveryReceipt[] = [];
  let firstProblem: Exclude<DeliveryCheck, { status: 'verified' }> | undefined;
  for (const f of named) {
    const j = await judgeMeta(port, f, input, maxDepth);
    if (!j.ok) {
      if (j.check.status === 'inaccessible') return j.check;
      firstProblem ??= j.check;
      continue;
    }
    const c = await judgeContent(port, j, input, now);
    if (!c.ok) {
      if (c.check.status === 'inaccessible') return c.check;
      firstProblem ??= c.check;
      continue;
    }
    passed.push(c.receipt);
  }
  if (passed.length === 1) {
    if (r?.fileId) notes.push(`Found "${passed[0]!.name}" in the folder; the report pointed elsewhere.`);
    return { status: 'verified', receipt: passed[0]!, notes };
  }
  if (passed.length > 1) {
    return { status: 'ambiguous', message: `${passed.length} documents qualify for ${a.assignmentId}. Confirm the right one yourself.`, candidates: passed.map((p) => ({ id: p.fileId, name: p.name })) };
  }
  return firstProblem!;
}

/* ------------------------------------------------------------------ */
/* Re-check before Next                                                */
/* ------------------------------------------------------------------ */

export type RecheckResult =
  | { status: 'valid'; notes: string[] }
  | { status: 'moved'; message: string }
  | { status: 'changed'; message: string }
  | { status: 'trashed'; message: string }
  | { status: 'inaccessible'; reason: InaccessibleReason; message: string };

/**
 * Re-reads a receipt's file before "Next": it must still be in the same
 * folder chain under the same authorized folder, not trashed, and — when its
 * revision moved on — still carry the same content (same fingerprint).
 */
export async function recheckReceipt(
  receipt: DeliveryReceipt,
  port: DriveReadPort,
  opts: {
    maxDepth?: number;
    checkContent?: boolean;
    /** Permanent library folders the file may have been moved into after integration (#38); its content must be unchanged. */
    libraryFolderIds?: readonly string[];
  } = {},
): Promise<RecheckResult> {
  const label = `"${receipt.name || receipt.fileId}"`;
  let f: DriveFileMeta;
  try {
    f = await port.fileMeta(receipt.fileId);
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, label) };
  }
  if (f.trashed) return { status: 'trashed', message: `${label} is in the trash.` };
  const libraries = new Set(opts.libraryFolderIds ?? []);
  libraries.delete(receipt.authorizedFolderId);
  const anc = await walkAncestry(port, f, new Set([receipt.authorizedFolderId, ...libraries]), opts.maxDepth ?? RECEIPT_LIMITS.maxDepth);
  if (!anc.ok) {
    if (anc.inaccessible) return { status: 'inaccessible', ...anc.inaccessible };
    if (anc.trashed) return { status: 'trashed', message: `${label} is in a trashed folder.` };
    return { status: 'moved', message: `${label} is no longer in its authorized Drive folder.` };
  }
  const inLibrary = libraries.has(anc.root);
  if (!inLibrary && anc.chain.join('/') !== receipt.ancestry.join('/')) return { status: 'moved', message: `${label} was moved to another folder after it was verified.` };
  if (revisionKey(f) === receipt.revisionKey) return { status: 'valid', notes: inLibrary ? [`${label} is now in a library folder.`] : [] };
  if (inLibrary && !receipt.contentFingerprint) return { status: 'changed', message: `${label} moved to a library folder and its content cannot be compared (metadata-only receipt).` };
  if (opts.checkContent === false || !receipt.contentFingerprint) return { status: 'changed', message: `${label} changed after it was verified.` };
  let text: string;
  try {
    text = await port.readText(f);
  } catch (e) {
    return { status: 'inaccessible', ...classify(e, `The text of ${label}`) };
  }
  if ((await fingerprint(text)) !== receipt.contentFingerprint) return { status: 'changed', message: `${label}'s content changed after it was verified.` };
  return { status: 'valid', notes: [inLibrary ? `${label} is now in a library folder with identical content.` : `${label} has a new revision with identical content.`] };
}

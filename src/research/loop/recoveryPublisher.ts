/**
 * Optional writer, deliberately separate from the receipt verifier (#326).
 * The caller supplies owner-authorized, account-bound ports. No provider
 * message, link, or model output may choose the destination or a file to move.
 */
import { FOLDER_MIME, DOC_MIME, type DriveFileMeta, type DriveWriteOutcome } from '../../integrations/google-drive/DriveClient';
import { fingerprint, findSections, listFolderComplete, RECEIPT_LIMITS, type DriveReadPort, type FolderBaseline } from '../orchestration/deliveryReceipt';
import { AgentError } from '../../shared/types/results';
import { attributeDeliveries, checkOwnerPick, deliveryIdFromPrompt, type ExactDeliveryScope, type ExactOutstanding } from './exactDelivery';

export interface RecoveryIntent {
  accountId: string;
  folderId: string;
  deliveryId: string;
  fileId: string;
  operation: 'upload' | 'move';
  contentFingerprint: string;
}
export interface RecoveryWritePort {
  generateIds(count: number): Promise<string[]>;
  uploadMarkdown(meta: { name: string; parents: string[]; asDoc: false; appProperties: Record<string, string>; id: string }, markdown: string): Promise<DriveWriteOutcome>;
  moveFileWithinProject(id: string, from: string, to: string, version: string): Promise<DriveWriteOutcome>;
}
export interface RecoveryPorts {
  read: DriveReadPort;
  write: RecoveryWritePort;
  accountId: string;
  /** All other configured roots/submission/library folders and this project's library folders. */
  excludedFolders: ReadonlySet<string>;
  /** Re-read the current owner consent immediately before the side effect. */
  stillAuthorized(): Promise<boolean>;
  /** Throws when the loop was stopped or its step lease was lost. Runs before every authorization check, the last one right before the write; what it throws ends the step. */
  checkpoint?(): Promise<void>;
}
export type RecoveryResult = { status: 'placed' | 'held'; message: string };

const held = (message: string): RecoveryResult => ({ status: 'held', message });
const matches = (file: DriveFileMeta, id: string) => [id, id + '.md', id + '.txt'].includes(file.name);
const supported = (file: DriveFileMeta) => [DOC_MIME, 'text/plain', 'text/markdown'].includes(file.mimeType ?? '');
const MAX_BODY_CHARS = 200_000;
export const INLINE_RECOVERY_DIRECTIVE = 'BIA-RECOVERY: INLINE';
const BEGIN = 'BIA-RECOVERY-BEGIN', END = 'BIA-RECOVERY-END';

/** The frozen prompt must explicitly request inline-only delivery (no provider upload).
 * The complete reply must consist of one bounded block, not a partial excerpt or a URL.
 */
export function inlineRecoveryBody(prompt: string, reply: string, id: string, minChars: number, sections: readonly string[]): string | undefined {
  if (!prompt.split(/\r?\n/).includes(INLINE_RECOVERY_DIRECTIVE) || reply.length > MAX_BODY_CHARS) return;
  const lines = reply.trim().split(/\r?\n/);
  if (lines.shift() !== BEGIN || lines.pop() !== END || lines.includes(BEGIN) || lines.includes(END)) return;
  const body = lines.join('\n').trim();
  if (deliveryIdFromPrompt(body) !== id || body.length < minChars || findSections(body, sections).length !== sections.length) return;
  // A provider document pointer requires reconciliation, never another copy.
  if (/https?:\/\/(?:docs|drive)\.google\.com\//i.test(body)) return;
  return body;
}

/** Fail closed if the authorized destination no longer belongs to the project,
 * or its ancestry crosses an excluded folder or another researcher's folder.
 */
async function validDestination(ports: RecoveryPorts, scope: ExactDeliveryScope, folder: string): Promise<boolean> {
  const others = new Set(Object.values(scope.submissionFolders ?? {}).filter((f) => f !== folder));
  const seen = new Set<string>();
  let id: string | undefined = folder;
  let root = false;
  for (let n = 0; id && n < 16; n++) {
    if (seen.has(id) || ports.excludedFolders.has(id) || others.has(id)) return false;
    seen.add(id);
    const meta: DriveFileMeta = await ports.read.fileMeta(id);
    if (meta.id !== id || meta.mimeType !== FOLDER_MIME || meta.trashed || (meta.parents?.length ?? 0) > 1) return false;
    if (id === scope.rootFolderId) root = true;
    id = meta.parents?.[0];
  }
  return root && !id && folder !== scope.rootFolderId;
}

/** Complete bounded listing, including stale names and unknown creation times.
 * Never read contents of files outside this project's authorized folders.
 */
async function candidates(ports: RecoveryPorts, scope: ExactDeliveryScope, id: string): Promise<DriveFileMeta[] | undefined> {
  const found: DriveFileMeta[] = [], seen = new Set<string>();
  const queue = [{ id: scope.rootFolderId, depth: 0 }];
  let count = 0;
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next.id) || ports.excludedFolders.has(next.id) || next.depth >= 4) return;
    seen.add(next.id);
    const list = await listFolderComplete(ports.read, next.id);
    if (list.truncated) return;
    for (const f of list.files) {
      if (++count > 2000) return;
      if (f.trashed) continue;
      if (f.parents?.length !== 1 || f.parents[0] !== next.id) return;
      if (f.mimeType === FOLDER_MIME) queue.push({ id: f.id, depth: next.depth + 1 });
      else if (matches(f, id)) found.push(f);
    }
  }
  return found;
}

export async function recoverExactDelivery(ports: RecoveryPorts, input: {
  scope: ExactDeliveryScope;
  outstanding: ExactOutstanding;
  deliveryIds: readonly (string | null | undefined)[];
  baseline?: FolderBaseline;
  claimed: ReadonlySet<string>;
  prompt: string;
  reply: string;
  hasProviderLink: boolean;
  minChars: number;
  now: number;
  intent?: RecoveryIntent;
  /** Must persist the intent on the assignment before any write. */
  persist(intent: RecoveryIntent): Promise<void>;
}): Promise<RecoveryResult> {
  const { scope, outstanding: o } = input;
  const id = deliveryIdFromPrompt(input.prompt);
  const folder = scope.submissionFolders?.[o.researcherId];
  if (!id || id !== o.deliveryId || input.deliveryIds.filter((x) => x === id).length !== 1 ||
      !folder || Object.values(scope.submissionFolders ?? {}).filter((f) => f === folder).length !== 1 ||
      !input.baseline || input.baseline.truncated || input.baseline.takenAt > o.dispatchedAt ||
      !input.baseline.folderIds.includes(scope.rootFolderId) || !input.baseline.folderIds.includes(folder) || o.doneAt === undefined) {
    return held('Recovery requires a unique delivery ID, completed reply, and complete baseline of the explicitly authorized submission folder.');
  }
  const min = Math.max(input.minChars, scope.policy?.minChars ?? 0, RECEIPT_LIMITS.minChars);
  const sections = scope.policy?.expectedSections ?? [];
  const check = async () => {
    const result = (await attributeDeliveries(ports.read, { scope, outstanding: [o], deliveryIds: input.deliveryIds, baseline: input.baseline, claimed: input.claimed, now: input.now, content: { minChars: min } })).get(o.assignmentId);
    return result?.status === 'verified' ? result : undefined;
  };
  let interrupted: { error: unknown } | undefined;
  const authorized = async () => {
    try {
      await ports.checkpoint?.();
    } catch (error) {
      interrupted = { error };
      throw error;
    }
    return ports.stillAuthorized();
  };
  try {
    if (!await authorized() || !await validDestination(ports, scope, folder)) return held('The recovery destination or Google account is no longer authorized.');
    const prior = await check();
    if (input.intent) {
      const intent = input.intent;
      // No retry after a write-ahead intent, including a lost response or a crash.
      // Read-only reconciliation must match the very same reserved ID and content.
      if (intent.accountId === ports.accountId && intent.folderId === folder && intent.deliveryId === id &&
          prior?.file.id === intent.fileId && prior.contentFingerprint === intent.contentFingerprint) return { status: 'placed', message: 'Recovery placement independently verified.' };
      return held('A prior recovery may have written a file. Check Drive and resolve it before continuing; no second write was attempted.');
    }
    if (prior) return { status: 'placed', message: 'Existing delivery independently verified; nothing written.' };
    const found = await candidates(ports, scope, id);
    if (!found || found.length > 1) return held('The project listing is incomplete or the delivery name is duplicated; nothing was written.');
    let intent: RecoveryIntent;
    let markdown: string | undefined;
    let version: string | undefined;
    if (found.length === 1) {
      const file = found[0]!;
      if (!supported(file) || file.parents?.[0] !== scope.rootFolderId || !file.version) return held('An existing document needs owner reconciliation in its authorized submission folder; no copy was created.');
      // Only a document directly in the owner-configured project root can be
      // moved automatically. Never read or move a doc from My Drive or a different project.
      const c = await checkOwnerPick(ports.read, file.id, { scope: { rootFolderId: scope.rootFolderId, policy: scope.policy }, researcherId: o.researcherId,
        dispatchedAt: o.dispatchedAt, baseline: input.baseline, claimed: input.claimed, minChars: min, deliveryId: id });
      if (!c.ok || !c.contentFingerprint || c.file.version !== file.version || c.file.parents?.[0] !== scope.rootFolderId) return held('The misplaced provider document could not be independently matched; owner review is required.');
      version = file.version;
      intent = { accountId: ports.accountId, folderId: folder, deliveryId: id, fileId: file.id, operation: 'move', contentFingerprint: c.contentFingerprint };
    } else {
      if (input.hasProviderLink) return held('A provider document was reported outside the project listing. Move it into the authorized submission folder yourself or grant file-specific access; no second copy was created.');
      markdown = inlineRecoveryBody(input.prompt, input.reply, id, min, sections);
      if (!markdown) return held('No complete, explicitly requested inline-only recovery block was found. Nothing was uploaded.');
      const ids = await ports.write.generateIds(1);
      if (ids.length !== 1 || !ids[0] || input.claimed.has(ids[0]) || Object.hasOwn(input.baseline.files, ids[0])) return held('A fresh Drive file ID could not be reserved.');
      intent = { accountId: ports.accountId, folderId: folder, deliveryId: id, fileId: ids[0], operation: 'upload', contentFingerprint: await fingerprint(markdown) };
    }
    if (!await authorized() || !await validDestination(ports, scope, folder)) return held('Recovery authorization changed; nothing was written.');
    await input.persist(intent);
    if (!await validDestination(ports, scope, folder) || !await authorized()) return held('Recovery authorization or destination changed after recording intent; nothing was written.');
    const result = intent.operation === 'move'
      ? await ports.write.moveFileWithinProject(intent.fileId, scope.rootFolderId, folder, version!)
      : await ports.write.uploadMarkdown({ id: intent.fileId, name: id + '.md', parents: [folder], asDoc: false, appProperties: { biaDelivery: id } }, markdown!);
    const verified = await check();
    if (verified?.file.id === intent.fileId && verified.contentFingerprint === intent.contentFingerprint) return { status: 'placed', message: 'Recovery placement independently verified.' };
    return held(result.status === 'failed' ? 'Google refused the restricted write. Review file-specific access or place the document manually; no retry was attempted.' : 'Recovery write not independently confirmed. Check Drive before continuing; no retry was attempted.');
  } catch {
    if (interrupted) throw interrupted.error;
    return held('Recovery could not confirm Google access, placement, or persistence. Review the authorized folder; no automatic retry of a recorded intent will occur.');
  }
}

/**
 * Whether the owner may confirm `picked` for an assignment with a recovery
 * intent: the intended file itself, or another document once the intended one
 * is not in Drive (the write never landed) or is in the trash. Otherwise two
 * documents could stand for one delivery.
 */
export async function ownerPickSettlesIntent(read: Pick<DriveReadPort, 'fileMeta'>, intent: RecoveryIntent, picked: string): Promise<boolean> {
  if (picked === intent.fileId) return true;
  try {
    return !!(await read.fileMeta(intent.fileId)).trashed;
  } catch (e) {
    return e instanceof AgentError && e.code === 'NOT_FOUND';
  }
}

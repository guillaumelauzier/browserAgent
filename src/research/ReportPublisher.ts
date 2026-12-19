import { SCOPES } from '../integrations/google-sheets/GoogleAuth';
import { FOLDER_MIME, MAX_UPLOAD_BYTES, type DriveAccount, type DriveFileRef, type DriveWriteOutcome } from '../integrations/google-drive/DriveClient';
import { createLogger } from '../shared/logging/logger';
import type { AuditEntry } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import { artifactIdentity, IDENTITY_PROPS, identityAppProperties, staleReportReason, verifyDriveArtifact } from './artifactIdentity';
import type { ResearchRepository } from './ResearchRepository';
import { checkPartFile, DEFAULT_PART_LIMIT, firstHeading, fitsOneFile, indexDocument, indexFileName, PART_KEY_PROP, partAppProperties, partDocument, partFileName, reconcileParts, reservedFileUrl, splitReport, charCount, utf8Bytes, type PartLimit } from './reportParts';
import type { DriveVerification, PublicationFolder, PublicationFormat, PublishPreview, ReportPartFile, ReportPublication, ResearchArtifact } from './types';

const log = createLogger('research-publish');

export const APP_FOLDER_NAME = 'Browser Agent research';
const FOLDER_PROP = { key: 'biaFolder', value: 'research' } as const;
const KEY_PROP = IDENTITY_PROPS.key;
const DRIVE_ORIGIN = 'https://drive.google.com';
/** Stands in for a Drive file ID in the audit log (#44 G1). */
const DRIVE_ID_PLACEHOLDER = '[private:drive-id]';

export interface DriveApi {
  account(): Promise<DriveAccount>;
  findByAppProperty(key: string, value: string, mimeType?: string): Promise<DriveFileRef[]>;
  getFile(id: string): Promise<DriveFileRef>;
  createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome>;
  uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string>; id?: string }, markdown: string): Promise<DriveWriteOutcome>;
  /** Reserves file ids before upload (split reports, #7). Without it, oversize reports are refused. */
  generateIds?(count: number): Promise<string[]>;
}

export interface ReportPublisherDeps {
  repo: Pick<ResearchRepository, 'getArtifact' | 'putArtifact' | 'listArtifacts' | 'getRun'>;
  drive: DriveApi;
  /** Interactive sign-in for the drive.file scope. */
  auth: { getToken(scopes: string[], interactive?: boolean): Promise<string> };
  audit: (entry: AuditEntry) => Promise<void>;
  onChange?: (artifact: ResearchArtifact) => void;
  now?: () => number;
  newId?: () => string;
  /** How long a confirmation stays valid. */
  ttlMs?: number;
  /** Size of one Drive file before a report is split into parts (#7). Defaults to `DEFAULT_PART_LIMIT`. */
  partLimit?: Partial<PartLimit>;
}

interface Prepared {
  preview: PublishPreview;
  hash: string;
}

const isAbsent = (e: unknown) => (e instanceof AgentError && e.code === 'NOT_FOUND') || (e instanceof Error && /\b404\b/.test(e.message));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const FOLDERS: Record<PublicationFolder, string> = { root: 'My Drive', app: `My Drive › ${APP_FOLDER_NAME}` };

/** A Drive file name from the report title: no slashes or control characters, at most 120 characters. */
export function driveFileName(title: string, format: PublicationFormat): string {
  const base = title.replace(/[\p{Cc}/\\]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Research report';
  return format === 'markdown' ? `${base}.md` : base;
}

/** Only Google's own pages are linked; anything else falls back to the file's standard address. */
export function driveFileUrl(file: DriveFileRef): string {
  try {
    const u = new URL(file.webViewLink ?? '');
    if (u.protocol === 'https:' && (u.host === 'drive.google.com' || u.host === 'docs.google.com')) return u.toString();
  } catch {
    /* fall back */
  }
  return `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`;
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Publishes a research report to Google Drive, only after the user confirms
 * a preview that names the account, file and folder. The upload is one
 * request, never repeated: if its result is unclear the publication is
 * `uncertain` until `check` finds the file (by its key) or shows it is
 * missing. Every upload and check is audited.
 */
export class ReportPublisher {
  private readonly prepared = new Map<string, Prepared>();
  private readonly busy = new Set<string>();

  constructor(private readonly d: ReportPublisherDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }
  private newId() {
    return (this.d.newId ?? (() => crypto.randomUUID()))();
  }

  private partLimit(): PartLimit {
    return { ...DEFAULT_PART_LIMIT, ...this.d.partLimit };
  }

  private async artifact(id: string): Promise<ResearchArtifact> {
    const a = await this.d.repo.getArtifact(id);
    if (!a) throw new AgentError('NOT_FOUND', 'Report not found.');
    return a;
  }

  /** Refuses a report that is not its project's current, completed round (#22). */
  private async assertCurrent(a: ResearchArtifact): Promise<void> {
    if (!artifactIdentity(a)) return;
    const run = await this.d.repo.getRun(a.runId!);
    const reports = (await this.d.repo.listArtifacts()).filter((r) => r.projectId === a.projectId && r.kind === 'report');
    const reason = staleReportReason(a, run, reports);
    if (reason) throw new AgentError('INVALID_STATE', `${reason} Nothing was uploaded.`);
  }

  private static pending(a: ResearchArtifact) {
    return (a.publications ?? []).find((p) => p.state === 'sending' || p.state === 'uncertain');
  }

  private async lock<T>(artifactId: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(artifactId)) throw new AgentError('INVALID_STATE', 'This report is already being published or checked.');
    this.busy.add(artifactId);
    try {
      return await fn();
    } finally {
      this.busy.delete(artifactId);
    }
  }

  /** Signs in if needed and returns what the confirmation will show. Uploads nothing. */
  async prepare(artifactId: string): Promise<PublishPreview> {
    const a = await this.artifact(artifactId);
    if (ReportPublisher.pending(a)) throw new AgentError('INVALID_STATE', 'An earlier upload of this report has an unknown result. Check Google Drive for it first.');
    const bytes = new TextEncoder().encode(a.markdown).length;
    // Too large for one file: split into linked parts plus an index (#7), or refuse before sign-in.
    const limit = this.partLimit();
    let split: PublishPreview['split'];
    if (!fitsOneFile(a.markdown, limit)) {
      const r = splitReport(a.markdown, a.title, limit);
      const reason = !r.ok ? r.reason : !this.d.drive.generateIds ? 'Google Drive cannot reserve file ids here' : undefined;
      if (!r.ok || reason) {
        throw new AgentError('INVALID_ACTION', `The report is ${(bytes / 1048576).toFixed(1)} MB; Google Drive uploads from here are limited to ${(MAX_UPLOAD_BYTES / 1048576).toFixed(0)} MB and ${limit.maxChars.toLocaleString('en-US')} characters per file, and it cannot be split into parts (${reason}). Download it as Markdown instead.`);
      }
      const n = r.parts.length;
      const names = (f: PublicationFormat) => r.parts.map((_, i) => partFileName(a.title, i + 1, n, f));
      split = { parts: n, partBytes: r.parts.map(utf8Bytes), fileNames: { markdown: names('markdown'), doc: names('doc') }, indexNames: { markdown: indexFileName(a.title, 'markdown'), doc: indexFileName(a.title, 'doc') } };
    }
    await this.assertCurrent(a);
    await this.d.auth.getToken([SCOPES.driveFile], true);
    const account = await this.d.drive.account();
    for (const [id, p] of this.prepared) if (p.preview.expiresAt <= this.now() || p.preview.artifactId === artifactId) this.prepared.delete(id);
    const preview: PublishPreview = {
      prepareId: this.newId(),
      artifactId,
      account: { email: account.email, name: account.name },
      fileNames: { markdown: driveFileName(a.title, 'markdown'), doc: driveFileName(a.title, 'doc') },
      folders: { ...FOLDERS },
      canConvertMarkdown: account.canConvertMarkdown,
      bytes,
      publishedBefore: (a.publications ?? []).filter((p) => p.state === 'published').length,
      expiresAt: this.now() + (this.d.ttlMs ?? 10 * 60_000),
      ...(split && { split }),
    };
    this.prepared.set(preview.prepareId, { preview, hash: await sha256(a.markdown) });
    return preview;
  }

  /** Uploads the report the user confirmed, once. */
  async confirm(prepareId: string, choice: { format: PublicationFormat; folder: PublicationFolder }): Promise<ResearchArtifact> {
    const prep = this.prepared.get(prepareId);
    this.prepared.delete(prepareId); // single use
    if (!prep || prep.preview.expiresAt <= this.now()) throw new AgentError('INVALID_STATE', 'This confirmation has expired. Start publishing again.');
    if (choice.format !== 'markdown' && choice.format !== 'doc') throw new AgentError('INVALID_ACTION', 'Unknown file format.');
    if (choice.folder !== 'root' && choice.folder !== 'app') throw new AgentError('INVALID_ACTION', 'Unknown folder.');
    if (choice.format === 'doc' && !prep.preview.canConvertMarkdown) throw new AgentError('INVALID_ACTION', 'Google Drive did not offer to convert Markdown to a Google Doc. Publish the Markdown file instead.');
    const { preview } = prep;

    return this.lock(preview.artifactId, async () => {
      const a = await this.artifact(preview.artifactId);
      if (ReportPublisher.pending(a)) throw new AgentError('INVALID_STATE', 'An earlier upload of this report has an unknown result. Check Google Drive for it first.');
      if ((await sha256(a.markdown)) !== prep.hash) throw new AgentError('INVALID_STATE', 'The report changed after you reviewed it. Start publishing again.');
      await this.assertCurrent(a);
      // The upload must go to the account the user confirmed.
      const account = await this.d.drive.account();
      if (account.email !== preview.account.email) throw new AgentError('INVALID_STATE', `You are now signed in to Google as ${account.email}, not ${preview.account.email}. Nothing was uploaded. Start publishing again.`);
      if (choice.format === 'doc' && !account.canConvertMarkdown) throw new AgentError('INVALID_ACTION', 'Google Drive no longer offers to convert Markdown to a Google Doc. Publish the Markdown file instead.');
      if (preview.split) return this.publishSplit(a, preview, choice, account.email, prep.hash);

      const pub: ReportPublication = {
        target: 'drive',
        key: this.newId(),
        state: 'sending',
        account: account.email,
        fileName: preview.fileNames[choice.format],
        folder: choice.folder,
        format: choice.format,
        bytes: preview.bytes,
        startedAt: this.now(),
      };
      const identity = artifactIdentity(a);
      if (identity) pub.identity = identity;
      // Write-ahead: a restart during the upload leaves it uncertain, never forgotten.
      a.publications = [...(a.publications ?? []), pub];
      await this.save(a);

      let outcome: DriveWriteOutcome;
      try {
        const parents = choice.folder === 'app' ? await this.appFolder() : { ids: undefined };
        if ('error' in parents) outcome = { status: 'failed', message: parents.error, code: 'DATA_SOURCE_ERROR' };
        else {
          outcome = await this.d.drive.uploadMarkdown(
            { name: pub.fileName, ...(parents.ids && { parents: parents.ids }), asDoc: choice.format === 'doc', appProperties: identityAppProperties(pub.key, pub.identity) },
            a.markdown,
          );
        }
      } catch (e) {
        // Writes report their own unclear results; a throw happens before the request is sent (e.g. sign-in).
        outcome = { status: 'failed', message: `Nothing was uploaded: ${e instanceof Error ? e.message : String(e)}`, code: e instanceof AgentError ? e.code : 'INTERNAL' };
      }
      await this.settle(a, pub, outcome);
      await this.audit(a, pub, 'upload');
      return a;
    });
  }

  /** Looks up an upload whose result is unknown, by its key. Uploads nothing. */
  async check(artifactId: string, key: string): Promise<ResearchArtifact> {
    return this.lock(artifactId, async () => {
      const a = await this.artifact(artifactId);
      const pub = (a.publications ?? []).find((p) => p.key === key);
      if (!pub) throw new AgentError('NOT_FOUND', 'Upload not found.');
      if (pub.split) throw new AgentError('INVALID_ACTION', 'This report was published in parts: use Retry, which checks each part in Google Drive before uploading anything.');
      if (pub.state !== 'uncertain' && pub.state !== 'sending') return a;
      await this.d.auth.getToken([SCOPES.driveFile], true);
      const account = await this.d.drive.account();
      if (account.email !== pub.account) throw new AgentError('INVALID_STATE', `This upload went to ${pub.account}. Sign in to Google as that account to check it (now: ${account.email}).`);
      const found = await this.d.drive.findByAppProperty(KEY_PROP, key);
      const v = verifyDriveArtifact({ key, ...(pub.identity && { identity: pub.identity }) }, found, this.now());
      pub.verification = v;
      pub.finishedAt = this.now();
      const file = found.find((f) => f.id === v.fileIds[0]);
      if (v.status === 'missing') {
        Object.assign(pub, { state: 'failed', verified: false, error: 'Not found in Google Drive: the upload did not happen. You can publish again.' });
      } else if (file && (v.status === 'verified' || v.status === 'duplicate' || v.status === 'unlabelled')) {
        // The upload happened. Duplicates or unreadable labels are shown, never deleted.
        Object.assign(pub, { state: 'published', fileId: file.id, url: driveFileUrl(file), verified: v.status === 'verified' });
        if (v.status === 'verified') delete pub.error;
        else pub.error = v.detail;
      } else {
        // A file carries this key but another project, report, round or turn: it is not this upload.
        Object.assign(pub, { state: 'failed', verified: false, error: `${v.detail} Nothing was uploaded again; you can publish again.` });
        delete pub.fileId;
        delete pub.url;
      }
      await this.save(a);
      await this.audit(a, pub, 'check');
      return a;
    });
  }

  /** After a restart: uploads that were in progress have an unknown result. */
  async recover(): Promise<void> {
    for (const a of await this.d.repo.listArtifacts()) {
      const open = (a.publications ?? []).filter((p) => p.state === 'sending');
      if (!open.length) continue;
      for (const p of open) {
        p.state = 'uncertain';
        p.error = p.split ? 'The extension restarted during the upload of the parts. Retry checks each part in Google Drive and finishes the upload.' : 'The extension restarted during the upload. Check Google Drive for the file.';
      }
      await this.save(a);
    }
  }

  /* ------------------------------ split reports (#7) ------------------------------ */

  /** The exact texts uploaded: each part with its navigation, and the index. */
  private static partTexts(title: string, bodies: readonly string[], parts: readonly ReportPartFile[], index: ReportPartFile): { parts: string[]; index: string } {
    const of = bodies.length;
    return {
      parts: bodies.map((b, i) => partDocument(b, { title, part: i + 1, of, indexUrl: index.url, ...(parts[i - 1] && { prevUrl: parts[i - 1]!.url }), ...(parts[i + 1] && { nextUrl: parts[i + 1]!.url }) })),
      index: indexDocument(title, parts.map((p, i) => ({ fileName: p.fileName, url: p.url, ...(firstHeading(bodies[i]!) && { firstHeading: firstHeading(bodies[i]!)! }) }))),
    };
  }

  /**
   * Publishes an oversize report as Part 1..N plus an index. File ids are
   * reserved first and the whole ledger is written before any upload, so a
   * retry reuses the same files and a part can never be created twice.
   */
  private async publishSplit(a: ResearchArtifact, preview: PublishPreview, choice: { format: PublicationFormat; folder: PublicationFolder }, account: string, reportSha256: string): Promise<ResearchArtifact> {
    const limit = this.partLimit();
    const r = splitReport(a.markdown, a.title, limit);
    if (!r.ok || r.parts.length !== preview.split!.parts) throw new AgentError('INVALID_STATE', 'The report can no longer be cut into the parts you reviewed. Nothing was uploaded. Start publishing again.');
    const n = r.parts.length;
    let ids: string[];
    try {
      ids = await this.d.drive.generateIds!(n + 1);
    } catch (e) {
      throw new AgentError('DATA_SOURCE_ERROR', `Google Drive did not reserve file ids for the parts (${errMsg(e)}). Nothing was uploaded.`, true);
    }
    const file = (part: number, fileId: string, fileName: string): ReportPartFile => ({ part, key: this.newId(), fileId, fileName, url: reservedFileUrl(fileId, choice.format), bytes: 0, sha256: '', state: 'pending' });
    const index = file(0, ids[0]!, preview.split!.indexNames[choice.format]);
    const parts = r.parts.map((_, i) => file(i + 1, ids[i + 1]!, preview.split!.fileNames[choice.format][i]!));
    const texts = ReportPublisher.partTexts(a.title, r.parts, parts, index);
    for (const [f, text] of [...parts.map((p, i) => [p, texts.parts[i]!] as const), [index, texts.index] as const]) {
      f.bytes = utf8Bytes(text);
      f.sha256 = await sha256(text);
      if (f.bytes > limit.maxBytes || charCount(text) > limit.maxChars) throw new AgentError('INVALID_STATE', `${f.fileName} would exceed the size of one file. Nothing was uploaded. Download the report as Markdown instead.`);
    }
    const pub: ReportPublication = {
      target: 'drive',
      key: this.newId(),
      state: 'sending',
      account,
      fileName: index.fileName,
      folder: choice.folder,
      format: choice.format,
      bytes: preview.bytes,
      startedAt: this.now(),
      split: { seriesKey: this.newId(), of: n, limit, reportSha256, parts, index, attempts: 1 },
    };
    const identity = artifactIdentity(a);
    if (identity) pub.identity = identity;
    // Write-ahead: the ledger (reserved ids, keys and hashes) exists before the first upload.
    a.publications = [...(a.publications ?? []), pub];
    await this.save(a);
    await this.runSplit(a, pub, texts);
    await this.audit(a, pub, 'upload');
    return a;
  }

  /**
   * Finishes a split publication that is incomplete or whose result is
   * unknown. Each part is first looked up by its reserved id: a part already
   * in Drive is checked, never uploaded again; only missing parts are
   * uploaded, with the same id, key and text as before.
   */
  async retry(artifactId: string, key: string): Promise<ResearchArtifact> {
    return this.lock(artifactId, async () => {
      const a = await this.artifact(artifactId);
      const pub = (a.publications ?? []).find((p) => p.key === key);
      if (!pub) throw new AgentError('NOT_FOUND', 'Upload not found.');
      if (!pub.split) throw new AgentError('INVALID_ACTION', 'Only a report published in parts can be retried. Check Google Drive for it, or publish it again.');
      if (pub.state === 'published') return a;
      if (pub.state !== 'incomplete' && pub.state !== 'uncertain' && pub.state !== 'failed') throw new AgentError('INVALID_STATE', 'This upload is still in progress.');
      const split = pub.split;
      if ((await sha256(a.markdown)) !== split.reportSha256) throw new AgentError('INVALID_STATE', 'The report changed after these parts were uploaded, so they were not finished. The files already in Google Drive are listed with this upload. Publish again to make a new set.');
      await this.assertCurrent(a);
      await this.d.auth.getToken([SCOPES.driveFile], true);
      const account = await this.d.drive.account();
      if (account.email !== pub.account) throw new AgentError('INVALID_STATE', `These parts went to ${pub.account}. Sign in to Google as that account to finish them (now: ${account.email}). Nothing was uploaded.`);
      if (pub.format === 'doc' && !account.canConvertMarkdown) throw new AgentError('INVALID_ACTION', 'Google Drive no longer offers to convert Markdown to a Google Doc. Nothing was uploaded.');
      const r = splitReport(a.markdown, a.title, split.limit);
      if (!r.ok || r.parts.length !== split.of) throw new AgentError('INVALID_STATE', 'The report can no longer be cut into the same parts. Nothing was uploaded.');
      const texts = ReportPublisher.partTexts(a.title, r.parts, split.parts, split.index);
      const all = [...split.parts.map((p, i) => [p, texts.parts[i]!] as const), [split.index, texts.index] as const];
      for (const [f, text] of all) if ((await sha256(text)) !== f.sha256) throw new AgentError('INVALID_STATE', `${f.fileName} would not be the same text as before. Nothing was uploaded.`);
      split.attempts++;
      pub.state = 'sending';
      delete pub.error;
      await this.save(a);
      await this.runSplit(a, pub, texts);
      await this.audit(a, pub, 'retry');
      return a;
    });
  }

  /** Uploads the parts in order, then the index, then reconciles every file with Drive. Stops at the first part that does not pass. */
  private async runSplit(a: ResearchArtifact, pub: ReportPublication, texts: { parts: string[]; index: string }): Promise<void> {
    const split = pub.split!;
    let folderError: string | undefined;
    let parents: string[] | undefined;
    if (pub.folder === 'app') {
      const f = await this.appFolder();
      if ('error' in f) folderError = f.error;
      else parents = f.ids;
    }
    if (!folderError) {
      for (const f of [...split.parts, split.index]) {
        if (f.state === 'verified') continue;
        // The index is written only once every part passed.
        if (f.part === 0 && split.parts.some((p) => p.state !== 'verified')) break;
        const ok = await this.putPart(a, pub, f, f.part === 0 ? texts.index : texts.parts[f.part - 1]!, parents);
        if (!ok) break;
      }
    }
    // Reconcile the ledger with Drive: each file found once, by its own key.
    let problems: string[] = [];
    if (!folderError && [...split.parts, split.index].every((p) => p.state === 'verified')) {
      const found = new Map<string, DriveFileRef[]>();
      try {
        for (const p of [...split.parts, split.index]) found.set(p.key, await this.d.drive.findByAppProperty(PART_KEY_PROP, p.key));
        problems = reconcileParts(split, found).problems.map((x) => x.detail);
      } catch (e) {
        problems = [`Google Drive could not be searched for the parts (${errMsg(e)}).`];
      }
    }
    split.problems = problems;
    pub.finishedAt = this.now();
    const done = !folderError && !problems.length && [...split.parts, split.index].every((p) => p.state === 'verified');
    if (done) {
      Object.assign(pub, { state: 'published', fileId: split.index.fileId, url: split.index.url, verified: true });
      if (split.index.verification) pub.verification = split.index.verification;
      delete pub.error;
    } else {
      // Nothing is delivered. Files that are (or may be) in Drive stay recorded for Retry or cleanup; nothing is deleted.
      const kept = [...split.parts, split.index].filter((p) => p.state !== 'pending' && p.state !== 'failed');
      const bad = folderError ?? problems[0] ?? [...split.parts, split.index].filter((p) => p.state !== 'verified').map((p) => `${p.fileName}: ${p.error ?? 'not uploaded yet.'}`)[0];
      pub.state = kept.length ? 'incomplete' : 'failed';
      pub.verified = false;
      delete pub.fileId;
      delete pub.url;
      pub.error = `Not delivered: ${bad} ${kept.length ? `${kept.length} of ${split.of + 1} files are already in Google Drive and kept for Retry, which reuses them (nothing was deleted): ${kept.map((p) => p.fileName).join('; ')}.` : 'Nothing is in Google Drive; you can retry or publish again.'}`;
    }
    await this.save(a);
  }

  /** Reads a reserved file back: the file, `absent`, or why it could not be read. */
  private async readBack(id: string): Promise<DriveFileRef | 'absent' | { error: string }> {
    try {
      return await this.d.drive.getFile(id);
    } catch (e) {
      return isAbsent(e) ? 'absent' : { error: errMsg(e) };
    }
  }

  /** One part: adopt it if it is already in Drive, else upload it once with its reserved id; then the part gate. */
  private async putPart(a: ResearchArtifact, pub: ReportPublication, f: ReportPartFile, text: string, parents: string[] | undefined): Promise<boolean> {
    const split = pub.split!;
    const gate = async (file: DriveFileRef) => {
      const v = checkPartFile(f, split, pub.identity, file, this.now());
      f.verification = v;
      if (v.status === 'verified') {
        f.state = 'verified';
        delete f.error;
      } else {
        f.state = 'failed';
        f.error = `${v.detail} Nothing was deleted.`;
      }
      await this.save(a);
      return f.state === 'verified';
    };
    if (f.state !== 'pending') {
      // An earlier attempt may have created it: look first, never upload twice.
      const back = await this.readBack(f.fileId);
      if (back !== 'absent' && !('error' in back)) return gate(back);
      if (back !== 'absent') {
        f.state = 'uncertain';
        f.error = `Google Drive could not be checked for this part (${back.error}).`;
        await this.save(a);
        return false;
      }
    }
    f.state = 'sending';
    delete f.error;
    await this.save(a);
    let outcome: DriveWriteOutcome;
    try {
      outcome = await this.d.drive.uploadMarkdown({ id: f.fileId, name: f.fileName, ...(parents && { parents }), asDoc: pub.format === 'doc', appProperties: partAppProperties(f, split, pub.identity) }, text);
    } catch (e) {
      outcome = { status: 'failed', message: `Nothing was uploaded: ${errMsg(e)}`, code: e instanceof AgentError ? e.code : 'INTERNAL' };
    }
    if (outcome.status === 'created' && outcome.file.id !== f.fileId) {
      f.state = 'failed';
      f.verification = { status: 'missing', fileIds: [outcome.file.id], detail: 'Google Drive created the part under another id than the one reserved.', at: this.now() };
      f.error = `Google Drive created this part under another id (${outcome.file.id}); that file is kept for you to remove in Google Drive.`;
      await this.save(a);
      return false;
    }
    // Whatever the reply said, the reserved id now answers whether the part exists.
    const back = await this.readBack(f.fileId);
    if (back !== 'absent' && !('error' in back)) return gate(back);
    if (back === 'absent') {
      f.state = 'failed';
      f.error = `${outcome.status === 'created' ? 'Google Drive said the part was created, but it was not found.' : outcome.message} It is not in Google Drive; Retry uploads it again with the same reserved id.`;
    } else {
      f.state = outcome.status === 'created' ? 'created' : 'uncertain';
      f.error = `${outcome.status === 'created' ? 'Created, but it' : 'The upload result is unknown and the part'} could not be read back (${back.error}). Retry checks it before uploading anything.`;
    }
    await this.save(a);
    return false;
  }

  /** The extension's folder: found by its app property, or created once. */
  private async appFolder(): Promise<{ ids: string[] } | { error: string }> {
    const find = async () => (await this.d.drive.findByAppProperty(FOLDER_PROP.key, FOLDER_PROP.value, FOLDER_MIME))[0];
    try {
      const existing = await find();
      if (existing) return { ids: [existing.id] };
      const made = await this.d.drive.createFolder(APP_FOLDER_NAME, { [FOLDER_PROP.key]: FOLDER_PROP.value });
      if (made.status === 'created') return { ids: [made.file.id] };
      if (made.status === 'uncertain') {
        const again = await find();
        if (again) return { ids: [again.id] };
      }
      return { error: `The folder "${APP_FOLDER_NAME}" could not be created (${made.status === 'failed' ? made.message : 'no clear reply'}). Nothing was uploaded.` };
    } catch (e) {
      return { error: `The folder "${APP_FOLDER_NAME}" could not be found or created: ${e instanceof Error ? e.message : String(e)}. Nothing was uploaded.` };
    }
  }

  private async settle(a: ResearchArtifact, pub: ReportPublication, outcome: DriveWriteOutcome): Promise<void> {
    pub.finishedAt = this.now();
    if (outcome.status === 'created') {
      pub.state = 'published';
      pub.fileId = outcome.file.id;
      pub.url = driveFileUrl(outcome.file);
      // Verify: read the file back and match its key and identity.
      try {
        const f = await this.d.drive.getFile(outcome.file.id);
        const v: DriveVerification =
          f.id === outcome.file.id
            ? verifyDriveArtifact({ key: pub.key, ...(pub.identity && { identity: pub.identity }) }, [f], this.now())
            : { status: 'missing', fileIds: [], detail: 'Google Drive returned a different file when the upload was read back.', at: this.now() };
        pub.verification = v;
        pub.verified = v.status === 'verified';
        if (!pub.verified) pub.error = v.detail;
        if (f.webViewLink) pub.url = driveFileUrl(f);
      } catch (e) {
        pub.verified = false;
        log.warn('published file could not be read back', { error: e instanceof Error ? e.message : String(e) });
      }
    } else if (outcome.status === 'uncertain') {
      pub.state = 'uncertain';
      pub.error = outcome.message;
    } else {
      pub.state = 'failed';
      pub.error = outcome.message;
    }
    await this.save(a);
  }

  private async save(a: ResearchArtifact) {
    await this.d.repo.putArtifact(a);
    this.d.onChange?.(a);
  }

  private async audit(a: ResearchArtifact, pub: ReportPublication, step: 'upload' | 'check' | 'retry') {
    const entry: AuditEntry = {
      timestamp: this.now(),
      executionId: `publish_${pub.key}`,
      initiator: 'user',
      actionType: 'publish',
      action: {
        step,
        projectId: a.projectId,
        artifactId: a.id,
        ...(pub.identity && { runId: pub.identity.runId, round: pub.identity.round, assignmentId: pub.identity.assignmentId }),
        target: 'drive',
        format: pub.format,
        folder: pub.folder,
        bytes: pub.bytes,
        state: pub.state,
        // Drive file IDs are private research history (#44 G1): the audit records that a file exists, not which.
        ...(pub.fileId && { fileId: DRIVE_ID_PLACEHOLDER }),
        ...(pub.verification && { verification: pub.verification.status }),
        ...(pub.split && {
          parts: pub.split.of,
          partsVerified: pub.split.parts.filter((p) => p.state === 'verified').length,
          partFileIds: [...pub.split.parts, pub.split.index].filter((p) => p.state !== 'pending' && p.state !== 'failed').map(() => DRIVE_ID_PLACEHOLDER),
          attempt: pub.split.attempts,
        }),
      },
      origin: DRIVE_ORIGIN,
      risk: 'sensitive',
      outcome: pub.state === 'published' ? 'success' : 'failure',
      verification:
        pub.state === 'published'
          ? pub.verified
            ? 'verified'
            : 'no_observable_change'
          : pub.state === 'uncertain'
            ? 'no_observable_change'
            : pub.verification && pub.verification.status !== 'missing'
              ? 'failed'
              : 'not_applicable',
      ...(pub.state === 'uncertain' && { errorCode: 'UNCERTAIN' }),
      targetSummary: `Google Drive (${pub.account}) → ${FOLDERS[pub.folder]} › ${pub.fileName}`,
    };
    await this.d.audit(entry).catch((e: unknown) => log.warn('audit failed', { error: e instanceof Error ? e.message : String(e) }));
  }
}

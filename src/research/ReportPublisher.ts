import { SCOPES } from '../integrations/google-sheets/GoogleAuth';
import { FOLDER_MIME, MAX_UPLOAD_BYTES, type DriveAccount, type DriveFileRef, type DriveWriteOutcome } from '../integrations/google-drive/DriveClient';
import { createLogger } from '../shared/logging/logger';
import type { AuditEntry } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import { artifactIdentity, IDENTITY_PROPS, identityAppProperties, staleReportReason, verifyDriveArtifact } from './artifactIdentity';
import type { ResearchRepository } from './ResearchRepository';
import type { DriveVerification, PublicationFolder, PublicationFormat, PublishPreview, ReportPublication, ResearchArtifact } from './types';

const log = createLogger('research-publish');

export const APP_FOLDER_NAME = 'Browser Agent research';
const FOLDER_PROP = { key: 'biaFolder', value: 'research' } as const;
const KEY_PROP = IDENTITY_PROPS.key;
const DRIVE_ORIGIN = 'https://drive.google.com';

export interface DriveApi {
  account(): Promise<DriveAccount>;
  findByAppProperty(key: string, value: string, mimeType?: string): Promise<DriveFileRef[]>;
  getFile(id: string): Promise<DriveFileRef>;
  createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome>;
  uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string> }, markdown: string): Promise<DriveWriteOutcome>;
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
}

interface Prepared {
  preview: PublishPreview;
  hash: string;
}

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
    if (bytes > MAX_UPLOAD_BYTES) throw new AgentError('INVALID_ACTION', `The report is ${(bytes / 1048576).toFixed(1)} MB; Google Drive uploads from here are limited to 5 MB. Download it as Markdown instead.`);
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
        p.error = 'The extension restarted during the upload. Check Google Drive for the file.';
      }
      await this.save(a);
    }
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

  private async audit(a: ResearchArtifact, pub: ReportPublication, step: 'upload' | 'check') {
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
        ...(pub.fileId && { fileId: pub.fileId }),
        ...(pub.verification && { verification: pub.verification.status }),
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

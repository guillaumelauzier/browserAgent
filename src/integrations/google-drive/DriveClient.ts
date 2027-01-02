import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { SCOPES } from '../google-sheets/GoogleAuth';
import { isRedirect } from '../../security/credentials';
import { classifyGoogleError } from '../google-sheets/oauthVerification';
import type { FetchFn, TokenSource } from '../google-sheets/SheetsClient';
import { InFlightReads } from '../google-sheets/inFlightReads';
import { integrationStatusClass, recordIntegrationCall, startIntegrationCall, statusFromError, type IntegrationCallSink, type IntegrationCallTracker } from '../integrationCallMetrics';
import type { IntegrationCallRecord, IntegrationLane, IntegrationOp } from '../../agent/types';
import { GOOGLE_RATE_LIMIT_REASONS, GoogleRequestScheduler, abortedRequestError, attemptController, googleErrorReasons, googleFetch, googleRequestScheduler, isRateLimited403, parseRetryAfter, rateLimitCooldownMs } from '../googleRequestScheduler';
import { changesFeedUrl, parseChangesPage, type DriveChangesPage } from './changesFeed';

const log = createLogger('drive');

export const DRIVE_ENDPOINTS = { drive: 'https://www.googleapis.com/drive/v3', upload: 'https://www.googleapis.com/upload/drive/v3' };

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';
/** Simple (multipart) uploads are limited to 5 MB by Google. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export interface DriveAccount {
  email: string;
  name: string;
  /** Google can turn a Markdown upload into a Google Doc. */
  canConvertMarkdown: boolean;
}

export interface DriveFileRef {
  id: string;
  name: string;
  mimeType?: string;
  webViewLink?: string;
  /** The extension's private labels on the file (drive.file scope). */
  appProperties?: Record<string, string>;
}

/** Outcome of a write: `uncertain` means Google may have created the file. */
export type DriveWriteOutcome =
  | { status: 'created'; file: DriveFileRef }
  | { status: 'failed'; message: string; code: string }
  | { status: 'uncertain'; message: string };

const FILE_FIELDS = 'id,name,mimeType,webViewLink,appProperties';
const META_FIELDS = 'id,name,mimeType,trashed,parents,webViewLink,modifiedTime,createdTime,size,version,headRevisionId';

/** Metadata the research loop checks before it counts a document as published. */
export interface DriveFileMeta extends DriveFileRef {
  trashed?: boolean;
  parents?: string[];
  modifiedTime?: string;
  createdTime?: string;
  /** Bytes, as a decimal string; absent for Google Docs, Sheets and Slides. */
  size?: string;
  /** Drive's monotonically increasing file version (any change, including metadata), as a decimal string (#37). */
  version?: string;
  /** Head revision of a binary file; absent for Google Docs, Sheets and Slides (#37). */
  headRevisionId?: string;
}
/** A folder listing and whether it was cut off at `DRIVE_LIST_LIMITS` (#37). */
export interface FolderListing {
  files: DriveFileMeta[];
  truncated: boolean;
}

/**
 * Bounds of one folder listing (#37): Drive's page size for the fields
 * requested, and at most 10 pages / 1,000 files, so a crowded folder costs at
 * most 10 reads. Past the bound the listing is `truncated` and delivery checks
 * fail closed rather than guess.
 */
export interface DriveListLimits {
  pageSize: number;
  maxPages: number;
  maxFiles: number;
}
export const DRIVE_LIST_LIMITS: Readonly<DriveListLimits> = { pageSize: 100, maxPages: 10, maxFiles: 1_000 };
/**
 * Page size for research discovery listings (#174 Google perf PR-2): Drive
 * accepts up to 1,000 for `files.list`, so a folder of up to 1,000 files is
 * one read instead of ten. The bounds (`maxPages`, `maxFiles`) are unchanged
 * and a cut-off listing still fails closed.
 */
export const DRIVE_DISCOVERY_PAGE_SIZE = 1_000;

const RETRY_READ = new Set([429, 500, 502, 503, 504]);

/**
 * Google answers a Drive rate limit either with 429 or with 403 and the reason
 * `rateLimitExceeded` / `userRateLimitExceeded` (items 21, 33). Such a 403 is a
 * rate limit, not a refusal: reads are retried like a 429, and the final error
 * carries `details.kind: 'rate_limit'`. (Shared with Sheets: googleRequestScheduler.ts.)
 */
export const DRIVE_RATE_LIMIT_REASONS: ReadonlySet<string> = GOOGLE_RATE_LIMIT_REASONS;

/** Google's machine reasons from an error body (`error.errors[].reason`, `error.status`), never its free text. */
export const driveErrorReasons = googleErrorReasons;

/** Options of a DriveClient. */
export interface DriveClientOptions {
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  scopes?: string[];
  metrics?: IntegrationCallSink;
  /** Lane slots and cooldowns (#174 Google perf PR-2). Default: the worker's scheduler with the real fetch, a private one otherwise. */
  scheduler?: GoogleRequestScheduler;
  /** Priority class of this client's requests (see `withLane`). */
  lane?: IntegrationLane;
  /** Cancels this client's waiting and in-flight requests (see `withLane`). */
  signal?: AbortSignal;
  /** Jitter source for rate-limit backoff (tests). */
  random?: () => number;
}

type DriveSendResult = { res?: Response; error?: string; timedOut?: boolean; redirected?: boolean };

/**
 * Google Drive v3 with the drive.file scope: the extension sees only files
 * it created. Reads are retried; writes (folder and file creation) are
 * never retried, because a lost reply may hide a created file. Callers
 * check for it with `findByAppProperty` instead.
 */
export class DriveClient {
  /** Identical metadata and listing reads in flight share one request (never content, never writes). Shared with `withLane` views. */
  private inFlight = new InFlightReads();
  /** Slots, priority and rate-limit cooldown of the Drive lane (#174 Google perf PR-2). */
  readonly scheduler: GoogleRequestScheduler;

  constructor(
    private readonly auth: TokenSource,
    private readonly fetchFn: FetchFn = googleFetch,
    private readonly endpoints = DRIVE_ENDPOINTS,
    private readonly opts: DriveClientOptions = {},
  ) {
    // The real fetch shares the worker's scheduler (6 Drive requests in flight across every client); an injected fetch gets its own.
    this.scheduler = opts.scheduler ?? (fetchFn === googleFetch ? googleRequestScheduler : new GoogleRequestScheduler(opts.sleep ? { sleep: opts.sleep } : {}));
  }

  /**
   * The same client (token, scheduler, in-flight reads) whose requests run in
   * `lane`: verification starts before default work, CRM work last. `signal`
   * cancels this view's waiting and in-flight requests (a cancelled read fails; it never passes).
   */
  withLane(lane: IntegrationLane, signal?: AbortSignal): DriveClient {
    const view = new DriveClient(this.auth, this.fetchFn, this.endpoints, { ...this.opts, scheduler: this.scheduler, lane, ...(signal ? { signal } : {}) });
    view.inFlight = this.inFlight;
    return view;
  }

  private get sink(): IntegrationCallSink {
    const base = this.opts.metrics ?? recordIntegrationCall;
    const lane = this.opts.lane ?? 'default';
    return lane === 'default' ? base : (r: IntegrationCallRecord) => base({ ...r, lane });
  }

  private get scopes(): string[] {
    return this.opts.scopes ?? [SCOPES.driveFile];
  }

  /**
   * One logical request, retries included, reported as one IntegrationCallRecord
   * (numbers and enums only). `firstToken`: the token for the first attempt, when the caller already has it.
   */
  private async send(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, read: boolean, op: IntegrationOp, firstToken?: string): Promise<DriveSendResult> {
    const call = startIntegrationCall('drive', op, this.sink);
    try {
      const out = await this.attempts(url, init, read, call, firstToken);
      if (out.res) call.end(integrationStatusClass(out.res.status, await isRateLimited403(out.res)));
      else call.end(out.redirected ? 'redirect' : out.timedOut ? 'timeout' : 'network');
      return out;
    } catch (e) {
      call.end(statusFromError(e));
      throw e;
    }
  }

  private async attempts(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, read: boolean, call: IntegrationCallTracker, firstToken?: string): Promise<DriveSendResult> {
    const retries = read ? (this.opts.retries ?? 2) : 0;
    const sleep = this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const signal = this.opts.signal;
    let authRetried = false;
    let rateLimits = 0;
    let waitedUntil: number | undefined;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) call.retry();
      // One slot of the Drive lane per attempt; it waits out a cooldown another request set (#174 Google perf PR-2).
      const slot = await this.scheduler.acquire('drive', { priority: this.opts.lane ?? 'default', ...(signal && { signal }), ...(waitedUntil !== undefined && { waitedUntil }) });
      call.waited(slot.cooldownWaitedMs);
      let step: { out: DriveSendResult } | { waitMs?: number };
      try {
        step = await this.attempt(url, init, read, call, attempt < retries, attempt, attempt === 0 ? firstToken : undefined, () => {
          if (authRetried) return false;
          authRetried = true;
          return true;
        }, (retryAfterMs) => {
          const ms = rateLimitCooldownMs(retryAfterMs, rateLimits++, this.opts.random);
          // The whole Drive lane pauses (Retry-After, else full jitter), for writes and the last attempt too.
          waitedUntil = this.scheduler.cooldown('drive', ms);
          return ms;
        });
      } finally {
        // The slot is never held while waiting between attempts.
        slot.release();
      }
      if ('out' in step) return step.out;
      if (step.waitMs !== undefined) await call.wait(sleep, step.waitMs);
    }
  }

  /** One HTTP attempt: its result, or how long to wait before the next one. */
  private async attempt(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
    read: boolean,
    call: IntegrationCallTracker,
    mayRetry: boolean,
    attempt: number,
    firstToken: string | undefined,
    takeAuthRetry: () => boolean,
    onRateLimit: (retryAfterMs: number | undefined) => number,
  ): Promise<{ out: DriveSendResult } | { waitMs?: number }> {
    const token = firstToken !== undefined ? firstToken : await this.auth.getToken(this.scopes, false);
    const a = attemptController(this.opts.timeoutMs ?? 30_000, this.opts.signal);
    let res: Response;
    try {
      res = await this.fetchFn(url, { method: init.method ?? 'GET', headers: { authorization: `Bearer ${token}`, ...init.headers }, ...(init.body !== undefined && { body: init.body }), signal: a.ctrl.signal, redirect: 'manual' });
    } catch (e) {
      // Cancelled by the caller: never retried, never a pass.
      if (a.outerAborted()) throw abortedRequestError();
      if (read && mayRetry) return { waitMs: 500 * 2 ** attempt };
      return { out: { error: a.ctrl.signal.aborted ? 'Google Drive did not respond in time.' : `Cannot reach Google Drive: ${e instanceof Error ? e.message : String(e)}`, timedOut: a.ctrl.signal.aborted } };
    } finally {
      a.done();
    }
    // The token is for Google's API host only: a redirect is never followed with it (#26).
    if (isRedirect(res)) return { out: { error: 'Google Drive answered with a redirect; it was not followed and the sign-in was not sent elsewhere.', redirected: true } };
    // A 401 is answered before anything is created, so asking again is safe for writes too.
    if (res.status === 401 && takeAuthRetry()) {
      await this.auth.invalidate(token);
      return {};
    }
    const limited = res.status === 429 || (await isRateLimited403(res));
    let cooldownMs: number | undefined;
    if (limited) {
      call.rateLimited();
      cooldownMs = onRateLimit(parseRetryAfter(res.headers.get('retry-after'), Date.now()));
    }
    // Writes are never retried (a lost reply may hide a created file); a 403 rate limit is retried for reads only.
    if (read && mayRetry && (RETRY_READ.has(res.status) || limited)) return { waitMs: cooldownMs ?? 500 * 2 ** attempt };
    return { out: { res } };
  }

  /**
   * A JSON read. `share`: an identical read already in flight (same URL and
   * token) is joined instead of sent again; each caller gets its own copy.
   */
  private async read<T>(url: string, op: IntegrationOp, share = true, fileId?: string): Promise<T> {
    const once = async (token?: string): Promise<T> => {
      const { res, error, timedOut, redirected } = await this.send(url, {}, true, op, token);
      if (!res) throw new AgentError(timedOut ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', error ?? 'Google Drive failed.', !redirected);
      if (res.ok) return (await res.json()) as T;
      throw await apiError(res);
    };
    if (!share) return once();
    const generation = this.inFlight.generation;
    let token: string;
    try {
      token = await this.auth.getToken(this.scopes, false);
    } catch (e) {
      startIntegrationCall('drive', op, this.sink).end(statusFromError(e));
      throw e;
    }
    // A caller that joins a read in flight sends nothing: it gets its own record, marked shared.
    const joined = startIntegrationCall('drive', op, this.sink);
    const info = { shared: false };
    try {
      const value = await this.inFlight.run('GET', url, token, () => once(token), info, generation, fileId);
      if (info.shared) joined.end('ok', { shared: true });
      return value;
    } catch (e) {
      if (info.shared) joined.end(statusFromError(e), { shared: true });
      throw e;
    }
  }

  /** A write: never retried; a lost or unclear reply is `uncertain`. */
  private async write(url: string, init: { headers: Record<string, string>; body: string; method?: 'PATCH' }): Promise<DriveWriteOutcome> {
    this.inFlight.writeStarted();
    const { res, error, redirected } = await this.send(url, { method: 'POST', ...init }, false, 'write');
    // A redirect answers instead of creating anything.
    if (redirected) return { status: 'failed', message: error!, code: 'DATA_SOURCE_ERROR' };
    if (!res) return { status: 'uncertain', message: `${error ?? 'No reply.'} The file may have been created.` };
    if (res.ok) {
      try {
        const file = (await res.json()) as Partial<DriveFileRef>;
        if (typeof file.id === 'string' && file.id) {
          return { status: 'created', file: { id: file.id, name: file.name ?? '', ...(file.mimeType && { mimeType: file.mimeType }), ...(file.webViewLink && { webViewLink: file.webViewLink }), ...(file.appProperties && { appProperties: file.appProperties }) } };
        }
      } catch {
        /* fall through */
      }
      return { status: 'uncertain', message: 'Google Drive accepted the upload but its reply could not be read.' };
    }
    // 5xx (and 408) after the request reached Google: it may still have been carried out.
    if (res.status >= 500 || res.status === 408) return { status: 'uncertain', message: `Google Drive answered ${res.status}. The file may have been created.` };
    const e = await apiError(res);
    log.warn('drive write refused', { status: res.status });
    return { status: 'failed', message: e.message, code: e.code };
  }

  /** The signed-in account, and whether Markdown can be converted to a Google Doc. */
  async account(): Promise<DriveAccount> {
    type Raw = { user?: { emailAddress?: string; displayName?: string }; importFormats?: Record<string, string[]> };
    const r = await this.read<Raw>(`${this.endpoints.drive}/about?fields=${encodeURIComponent('user(emailAddress,displayName),importFormats')}`, 'meta');
    const email = r.user?.emailAddress ?? '';
    if (!email) throw new AgentError('AUTH_REQUIRED', 'Google did not say which account is signed in, so nothing was published.', true);
    return { email, name: r.user?.displayName ?? email, canConvertMarkdown: (r.importFormats?.['text/markdown'] ?? []).includes(DOC_MIME) };
  }

  /** Files this extension created with the given app property (not in the trash). */
  async findByAppProperty(key: string, value: string, mimeType?: string): Promise<DriveFileRef[]> {
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `appProperties has { key='${esc(key)}' and value='${esc(value)}' } and trashed=false`;
    if (mimeType) q += ` and mimeType='${esc(mimeType)}'`;
    const p = new URLSearchParams({ q, spaces: 'drive', pageSize: '10', fields: `files(${FILE_FIELDS})` });
    const r = await this.read<{ files?: DriveFileRef[] }>(`${this.endpoints.drive}/files?${p.toString()}`, 'list');
    return r.files ?? [];
  }

  /** Full metadata of any file the granted scope can see (research loop verification). */
  async fileMeta(id: string): Promise<DriveFileMeta> {
    return this.read<DriveFileMeta>(`${this.endpoints.drive}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(META_FIELDS)}&supportsAllDrives=true`, 'meta', true, id);
  }

  /**
   * Files directly in a folder, not trashed, changed after `modifiedAfter`
   * (newest first), across pages, up to `DRIVE_LIST_LIMITS`. Use
   * `listFolderPaged` when it matters whether the folder held more.
   */
  async listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> {
    return (await this.listFolderPaged(folderId, modifiedAfter)).files;
  }

  /**
   * Like `listFolder`, and says whether the listing was cut off: `truncated`
   * is true only when Drive still had files after `maxPages` pages or
   * `maxFiles` files. A failed page fails the whole listing (no partial result).
   */
  async listFolderPaged(folderId: string, modifiedAfter?: Date, limits: Partial<DriveListLimits> = {}): Promise<FolderListing> {
    const pageSize = limits.pageSize ?? DRIVE_LIST_LIMITS.pageSize;
    const maxPages = limits.maxPages ?? DRIVE_LIST_LIMITS.maxPages;
    const maxFiles = limits.maxFiles ?? DRIVE_LIST_LIMITS.maxFiles;
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `'${esc(folderId)}' in parents and trashed = false`;
    if (modifiedAfter) q += ` and modifiedTime > '${modifiedAfter.toISOString()}'`;
    const files: DriveFileMeta[] = [];
    const tokens = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const p = new URLSearchParams({ q, pageSize: String(pageSize), orderBy: 'modifiedTime desc', fields: `nextPageToken,files(${META_FIELDS})`, supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
      if (token !== undefined) p.set('pageToken', token);
      const r = await this.read<{ files?: DriveFileMeta[]; nextPageToken?: unknown }>(`${this.endpoints.drive}/files?${p.toString()}`, 'list');
      const got = Array.isArray(r.files) ? r.files : [];
      const room = maxFiles - files.length;
      files.push(...got.slice(0, room));
      const next = typeof r.nextPageToken === 'string' && r.nextPageToken ? r.nextPageToken : undefined;
      if (got.length > room) return { files, truncated: true };
      if (next === undefined) return { files, truncated: false };
      if (files.length >= maxFiles) return { files, truncated: true };
      // A token seen before would list the same pages again: the listing cannot be trusted.
      if (tokens.has(next)) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive repeated a page of the folder listing.', true);
      tokens.add(next);
      token = next;
    }
    return { files, truncated: true };
  }

  /**
   * The text of a file, at most `maxChars` characters: Google Docs are exported
   * as plain text, other files are downloaded. Needs a scope that can read content.
   */
  readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>, maxChars = 2_000_000): Promise<string> {
    return this.readContent(file, maxChars, 'text/plain');
  }

  /** Like `readText`, but a Google Doc is exported as Markdown, which keeps the addresses behind linked words. */
  readMarkdown(file: Pick<DriveFileMeta, 'id' | 'mimeType'>, maxChars = 2_000_000): Promise<string> {
    return this.readContent(file, maxChars, file.mimeType === DOC_MIME ? 'text/markdown' : 'text/plain');
  }

  private async readContent(file: Pick<DriveFileMeta, 'id' | 'mimeType'>, maxChars: number, docAs: 'text/plain' | 'text/markdown'): Promise<string> {
    const google = file.mimeType?.startsWith('application/vnd.google-apps.');
    const url = google
      ? `${this.endpoints.drive}/files/${encodeURIComponent(file.id)}/export?mimeType=${encodeURIComponent(file.mimeType === 'application/vnd.google-apps.spreadsheet' ? 'text/csv' : docAs)}`
      : `${this.endpoints.drive}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
    // The file's content is never shared with another caller or kept: always its own request (owner rule).
    try {
      const { res, error, timedOut, redirected } = await this.send(url, {}, true, 'export');
      if (!res) throw new AgentError(timedOut ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', error ?? 'Google Drive failed.', !redirected);
      if (!res.ok) throw await apiError(res);
      return (await res.text()).slice(0, maxChars);
    } finally {
      // Integrity: a read of this file issued from now on never joins one begun before or during this content read
      // (verification re-reads the metadata after the content to prove the file did not change meanwhile).
      this.inFlight.contentReadEnded(file.id);
    }
  }

  async getFile(id: string): Promise<DriveFileRef> {
    return this.read<DriveFileRef>(`${this.endpoints.drive}/files/${encodeURIComponent(id)}?fields=${FILE_FIELDS}`, 'meta', true, id);
  }

  createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome> {
    return this.write(`${this.endpoints.drive}/files?fields=${FILE_FIELDS}`, {
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties }),
    });
  }

  /**
   * Reserves file ids for files not yet created (split reports, #7). Creates
   * nothing, so it is a read and may be retried. A file created with a
   * reserved id cannot be created twice: a repeated upload is refused.
   */
  async generateIds(count: number): Promise<string[]> {
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new AgentError('INVALID_ACTION', 'Between 1 and 100 file ids can be reserved at a time.');
    const p = new URLSearchParams({ count: String(count), space: 'drive', type: 'files' });
    // Never shared: every caller must get ids of its own.
    const r = await this.read<{ ids?: unknown }>(`${this.endpoints.drive}/files/generateIds?${p.toString()}`, 'meta', false);
    const ids = Array.isArray(r.ids) ? r.ids.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{10,64}$/.test(x)) : [];
    if (ids.length !== count || new Set(ids).size !== count) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive did not reserve the file ids that were asked for.', true);
    return ids;
  }

  /** Uploads Markdown as a file, or converted to a Google Doc. One request, never repeated. `id`: a reserved id (see `generateIds`). */
  uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string>; id?: string }, markdown: string): Promise<DriveWriteOutcome> {
    const boundary = `bia${crypto.randomUUID().replace(/-/g, '')}`;
    const metadata = { ...(meta.id && { id: meta.id }), name: meta.name, ...(meta.parents && { parents: meta.parents }), mimeType: meta.asDoc ? DOC_MIME : 'text/markdown', appProperties: meta.appProperties };
    const body = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\ncontent-type: text/markdown; charset=UTF-8\r\n\r\n${markdown}\r\n--${boundary}--`;
    return this.write(`${this.endpoints.upload}/files?uploadType=multipart&fields=${FILE_FIELDS}`, { headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body });
  }

  /** Restricted recovery: only the existing drive.file writer, no broad write scope.
   * Recheck the source and its version using the write token; never retry a move. */
  async moveFileWithinProject(id: string, from: string, to: string, version: string): Promise<DriveWriteOutcome> {
    if (this.scopes.length !== 1 || this.scopes[0] !== SCOPES.driveFile || from === to || !version) return { status: 'failed', code: 'INVALID_ACTION', message: 'Restricted move refused.' };
    const file = await this.fileMeta(id);
    if (file.id !== id || file.trashed || file.parents?.length !== 1 || file.parents[0] !== from || file.version !== version || file.mimeType === FOLDER_MIME) return { status: 'failed', code: 'INVALID_STATE', message: 'The source document changed; no move was attempted.' };
    const p = new URLSearchParams({ addParents: to, removeParents: from, fields: FILE_FIELDS, supportsAllDrives: 'true' });
    return this.write(`${this.endpoints.drive}/files/${encodeURIComponent(id)}?${p.toString()}`, { method: 'PATCH', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: '{}' });
  }

  /**
   * Drive changes feed, a HINT only (#174): without `pageToken`,
   * `changes.getStartPageToken` (the reply's `newStartPageToken`); with it, one
   * `changes.list` page. A read (retried like other reads); never evidence.
   */
  async changesFeed(pageToken?: string): Promise<DriveChangesPage> {
    return parseChangesPage(await this.read<unknown>(changesFeedUrl(this.endpoints.drive, pageToken), 'list'), pageToken === undefined);
  }
}

async function apiError(res: Response): Promise<AgentError> {
  let message = `HTTP ${res.status}`;
  let body: unknown;
  try {
    body = await res.json();
    const j = body as { error?: { message?: string } };
    if (j.error?.message) message = j.error.message.slice(0, 300);
  } catch {
    /* keep status */
  }
  // Google's machine reason only (validated by classifyGoogleError), never its free text.
  const cls = classifyGoogleError(res.status, body);
  const reason = cls.reason ? { reason: cls.reason } : {};
  if (res.status === 401) return new AgentError('AUTH_REQUIRED', 'Google rejected the sign-in. Try publishing again to sign in.', true, { status: 401, kind: 'auth_revoked', ...reason });
  if (res.status === 403 && driveErrorReasons(body).some((r) => DRIVE_RATE_LIMIT_REASONS.has(r))) {
    // Not a refusal: `status` is left out so readers that treat `details.status === 403` as "no access"
    // (deliveryReceipt, DriveVerifier) do not report a rate limit as denied. `httpStatus` keeps the code.
    const ra = Number(res.headers.get('retry-after'));
    return new AgentError('DATA_SOURCE_ERROR', 'Google Drive is limiting requests. Wait a minute, then try again.', true, { httpStatus: 403, kind: 'rate_limit', ...reason, ...(Number.isFinite(ra) && ra > 0 && { retryAfterSec: Math.ceil(ra) }) });
  }
  if (res.status === 403) return new AgentError('DATA_SOURCE_ERROR', `Google Drive denied access: ${message}`, false, { status: 403, kind: 'permission_denied', ...reason });
  if (res.status === 404) return new AgentError('NOT_FOUND', 'Google Drive file not found.', false, { status: 404, kind: 'not_found', ...reason });
  return new AgentError('DATA_SOURCE_ERROR', `Google Drive error ${res.status}: ${message}`, res.status === 429, { status: res.status, ...(res.status === 429 && { kind: 'rate_limit' }), ...reason });
}

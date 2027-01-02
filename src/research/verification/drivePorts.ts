/**
 * Production read ports for Session 02's delivery and register gates (items 21, 33).
 *
 * `createDriveReadPort` and `createSheetsReadPort` adapt the extension's
 * `DriveClient` and `SheetsClient` to the read-only `DriveReadPort`
 * (deliveryReceipt.ts) and `SheetsReadPort` (registerGate.ts) contracts.
 * Both are read-only: nothing here creates, changes or moves a file or a row.
 *
 * Every error leaving the Drive port is normalized so that Session 02's
 * classifier sees the same `InaccessibleReason` as `toInaccessibleReason`:
 * in particular a Drive 403 rate limit (`rateLimitExceeded`,
 * `userRateLimitExceeded`) that is still failing after `DriveClient`'s bounded
 * retries is reported as `error` (try again), never as `denied` (no access).
 *
 * #174 Google perf PR-2: both ports run their requests in the `verification`
 * lane of the Google request scheduler (they start before CRM work), research
 * folder listings ask for `DRIVE_DISCOVERY_PAGE_SIZE` files per page, and a
 * `VerificationRun` (one per verification pass, passed in by the caller) lets
 * the Drive port reuse parent-folder metadata within that run only. The
 * verified file is never cached: its metadata and content always come from Google.
 */
import type { DriveClient, DriveFileMeta, DriveListLimits, FolderListing } from '../../integrations/google-drive/DriveClient';
import { DRIVE_DISCOVERY_PAGE_SIZE, DRIVE_RATE_LIMIT_REASONS, FOLDER_MIME } from '../../integrations/google-drive/DriveClient';
import type { SheetsClient } from '../../integrations/google-sheets/SheetsClient';
import type { DriveReadPort, InaccessibleReason } from '../orchestration/deliveryReceipt';
import type { SheetsReadPort } from '../orchestration/registerGate';
import type { DriveChangesPort } from './changeHints';
import { AgentError, toActionError } from '../../shared/types/results';

/** The `DriveClient` reads a `DriveReadPort` needs (`withLane` when the source can be scheduled; `changesFeed` is optional: the changes-feed hint, #174). */
export type DriveReadSource = Pick<DriveClient, 'fileMeta' | 'listFolderPaged' | 'readText'> & Partial<Pick<DriveClient, 'withLane' | 'changesFeed' | 'readMarkdown'>>;
/** The `SheetsClient` reads a `SheetsReadPortExt` needs (`batchGetValues`, `withLane` when available). */
export type SheetsReadSource = Pick<SheetsClient, 'getValues' | 'getSpreadsheet'> & Partial<Pick<SheetsClient, 'batchGetValues' | 'withLane'>>;

/** Worksheet titles and grid sizes of a spreadsheet (no cell values). */
export interface SheetMetadata {
  sheets: { title: string; rowCount: number }[];
}

/** `SheetsReadPort` plus optional metadata and batched reads, without changing registerGate.ts. */
export interface SheetsReadPortExt extends SheetsReadPort {
  getSheetMetadata?(spreadsheetId: string): Promise<SheetMetadata>;
  /** Several ranges of one spreadsheet in one request (`values:batchGet`), in the order asked (#174 Google perf PR-2). */
  getValuesBatch?(spreadsheetId: string, ranges: readonly string[]): Promise<string[][][]>;
}

/**
 * One verification pass (#174 Google perf PR-2; owner decision): parent-folder
 * metadata read during the pass is reused by later reads of the same pass.
 *
 * - Only folders are kept (mimeType folder, not trashed). A folder is never a
 *   deliverable (verification rejects it as `not_document`) and a Drive item's
 *   mimeType never changes, so the verified file itself is never served from here.
 * - A file whose content is read through the port is never kept, even if it
 *   were a folder: its metadata always comes from Google.
 * - The memo belongs to this object: make one per pass and drop it after; it
 *   is never module-global and never persisted. `signal` cancels the pass's
 *   waiting and in-flight requests (a cancelled read fails, never passes).
 */
export interface VerificationRun {
  readonly signal?: AbortSignal;
  /** Folder metadata read in this run, by id. */
  readonly folders: Map<string, DriveFileMeta>;
  /** Metadata reads of this run still in flight, by id: a concurrent read of the same id waits for it and uses it only if it is a folder. */
  readonly pending: Map<string, Promise<DriveFileMeta>>;
  /** Ids whose content was read in this run: never served from `folders`. */
  readonly contentIds: Set<string>;
  /** Reads served from the memo / sent to Google (numbers only). */
  readonly stats: { hits: number; misses: number };
}

export function createVerificationRun(opts: { signal?: AbortSignal } = {}): VerificationRun {
  return { ...(opts.signal && { signal: opts.signal }), folders: new Map(), pending: new Map(), contentIds: new Set(), stats: { hits: 0, misses: 0 } };
}

/** The source's `verification` lane view when it has one (signal from the run). */
function inVerificationLane<S extends { withLane?: (lane: 'verification', signal?: AbortSignal) => unknown }>(source: S, signal?: AbortSignal): S {
  return typeof source.withLane === 'function' ? (source.withLane('verification', signal) as S) : source;
}

/**
 * A Drive port whose paged listing is always present. `changesFeed` (optional,
 * a hint only) is present when the source has it; see ./changeHints.ts.
 */
export type ProductionDriveReadPort = DriveReadPort & Required<Pick<DriveReadPort, 'listFolderPaged'>> & Partial<DriveChangesPort>;

const AUTH_REASONS = new Set(['authError', 'invalid_token', 'invalid_grant', 'unauthorized_client', 'ACCESS_TOKEN_EXPIRED', 'CREDENTIALS_MISSING', 'UNAUTHENTICATED']);
const NOT_FOUND_REASONS = new Set(['notFound', 'fileNotFound', 'NOT_FOUND']);

type Details = { status?: unknown; httpStatus?: unknown; kind?: unknown; reason?: unknown; trashed?: unknown };

function detailsOf(e: unknown): { code: string; details: Details } {
  const err = e instanceof AgentError ? e : toActionError(e);
  return { code: err.code, details: (err.details ?? {}) as Details };
}

/**
 * Pure mapping of a Drive or Sheets error to Session 02's reason:
 *
 * - `auth`: AUTH_REQUIRED, 401, an expired / revoked sign-in reason (invalid grant, expired token), or
 *   `account_mismatch` (a token of the bound account is not available: the owner reconnects that account; #253);
 * - `error`: a rate limit or quota (429, 403 `rateLimitExceeded` / `userRateLimitExceeded`)
 *   still failing after the bounded retries, and anything else unexpected;
 * - `not_found`: NOT_FOUND, 404, a not-found reason, or a trashed file;
 * - `denied`: any other 403.
 */
export function toInaccessibleReason(err: unknown): InaccessibleReason {
  const { code, details } = detailsOf(err);
  const status = typeof details.status === 'number' ? details.status : typeof details.httpStatus === 'number' ? details.httpStatus : undefined;
  const reason = typeof details.reason === 'string' ? details.reason : undefined;
  const kind = typeof details.kind === 'string' ? details.kind : undefined;
  if (code === 'AUTH_REQUIRED' || status === 401 || kind === 'auth_revoked' || kind === 'not_signed_in' || kind === 'account_mismatch' || (reason !== undefined && AUTH_REASONS.has(reason))) return 'auth';
  if (status === 429 || kind === 'rate_limit' || kind === 'quota' || (reason !== undefined && DRIVE_RATE_LIMIT_REASONS.has(reason))) return 'error';
  if (code === 'NOT_FOUND' || status === 404 || kind === 'not_found' || details.trashed === true || (reason !== undefined && NOT_FOUND_REASONS.has(reason))) return 'not_found';
  if (status === 403) return 'denied';
  return 'error';
}

/**
 * Rethrows `e` in the shape Session 02's `classify` reads, so it yields the
 * same reason as `toInaccessibleReason`: AUTH_REQUIRED, NOT_FOUND,
 * `details.status: 403` only for `denied`, and never `status: 403` for `error`.
 */
export function normalizeDriveError(e: unknown): AgentError {
  const err = e instanceof AgentError ? e : toActionError(e);
  const reason = toInaccessibleReason(e);
  const { status, ...rest } = (err.details ?? {}) as Details & Record<string, unknown>;
  const httpStatus = typeof status === 'number' ? status : rest.httpStatus;
  const details = { ...rest, ...(typeof httpStatus === 'number' && { httpStatus }), inaccessibleReason: reason };
  switch (reason) {
    case 'auth':
      return new AgentError('AUTH_REQUIRED', err.message, true, details);
    case 'not_found':
      return new AgentError('NOT_FOUND', err.message, false, { ...details, status: 404 });
    case 'denied':
      return new AgentError('DATA_SOURCE_ERROR', err.message, false, { ...details, status: 403 });
    case 'error':
      return new AgentError(err.code === 'AUTH_REQUIRED' || err.code === 'NOT_FOUND' ? 'DATA_SOURCE_ERROR' : err.code, err.message, err.retryable, details);
  }
}

async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw normalizeDriveError(e);
  }
}

/**
 * Session 02's `DriveReadPort` over `DriveClient`. Reads only; `DriveClient`
 * retries reads (429, 5xx and 403 rate limits) with its bounded backoff and
 * the shared lane cooldown. Requests run in the `verification` lane.
 * `listLimits` narrows the listing bounds (tests); production leaves it out
 * and pages by `DRIVE_DISCOVERY_PAGE_SIZE` within `DRIVE_LIST_LIMITS`.
 * `run`: one verification pass (see `VerificationRun`); without it nothing is reused.
 */
export function createDriveReadPort(driveClient: DriveReadSource, opts: { listLimits?: Partial<DriveListLimits>; run?: VerificationRun } = {}): ProductionDriveReadPort {
  const run = opts.run;
  const client = inVerificationLane(driveClient, run?.signal);
  const limits: Partial<DriveListLimits> = { pageSize: DRIVE_DISCOVERY_PAGE_SIZE, ...opts.listLimits };
  const listFolderPaged = (folderId: string, modifiedAfter?: Date): Promise<FolderListing> => mapped(() => client.listFolderPaged(folderId, modifiedAfter, limits));
  const memoHit = (id: string): DriveFileMeta | undefined => {
    const hit = run && !run.contentIds.has(id) ? run.folders.get(id) : undefined;
    if (!hit || !run) return undefined;
    run.stats.hits++;
    return structuredClone(hit);
  };
  const fileMeta = async (id: string): Promise<DriveFileMeta> => {
    if (!run) return mapped(() => client.fileMeta(id));
    const hit = memoHit(id);
    if (hit) return hit;
    const inFlight = run.pending.get(id);
    if (inFlight) {
      // A read of the same id is in flight in this run: use it once it lands, if it was a folder kept in the memo.
      await inFlight.catch(() => undefined);
      const after = memoHit(id);
      if (after) return after;
    }
    const read = mapped(() => client.fileMeta(id));
    run.pending.set(id, read);
    try {
      const meta = await read;
      run.stats.misses++;
      // Folders only: never the verified file (see VerificationRun).
      if (meta.mimeType === FOLDER_MIME && meta.trashed !== true && meta.id === id && !run.contentIds.has(id)) run.folders.set(id, structuredClone(meta));
      return meta;
    } finally {
      if (run.pending.get(id) === read) run.pending.delete(id);
    }
  };
  return {
    fileMeta,
    listFolder: async (folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> => (await listFolderPaged(folderId, modifiedAfter)).files,
    listFolderPaged,
    readText: (file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string> => {
      if (run) {
        run.contentIds.add(file.id);
        run.folders.delete(file.id);
      }
      return mapped(() => client.readText(file));
    },
    ...(client.readMarkdown && { readMarkdown: (file: Pick<DriveFileMeta, 'id' | 'mimeType'>) => mapped(() => client.readMarkdown!(file)) }),
    ...(client.changesFeed && { changesFeed: (pageToken?: string) => mapped(() => client.changesFeed!(pageToken)) }),
  };
}

/**
 * Session 02's `SheetsReadPort` over `SheetsClient` (read-only), plus
 * `getSheetMetadata`: worksheet titles and row counts, no cell values.
 * Sheets errors keep SheetsClient's typed `details.kind`.
 */
export function createSheetsReadPort(source: SheetsReadSource, opts: { signal?: AbortSignal } = {}): SheetsReadPortExt & Required<Pick<SheetsReadPortExt, 'getSheetMetadata'>> {
  const sheetsClient = inVerificationLane(source, opts.signal);
  return {
    getValues: (spreadsheetId: string, range: string) => sheetsClient.getValues(spreadsheetId, range),
    ...(typeof sheetsClient.batchGetValues === 'function' && {
      getValuesBatch: (spreadsheetId: string, ranges: readonly string[]) => sheetsClient.batchGetValues!(spreadsheetId, ranges),
    }),
    getSheetMetadata: async (spreadsheetId: string): Promise<SheetMetadata> => {
      const info = await sheetsClient.getSpreadsheet(spreadsheetId);
      return { sheets: info.sheets.map((s) => ({ title: s.title, rowCount: s.rowCount })) };
    },
  };
}

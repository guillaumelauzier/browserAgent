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
 */
import type { DriveClient, DriveFileMeta, DriveListLimits, FolderListing } from '../../integrations/google-drive/DriveClient';
import { DRIVE_RATE_LIMIT_REASONS } from '../../integrations/google-drive/DriveClient';
import type { SheetsClient } from '../../integrations/google-sheets/SheetsClient';
import type { DriveReadPort, InaccessibleReason } from '../orchestration/deliveryReceipt';
import type { SheetsReadPort } from '../orchestration/registerGate';
import type { DriveChangesPort } from './changeHints';
import { AgentError, toActionError } from '../../shared/types/results';

/** The `DriveClient` reads a `DriveReadPort` needs (`changesFeed` is optional: the changes-feed hint, #174). */
export type DriveReadSource = Pick<DriveClient, 'fileMeta' | 'listFolderPaged' | 'readText'> & Partial<Pick<DriveClient, 'changesFeed'>>;
/** The `SheetsClient` reads a `SheetsReadPortExt` needs. */
export type SheetsReadSource = Pick<SheetsClient, 'getValues' | 'getSpreadsheet'>;

/** Worksheet titles and grid sizes of a spreadsheet (no cell values). */
export interface SheetMetadata {
  sheets: { title: string; rowCount: number }[];
}

/** `SheetsReadPort` plus optional metadata, without changing registerGate.ts. */
export interface SheetsReadPortExt extends SheetsReadPort {
  getSheetMetadata?(spreadsheetId: string): Promise<SheetMetadata>;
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
 * - `auth`: AUTH_REQUIRED, 401, or an expired / revoked sign-in reason (invalid grant, expired token);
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
  if (code === 'AUTH_REQUIRED' || status === 401 || kind === 'auth_revoked' || kind === 'not_signed_in' || (reason !== undefined && AUTH_REASONS.has(reason))) return 'auth';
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
 * retries reads (429, 5xx and 403 rate limits) with its bounded backoff.
 * `listLimits` narrows `DRIVE_LIST_LIMITS` (tests); production leaves it out.
 */
export function createDriveReadPort(driveClient: DriveReadSource, opts: { listLimits?: Partial<DriveListLimits> } = {}): ProductionDriveReadPort {
  const listFolderPaged = (folderId: string, modifiedAfter?: Date): Promise<FolderListing> => mapped(() => driveClient.listFolderPaged(folderId, modifiedAfter, opts.listLimits ?? {}));
  return {
    fileMeta: (id: string): Promise<DriveFileMeta> => mapped(() => driveClient.fileMeta(id)),
    listFolder: async (folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> => (await listFolderPaged(folderId, modifiedAfter)).files,
    listFolderPaged,
    readText: (file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string> => mapped(() => driveClient.readText(file)),
    ...(driveClient.changesFeed && { changesFeed: (pageToken?: string) => mapped(() => driveClient.changesFeed!(pageToken)) }),
  };
}

/**
 * Session 02's `SheetsReadPort` over `SheetsClient` (read-only), plus
 * `getSheetMetadata`: worksheet titles and row counts, no cell values.
 * Sheets errors keep SheetsClient's typed `details.kind`.
 */
export function createSheetsReadPort(sheetsClient: SheetsReadSource): SheetsReadPortExt & Required<Pick<SheetsReadPortExt, 'getSheetMetadata'>> {
  return {
    getValues: (spreadsheetId: string, range: string) => sheetsClient.getValues(spreadsheetId, range),
    getSheetMetadata: async (spreadsheetId: string): Promise<SheetMetadata> => {
      const info = await sheetsClient.getSpreadsheet(spreadsheetId);
      return { sheets: info.sheets.map((s) => ({ title: s.title, rowCount: s.rowCount })) };
    },
  };
}

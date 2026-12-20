/**
 * Google Drive changes feed, request shape and reply parsing (#174, #5).
 *
 * The feed is a HINT only (owner decision): it says which files changed since
 * a page token, so verification can choose which researcher folders to list
 * first. It never proves a delivery, never marks anything verified or missing,
 * and every 5th check is a full listing anyway (src/research/verification/changeHints.ts).
 *
 * Official API (Drive v3):
 * - `changes.getStartPageToken` (`GET changes/startPageToken`) → `startPageToken`.
 * - `changes.list` (`GET changes?pageToken=…`) → `changes[]`, then `nextPageToken`
 *   while more pages follow, or `newStartPageToken` on the last page.
 * - Both accept the `drive.readonly` and `drive.metadata.readonly` scopes that
 *   BrowserAgent already requests for research; no new scope is needed.
 *
 * Read-only: nothing here creates, changes or moves a file.
 */
import { AgentError } from '../../shared/types/results';

/** One `Change` of the user's feed, reduced to the fields a hint needs. */
export interface DriveChange {
  fileId: string;
  /** The file was removed from the user's view (deleted, or access lost); `file` is then absent. */
  removed: boolean;
  /** RFC 3339 time of the change, as Google sent it. */
  time?: string;
  file?: {
    id: string;
    parents?: string[];
    trashed?: boolean;
    mimeType?: string;
    modifiedTime?: string;
    version?: string;
  };
}

/** One page of the feed, or the reply of `getStartPageToken` (no changes, `newStartPageToken` set). */
export interface DriveChangesPage {
  changes: DriveChange[];
  /** More pages follow; this page "may be incomplete" without them. */
  nextPageToken?: string;
  /** Present only on the last page: the token for the next check. */
  newStartPageToken?: string;
}

/** Drive's maximum page size for `changes.list` (larger values are coerced). */
export const CHANGES_PAGE_SIZE = 1_000;

/** Partial response: only what the hint maps to folders. */
export const CHANGES_FIELDS = 'nextPageToken,newStartPageToken,changes(changeType,fileId,removed,time,file(id,parents,trashed,mimeType,modifiedTime,version))';

/**
 * URL of `changes.getStartPageToken` (no `pageToken`) or of one `changes.list`
 * page. `restrictToMyDrive` stays false: deliveries shared into the owner's
 * Drive without being added to My Drive must still appear; files are filtered
 * by parent folder instead.
 */
export function changesFeedUrl(driveEndpoint: string, pageToken?: string): string {
  if (pageToken === undefined) {
    const p = new URLSearchParams({ supportsAllDrives: 'true', fields: 'startPageToken' });
    return `${driveEndpoint}/changes/startPageToken?${p.toString()}`;
  }
  const p = new URLSearchParams({
    pageToken,
    pageSize: String(CHANGES_PAGE_SIZE),
    includeRemoved: 'true',
    restrictToMyDrive: 'false',
    spaces: 'drive',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    fields: CHANGES_FIELDS,
  });
  return `${driveEndpoint}/changes?${p.toString()}`;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/**
 * Parses a reply. Throws on a reply that carries no usable token, so the
 * caller falls back to a full listing (a page with neither `nextPageToken`
 * nor `newStartPageToken` cannot be continued). Unknown or malformed change
 * entries are dropped; a `drive` change (shared drive itself) has no file.
 */
export function parseChangesPage(raw: unknown, start: boolean): DriveChangesPage {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (start) {
    const token = str(r.startPageToken);
    if (!token) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive did not return a start page token.', true);
    return { changes: [], newStartPageToken: token };
  }
  const next = str(r.nextPageToken);
  const fresh = str(r.newStartPageToken);
  if (!next && !fresh) throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive returned a changes page without a continuation token.', true);
  const changes: DriveChange[] = [];
  for (const c of Array.isArray(r.changes) ? r.changes : []) {
    if (!c || typeof c !== 'object') continue;
    const x = c as Record<string, unknown>;
    if (x.changeType !== undefined && x.changeType !== 'file') continue;
    const fileId = str(x.fileId);
    if (!fileId) continue;
    const f = x.file && typeof x.file === 'object' ? (x.file as Record<string, unknown>) : undefined;
    const parents = Array.isArray(f?.parents) ? (f.parents as unknown[]).filter((p): p is string => typeof p === 'string' && !!p) : undefined;
    changes.push({
      fileId,
      removed: x.removed === true,
      ...(str(x.time) && { time: str(x.time) }),
      ...(f && {
        file: {
          id: str(f.id) ?? fileId,
          ...(parents && { parents }),
          ...(typeof f.trashed === 'boolean' && { trashed: f.trashed }),
          ...(str(f.mimeType) && { mimeType: str(f.mimeType) }),
          ...(str(f.modifiedTime) && { modifiedTime: str(f.modifiedTime) }),
          ...(str(f.version) && { version: str(f.version) }),
        },
      }),
    });
  }
  return { changes, ...(next && { nextPageToken: next }), ...(fresh && { newStartPageToken: fresh }) };
}

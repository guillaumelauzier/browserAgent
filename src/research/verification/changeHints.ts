/**
 * Drive changes feed as an indexing HINT for research verification
 * (Session 03, #174 and #5; owner decision 2026-12-19).
 *
 * The feed only chooses WHICH folders to list and WHICH assignments to recheck
 * on this check. It never verifies, never marks a delivery missing, and never
 * replaces content verification: the caller runs Session 02's unchanged
 * `verifyDelivery` / `recheckReceipt` (through the project verifier) on what
 * the plan names, and those read the file back from Google.
 *
 * A full listing of every watched folder (all open assignments) is planned:
 * - on the first check of a project (no stored token);
 * - when the connected account differs from the one the token was taken with;
 * - on every 5th check (4 hint checks, then a full one);
 * - when Drive rejects the token, on any feed error, when the feed is longer
 *   than `CHANGE_HINT_LIMITS.maxPages`, or when the port has no feed.
 *
 * Tokens are kept per project in `chrome.storage.local`
 * (`verificationChangeTokens`), next to `verificationFileIndex`, with the
 * opaque account ID they were taken with. They are never shared across
 * projects or accounts, never synced and never exported. A token holds no
 * file, folder or account data of its own.
 *
 * Read-only toward Google: only `changes.getStartPageToken` and `changes.list`.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import type { DriveChange, DriveChangesPage } from '../../integrations/google-drive/changesFeed';
import type { RegistryProject } from '../orchestration/registry';
import type { ProjectVerificationProfile } from './projectProfile';
import type { FileIndexEntry } from './projectScope';

/** Optional Drive port method (the production `createDriveReadPort` has it when `DriveClient` does). */
export interface DriveChangesPort {
  /** No `pageToken`: a fresh start token (in `newStartPageToken`). With it: one `changes.list` page. */
  changesFeed(pageToken?: string): Promise<DriveChangesPage>;
}

export const CHANGE_TOKEN_KEY = 'verificationChangeTokens';
export const CHANGE_TOKEN_SCHEMA = 1 as const;

export const CHANGE_HINT_LIMITS = {
  /** A full listing every Nth check (owner decision: 5). */
  fullEvery: 5,
  /** Feed pages read in one check (1,000 changes each) before falling back to a full listing. */
  maxPages: 10,
  /** Stored projects. */
  maxProjects: 500,
  /** Longest token accepted from Drive or from storage. */
  maxTokenChars: 512,
};

export interface ChangeTokenState {
  token: string;
  /** Opaque account ID the token was taken with; absent when none was known. */
  accountId?: string;
  /** Hint checks since the last full listing. */
  hintChecks: number;
  updatedAt: number;
}

interface StoredTokens {
  schema: typeof CHANGE_TOKEN_SCHEMA;
  projects: Record<string, ChangeTokenState>;
}

const validState = (s: unknown): s is ChangeTokenState => {
  if (!s || typeof s !== 'object') return false;
  const x = s as Partial<ChangeTokenState>;
  return (
    typeof x.token === 'string' &&
    !!x.token &&
    x.token.length <= CHANGE_HINT_LIMITS.maxTokenChars &&
    (x.accountId === undefined || typeof x.accountId === 'string') &&
    typeof x.hintChecks === 'number' &&
    Number.isInteger(x.hintChecks) &&
    x.hintChecks >= 0 &&
    typeof x.updatedAt === 'number'
  );
};

const sameState = (a: ChangeTokenState | undefined, b: ChangeTokenState | undefined) =>
  a === undefined || b === undefined ? a === b : a.token === b.token && a.accountId === b.accountId && a.hintChecks === b.hintChecks && a.updatedAt === b.updatedAt;

/** Per-project change tokens in one `chrome.storage.local` key. Writes are serialised. */
export class ChangeTokenStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly area: KeyValueArea) {}

  private async read(): Promise<StoredTokens> {
    const raw = (await this.area.get(CHANGE_TOKEN_KEY))[CHANGE_TOKEN_KEY] as Partial<StoredTokens> | undefined;
    if (!raw || raw.schema !== CHANGE_TOKEN_SCHEMA || typeof raw.projects !== 'object' || raw.projects === null) return { schema: CHANGE_TOKEN_SCHEMA, projects: {} };
    const projects: Record<string, ChangeTokenState> = {};
    // An entry that does not validate is dropped: the project then gets a full listing.
    for (const [id, s] of Object.entries(raw.projects)) if (validState(s)) projects[id] = { token: s.token, ...(s.accountId !== undefined && { accountId: s.accountId }), hintChecks: s.hintChecks, updatedAt: s.updatedAt };
    return { schema: CHANGE_TOKEN_SCHEMA, projects };
  }

  private write<T>(fn: (s: StoredTokens) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const s = await this.read();
      const out = fn(s);
      await this.area.set({ [CHANGE_TOKEN_KEY]: s });
      return out;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async get(projectId: string): Promise<ChangeTokenState | undefined> {
    return (await this.read()).projects[projectId];
  }

  /**
   * Stores `next` (or removes the entry when `next` is undefined) only if the
   * project's entry still equals `expected`: a concurrent reset or check wins
   * and this commit is dropped. Returns whether it was written.
   */
  compareAndSet(projectId: string, expected: ChangeTokenState | undefined, next: ChangeTokenState | undefined): Promise<boolean> {
    if (next && !validState(next)) return Promise.resolve(false);
    return this.write((s) => {
      if (!sameState(s.projects[projectId], expected)) return false;
      if (next) {
        if (!(projectId in s.projects) && Object.keys(s.projects).length >= CHANGE_HINT_LIMITS.maxProjects) return false;
        s.projects[projectId] = next;
      } else delete s.projects[projectId];
      return true;
    });
  }

  /** Forgets one project's token: its next check is a full listing. */
  remove(projectId: string): Promise<void> {
    return this.write((s) => {
      delete s.projects[projectId];
    });
  }

  /** Forgets every token (call on sign-out or account change): every next check is a full listing. */
  clear(): Promise<void> {
    return this.write((s) => {
      s.projects = {};
    });
  }
}

/** An open assignment of the project and the folders its delivery may appear in. */
export interface WatchedAssignment {
  assignmentId: string;
  folderIds: readonly string[];
}

/**
 * The watched folders of open assignments, as the project verifier authorizes
 * them: the researcher's mapped submission folder, else the project root.
 * Assignments without any folder are left out (nothing to list).
 */
export function watchedAssignments(project: Pick<RegistryProject, 'drive'>, profile: Pick<ProjectVerificationProfile, 'submissionFolders'>, open: readonly { assignmentId: string; researcherId: string }[]): WatchedAssignment[] {
  const out: WatchedAssignment[] = [];
  for (const a of open) {
    const folder = profile.submissionFolders[a.researcherId] ?? project.drive.folderId;
    if (folder) out.push({ assignmentId: a.assignmentId, folderIds: [folder] });
  }
  return out;
}

export type FullListingReason = 'first_run' | 'account_changed' | 'every_nth' | 'token_rejected' | 'feed_error' | 'too_many_pages' | 'no_feed';

/**
 * What to check now. There is deliberately no verdict here: `verified`,
 * `missing` and receipts come only from the normal verification the caller
 * runs on `assignmentIds`. Assignments not named are simply not rechecked on
 * this check; they must not be marked missing because of it.
 */
export interface ChangeCheckPlan {
  mode: 'full' | 'hint';
  /** Why a full listing was chosen (full mode only). */
  reason?: FullListingReason;
  /** Watched folders to list now (all of them in full mode). */
  folderIds: string[];
  /** Open or indexed assignments to run through normal verification now (all open ones in full mode). */
  assignmentIds: string[];
  /** Feed requests made for this plan (count only). */
  feedRequests: number;
  /** Changes read from the feed and how many touched this project (counts only, no IDs). */
  changesRead: number;
  changesMatched: number;
  /**
   * Persists the next token and check counter. Call it only after the planned
   * listings and rechecks ran; without it the same changes are read again on
   * the next check (safe). Dropped when the project's token changed meanwhile.
   */
  commit(): Promise<boolean>;
}

export interface ChangeCheckInput {
  projectId: string;
  /** The connected Google account (opaque ID), or undefined when unknown. */
  accountId: string | undefined;
  /** Open assignments of THIS project and their watched folders. */
  assignments: readonly WatchedAssignment[];
  /** THIS project's file → assignment index (`FileIndexStore.load` / `ledger.fileIndex`), a hint itself. */
  fileIndex?: readonly FileIndexEntry[];
}

export interface ChangeHintOptions {
  /** The project's own Drive port; without `changesFeed` every check is a full listing. */
  port: Partial<DriveChangesPort>;
  store: ChangeTokenStore;
  now?: () => number;
  fullEvery?: number;
  maxPages?: number;
}

const uniq = (xs: Iterable<string>) => [...new Set(xs)];

function rejectedToken(e: unknown): boolean {
  const d = (e && typeof e === 'object' && 'details' in e ? (e as { details?: unknown }).details : undefined) as { status?: unknown; httpStatus?: unknown } | undefined;
  const status = typeof d?.status === 'number' ? d.status : typeof d?.httpStatus === 'number' ? d.httpStatus : undefined;
  const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
  return status === 400 || status === 404 || status === 410 || code === 'NOT_FOUND' || code === 'INVALID_ACTION';
}

/** Assignments and folders of THIS project touched by `changes`; everything else is ignored. */
export function matchChanges(changes: readonly DriveChange[], assignments: readonly WatchedAssignment[], fileIndex: readonly FileIndexEntry[] = []): { folderIds: string[]; assignmentIds: string[]; matched: number } {
  const byFolder = new Map<string, string[]>();
  for (const a of assignments) for (const f of a.folderIds) byFolder.set(f, [...(byFolder.get(f) ?? []), a.assignmentId]);
  const byFile = new Map<string, string[]>();
  for (const e of fileIndex) byFile.set(e.fileId, [...(byFile.get(e.fileId) ?? []), e.assignmentId]);
  const folders = new Set<string>();
  const ids = new Set<string>();
  let matched = 0;
  for (const c of changes) {
    let hit = false;
    // A file this project already indexed: removed, trashed, edited or moved. Recheck its assignment.
    for (const a of byFile.get(c.fileId) ?? []) {
      ids.add(a);
      hit = true;
    }
    // A removed change usually carries no file (so no parents): without an index entry it cannot be placed and is ignored.
    for (const p of c.file?.parents ?? []) {
      const owners = byFolder.get(p);
      if (!owners) continue;
      folders.add(p);
      for (const a of owners) ids.add(a);
      hit = true;
    }
    if (hit) matched++;
  }
  return { folderIds: [...folders], assignmentIds: [...ids], matched };
}

/**
 * Plans one check of one project. Reads only the changes feed (never file
 * metadata or content). The returned plan must be followed by normal
 * verification of `assignmentIds`, then `commit()`.
 */
export async function planChangeCheck(input: ChangeCheckInput, opts: ChangeHintOptions): Promise<ChangeCheckPlan> {
  const now = opts.now ?? Date.now;
  const fullEvery = Math.max(1, opts.fullEvery ?? CHANGE_HINT_LIMITS.fullEvery);
  const maxPages = Math.max(1, opts.maxPages ?? CHANGE_HINT_LIMITS.maxPages);
  const { projectId, accountId } = input;
  const allFolders = uniq(input.assignments.flatMap((a) => a.folderIds));
  const allIds = uniq(input.assignments.map((a) => a.assignmentId));
  const feed = opts.port.changesFeed?.bind(opts.port);
  const stored = await opts.store.get(projectId);
  let feedRequests = 0;
  let changesRead = 0;

  const full = async (reason: FullListingReason): Promise<ChangeCheckPlan> => {
    // The fresh token is taken BEFORE the caller lists, so a change made during the listing is read next time.
    let token: string | undefined;
    if (feed) {
      try {
        feedRequests++;
        token = (await feed()).newStartPageToken;
      } catch {
        token = undefined;
      }
    }
    const next: ChangeTokenState | undefined = token ? { token, ...(accountId !== undefined && { accountId }), hintChecks: 0, updatedAt: now() } : undefined;
    return {
      mode: 'full',
      reason,
      folderIds: allFolders,
      assignmentIds: allIds,
      feedRequests,
      changesRead,
      changesMatched: 0,
      // Without a fresh token the stored one is removed, so the next check is a full listing again.
      commit: () => (next || stored ? opts.store.compareAndSet(projectId, stored, next) : Promise.resolve(true)),
    };
  };

  if (!feed) return full('no_feed');
  if (!stored) return full('first_run');
  if (stored.accountId !== accountId) return full('account_changed');
  if (stored.hintChecks + 1 >= fullEvery) return full('every_nth');

  const changes: DriveChange[] = [];
  let cursor = stored.token;
  let fresh: string | undefined;
  for (let page = 0; page < maxPages && fresh === undefined; page++) {
    let r: DriveChangesPage;
    try {
      feedRequests++;
      r = await feed(cursor);
    } catch (e) {
      return full(rejectedToken(e) ? 'token_rejected' : 'feed_error');
    }
    changes.push(...r.changes);
    changesRead += r.changes.length;
    if (r.newStartPageToken) fresh = r.newStartPageToken;
    else if (r.nextPageToken && r.nextPageToken !== cursor) cursor = r.nextPageToken;
    else return full('feed_error');
  }
  if (fresh === undefined) return full('too_many_pages');

  const m = matchChanges(changes, input.assignments, input.fileIndex);
  const next: ChangeTokenState = { token: fresh, ...(accountId !== undefined && { accountId }), hintChecks: stored.hintChecks + 1, updatedAt: now() };
  return {
    mode: 'hint',
    folderIds: m.folderIds,
    assignmentIds: m.assignmentIds,
    feedRequests,
    changesRead,
    changesMatched: m.matched,
    commit: () => opts.store.compareAndSet(projectId, stored, next),
  };
}

/**
 * Drive changes feed as a HINT (#174, #5; owner decision): src/research/verification/changeHints.ts,
 * src/integrations/google-drive/changesFeed.ts and `DriveClient.changesFeed`.
 *
 * Fake feed and fake fetch only, every ID synthetic ("Synthetic…0000"); nothing
 * talks to Google. These are mock results, not live certification.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { CHANGES_FIELDS, changesFeedUrl, parseChangesPage, type DriveChange, type DriveChangesPage } from '../../src/integrations/google-drive/changesFeed';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { CHANGE_TOKEN_KEY, ChangeTokenStore, matchChanges, planChangeCheck, watchedAssignments, type ChangeCheckPlan, type DriveChangesPort, type WatchedAssignment } from '../../src/research/verification/changeHints';
import { createDriveReadPort } from '../../src/research/verification/drivePorts';
import type { FileIndexEntry } from '../../src/research/verification/projectScope';
import { memoryArea } from '../../src/crm/store';
import { AgentError } from '../../src/shared/types/results';

const DRIVE = 'https://drive.fixture.test/drive/v3';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const ACCOUNT_A = 'SyntheticAccountA0000';
const ACCOUNT_B = 'SyntheticAccountB0000';

/** A user-wide feed: one log of changes, tokens are positions in it. */
class FakeFeed implements DriveChangesPort {
  readonly log: DriveChange[] = [];
  calls: (string | undefined)[] = [];
  pageSize = 1_000;
  failNext: unknown;
  /** Read methods a verifier would use: the hint must never call them. */
  readonly fileMeta = vi.fn(async () => {
    throw new Error('the hint must not read file metadata');
  });
  readonly readText = vi.fn(async () => {
    throw new Error('the hint must not read content');
  });
  readonly listFolder = vi.fn(async () => {
    throw new Error('the hint must not list folders');
  });

  push(...c: DriveChange[]) {
    this.log.push(...c);
  }
  async changesFeed(pageToken?: string): Promise<DriveChangesPage> {
    this.calls.push(pageToken);
    if (this.failNext !== undefined) {
      const e = this.failNext;
      this.failNext = undefined;
      throw e;
    }
    if (pageToken === undefined) return { changes: [], newStartPageToken: `SyntheticToken-${this.log.length}` };
    const m = /^SyntheticToken-(\d+)$/.exec(pageToken);
    if (!m) throw new AgentError('DATA_SOURCE_ERROR', 'Invalid Value', false, { status: 400 });
    const from = Number(m[1]);
    const page = this.log.slice(from, from + this.pageSize);
    const end = from + page.length;
    return end < this.log.length ? { changes: page, nextPageToken: `SyntheticToken-${end}` } : { changes: page, newStartPageToken: `SyntheticToken-${end}` };
  }
}

const folderOf = (p: string, r: number) => `SyntheticSub-${p}-r${r}-0000`;
const assignments = (p: string, n = 4): WatchedAssignment[] => Array.from({ length: n }, (_, r) => ({ assignmentId: `ASG-${p}-${r}`, folderIds: [folderOf(p, r)] }));
const fileChange = (fileId: string, parents: string[], extra: Partial<NonNullable<DriveChange['file']>> = {}): DriveChange => ({ fileId, removed: false, time: new Date(T0).toISOString(), file: { id: fileId, parents, ...extra } });
const removedChange = (fileId: string): DriveChange => ({ fileId, removed: true, time: new Date(T0).toISOString() });
const indexEntry = (fileId: string, assignmentId: string): FileIndexEntry => ({ fileId, assignmentId, waveId: 'W1', revisionKey: 'v3', verifiedAt: T0 });

function setup() {
  const area = memoryArea();
  const store = new ChangeTokenStore(area);
  const feed = new FakeFeed();
  let t = T0;
  const opts = { port: feed, store, now: () => ++t };
  return { area, store, feed, opts };
}

async function check(s: ReturnType<typeof setup>, projectId: string, extra: { accountId?: string | undefined; assignments?: WatchedAssignment[]; fileIndex?: FileIndexEntry[] } = {}): Promise<ChangeCheckPlan> {
  const plan = await planChangeCheck({ projectId, accountId: 'accountId' in extra ? extra.accountId : ACCOUNT_A, assignments: extra.assignments ?? assignments(projectId), ...(extra.fileIndex && { fileIndex: extra.fileIndex }) }, s.opts);
  await plan.commit();
  return plan;
}

describe('changes feed hint: planning (fake feed, synthetic IDs, not live)', () => {
  it('never verifies: the plan carries no verdict and only the changes feed is read', async () => {
    const s = setup();
    await check(s, 'P1');
    s.feed.push(fileChange('SyntheticFile-P1-0-0000', [folderOf('P1', 0)]));
    const plan = await check(s, 'P1');
    expect(plan.mode).toBe('hint');
    expect(plan.assignmentIds).toEqual(['ASG-P1-0']);
    expect(Object.keys(plan).sort()).toEqual(['assignmentIds', 'changesMatched', 'changesRead', 'commit', 'feedRequests', 'folderIds', 'mode']);
    for (const k of ['verified', 'status', 'receipt', 'missing']) expect(plan).not.toHaveProperty(k);
    expect(s.feed.fileMeta).not.toHaveBeenCalled();
    expect(s.feed.readText).not.toHaveBeenCalled();
    expect(s.feed.listFolder).not.toHaveBeenCalled();
    // Unchanged assignments are not named at all: no "missing" can be derived from the hint.
    expect(plan.assignmentIds).not.toContain('ASG-P1-1');
  });

  it('first run is a full listing of every watched folder, then a full listing on every 5th check', async () => {
    const s = setup();
    const modes: string[] = [];
    const reasons: (string | undefined)[] = [];
    for (let i = 0; i < 11; i++) {
      const p = await check(s, 'P1');
      modes.push(p.mode);
      reasons.push(p.reason);
      if (p.mode === 'full') {
        expect(p.folderIds.sort()).toEqual(assignments('P1').map((a) => a.folderIds[0]).sort());
        expect(p.assignmentIds.sort()).toEqual(assignments('P1').map((a) => a.assignmentId).sort());
      }
    }
    expect(modes).toEqual(['full', 'hint', 'hint', 'hint', 'hint', 'full', 'hint', 'hint', 'hint', 'hint', 'full']);
    expect(reasons[0]).toBe('first_run');
    expect(reasons[5]).toBe('every_nth');
    expect(reasons[10]).toBe('every_nth');
  });

  it('an idle hint check costs one feed request and plans nothing', async () => {
    const s = setup();
    await check(s, 'P1');
    s.feed.calls = [];
    const p = await check(s, 'P1');
    expect(p).toMatchObject({ mode: 'hint', folderIds: [], assignmentIds: [], feedRequests: 1, changesRead: 0 });
    expect(s.feed.calls).toEqual(['SyntheticToken-0']);
  });

  it('persists the token per project, never shares it across projects, and a change in B never triggers A', async () => {
    const s = setup();
    await check(s, 'PA', { assignments: assignments('PA') });
    s.feed.push(fileChange('SyntheticEarly-0000', ['SyntheticElsewhere0000']));
    await check(s, 'PB', { assignments: assignments('PB') });
    const a = await s.store.get('PA');
    const b = await s.store.get('PB');
    expect(a?.token).toBe('SyntheticToken-0');
    expect(b?.token).toBe('SyntheticToken-1');

    s.feed.push(fileChange('SyntheticFile-PB-2-0000', [folderOf('PB', 2)]));
    const pa = await check(s, 'PA', { assignments: assignments('PA') });
    const pb = await check(s, 'PB', { assignments: assignments('PB') });
    expect(pa).toMatchObject({ mode: 'hint', folderIds: [], assignmentIds: [], changesMatched: 0 });
    expect(pb).toMatchObject({ mode: 'hint', folderIds: [folderOf('PB', 2)], assignmentIds: ['ASG-PB-2'], changesMatched: 1 });
    // Each project advanced only its own token and counter.
    expect((await s.store.get('PA'))?.hintChecks).toBe(1);
    expect((await s.store.get('PB'))?.hintChecks).toBe(1);
    await s.store.remove('PB');
    expect(await s.store.get('PA')).toBeDefined();
  });

  it('a token is never used for another account: account change means a full listing and a new token', async () => {
    const s = setup();
    await check(s, 'P1', { accountId: ACCOUNT_A });
    await check(s, 'P1', { accountId: ACCOUNT_A });
    s.feed.calls = [];
    const p = await check(s, 'P1', { accountId: ACCOUNT_B });
    expect(p).toMatchObject({ mode: 'full', reason: 'account_changed' });
    // Only a fresh start token was requested; the old account's token was not sent.
    expect(s.feed.calls).toEqual([undefined]);
    expect(await s.store.get('P1')).toMatchObject({ accountId: ACCOUNT_B, hintChecks: 0 });
    // Unknown account after a known one: also a reset.
    expect((await check(s, 'P1', { accountId: undefined })).reason).toBe('account_changed');
    // clear() (sign-out or account switch) resets every project.
    await check(s, 'P2', { accountId: undefined });
    await s.store.clear();
    expect((await check(s, 'P1', { accountId: undefined })).reason).toBe('first_run');
    expect((await check(s, 'P2', { accountId: undefined })).reason).toBe('first_run');
  });

  it('an invalid or rejected token falls back to a full listing and a fresh token', async () => {
    const s = setup();
    await check(s, 'P1');
    const stored = (await s.store.get('P1'))!;
    await s.store.compareAndSet('P1', stored, { ...stored, token: 'NotASyntheticTokenValue' });
    const p = await check(s, 'P1');
    expect(p).toMatchObject({ mode: 'full', reason: 'token_rejected' });
    expect((await s.store.get('P1'))?.token).toBe('SyntheticToken-0');
    for (const err of [new AgentError('NOT_FOUND', 'gone', false, { status: 404 }), new AgentError('DATA_SOURCE_ERROR', 'gone', false, { status: 410 })]) {
      s.feed.failNext = err;
      expect((await check(s, 'P1')).reason).toBe('token_rejected');
    }
  });

  it('any feed error falls back to a full listing; a failed start token leaves no token (next check full again)', async () => {
    const s = setup();
    await check(s, 'P1');
    s.feed.failNext = new AgentError('DATA_SOURCE_ERROR', 'Google Drive is limiting requests.', true, { httpStatus: 403, kind: 'rate_limit' });
    expect((await check(s, 'P1')).reason).toBe('feed_error');
    // The full plan's start-token request fails too: the plan is still a full listing, and the token is dropped.
    s.feed.failNext = new Error('offline');
    const p = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { ...s.opts, store: s.store, port: { changesFeed: async () => Promise.reject(new Error('offline')) } });
    expect(p).toMatchObject({ mode: 'full', reason: 'feed_error' });
    await p.commit();
    expect(await s.store.get('P1')).toBeUndefined();
    expect((await check(s, 'P1')).reason).toBe('first_run');
  });

  it('a port without a feed always plans a full listing and stores nothing', async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) {
      const p = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { store: s.store, port: {} });
      expect(p).toMatchObject({ mode: 'full', reason: 'no_feed', feedRequests: 0 });
      await p.commit();
    }
    expect(s.area.data[CHANGE_TOKEN_KEY]).toBeUndefined();
  });

  it('a feed longer than maxPages falls back to a full listing; a multi-page feed within the bound is read whole', async () => {
    const s = setup();
    s.feed.pageSize = 2;
    await check(s, 'P1');
    for (let i = 0; i < 5; i++) s.feed.push(fileChange(`SyntheticNoise-${i}-0000`, ['SyntheticElsewhere0000']));
    s.feed.push(fileChange('SyntheticFile-P1-3-0000', [folderOf('P1', 3)]));
    const ok = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { ...s.opts, maxPages: 3 });
    expect(ok).toMatchObject({ mode: 'hint', assignmentIds: ['ASG-P1-3'], feedRequests: 3, changesRead: 6, changesMatched: 1 });
    const cut = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { ...s.opts, maxPages: 2 });
    expect(cut).toMatchObject({ mode: 'full', reason: 'too_many_pages' });
  });

  it('without commit the same changes are read again on the next check', async () => {
    const s = setup();
    await check(s, 'P1');
    s.feed.push(fileChange('SyntheticFile-P1-1-0000', [folderOf('P1', 1)]));
    const first = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, s.opts);
    expect(first.assignmentIds).toEqual(['ASG-P1-1']);
    // Not committed (the caller's verification failed): replayed.
    const again = await check(s, 'P1');
    expect(again.assignmentIds).toEqual(['ASG-P1-1']);
    // A stale commit after a newer one is dropped.
    expect(await first.commit()).toBe(false);
    expect((await s.store.get('P1'))?.hintChecks).toBe(1);
  });
});

describe('changes feed hint: matching removed, trashed and outside changes', () => {
  const asg = assignments('P1');
  const index = [indexEntry('SyntheticDelivered-P1-2-0000', 'ASG-P1-2')];

  it('a removed change of an indexed file triggers a recheck of its assignment; an unindexed removal is ignored', () => {
    expect(matchChanges([removedChange('SyntheticDelivered-P1-2-0000')], asg, index)).toEqual({ folderIds: [], assignmentIds: ['ASG-P1-2'], matched: 1 });
    expect(matchChanges([removedChange('SyntheticUnknown-0000')], asg, index)).toEqual({ folderIds: [], assignmentIds: [], matched: 0 });
  });

  it('a trashed file in a watched folder, and an indexed file moved elsewhere, are rechecked (verification decides)', () => {
    expect(matchChanges([fileChange('SyntheticNew-0000', [folderOf('P1', 0)], { trashed: true })], asg, index)).toEqual({ folderIds: [folderOf('P1', 0)], assignmentIds: ['ASG-P1-0'], matched: 1 });
    expect(matchChanges([fileChange('SyntheticDelivered-P1-2-0000', ['SyntheticElsewhere0000'])], asg, index)).toEqual({ folderIds: [], assignmentIds: ['ASG-P1-2'], matched: 1 });
  });

  it('changes outside every project folder are ignored, including changes without a file', () => {
    const outside = [fileChange('SyntheticOther-0000', ['SyntheticElsewhere0000']), fileChange('SyntheticNoParents-0000', []), { fileId: 'SyntheticBare-0000', removed: false }];
    expect(matchChanges(outside, asg, index)).toEqual({ folderIds: [], assignmentIds: [], matched: 0 });
  });

  it('a change in another project never matches: only this project’s folders and index are used', () => {
    const other = [fileChange('SyntheticFile-P2-0-0000', [folderOf('P2', 0)]), removedChange('SyntheticDelivered-P2-0-0000')];
    expect(matchChanges(other, asg, index)).toEqual({ folderIds: [], assignmentIds: [], matched: 0 });
  });

  it('assignments sharing a folder are all rechecked when that folder changes', () => {
    const shared: WatchedAssignment[] = [
      { assignmentId: 'ASG-1', folderIds: ['SyntheticRoot-P1-0000'] },
      { assignmentId: 'ASG-2', folderIds: ['SyntheticRoot-P1-0000'] },
    ];
    expect(matchChanges([fileChange('SyntheticX-0000', ['SyntheticRoot-P1-0000'])], shared).assignmentIds.sort()).toEqual(['ASG-1', 'ASG-2']);
  });

  it('watchedAssignments uses the mapped submission folder, else the project root', () => {
    const project = { drive: { folderId: 'SyntheticRoot-P1-0000', libraryFolderIds: [] } };
    const profile = { submissionFolders: { r1: 'SyntheticSub-P1-r1-0000' } };
    expect(watchedAssignments(project, profile, [{ assignmentId: 'A1', researcherId: 'r1' }, { assignmentId: 'A2', researcherId: 'r2' }])).toEqual([
      { assignmentId: 'A1', folderIds: ['SyntheticSub-P1-r1-0000'] },
      { assignmentId: 'A2', folderIds: ['SyntheticRoot-P1-0000'] },
    ]);
    expect(watchedAssignments({ drive: { libraryFolderIds: [] } }, { submissionFolders: {} }, [{ assignmentId: 'A3', researcherId: 'r3' }])).toEqual([]);
  });
});

describe('change token store (local only)', () => {
  it('keeps one chrome.storage.local key with tokens and counters only, and drops invalid entries', async () => {
    const s = setup();
    await check(s, 'P1');
    expect(Object.keys(s.area.data)).toEqual([CHANGE_TOKEN_KEY]);
    const raw = s.area.data[CHANGE_TOKEN_KEY] as { schema: number; projects: Record<string, Record<string, unknown>> };
    expect(raw.schema).toBe(1);
    expect(Object.keys(raw.projects.P1!).sort()).toEqual(['accountId', 'hintChecks', 'token', 'updatedAt']);
    raw.projects.P2 = { token: '', hintChecks: 0, updatedAt: 1 };
    raw.projects.P3 = { token: 'SyntheticToken-0', hintChecks: -1, updatedAt: 1 };
    expect(await s.store.get('P2')).toBeUndefined();
    expect(await s.store.get('P3')).toBeUndefined();
    s.area.data[CHANGE_TOKEN_KEY] = { schema: 99, projects: raw.projects };
    expect(await s.store.get('P1')).toBeUndefined();
  });
});

describe('DriveClient.changesFeed and the production port (fake fetch)', () => {
  function client(reply: (url: URL) => Response) {
    const urls: URL[] = [];
    const scopesSeen: string[][] = [];
    const auth = {
      getToken: async (scopes: string[]) => {
        scopesSeen.push(scopes);
        return 'synthetic-token';
      },
      invalidate: async () => undefined,
    };
    const fetchFn = async (input: string) => {
      const u = new URL(input);
      urls.push(u);
      return reply(u);
    };
    const dc = new DriveClient(auth, fetchFn as never, { drive: DRIVE, upload: 'https://drive.fixture.test/upload' }, { scopes: [SCOPES.driveReadonly], sleep: async () => undefined });
    return { dc, urls, scopesSeen };
  }
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

  it('asks getStartPageToken and changes.list with the documented parameters, under the existing read-only scope', async () => {
    const { dc, urls, scopesSeen } = client((u) => (u.pathname.endsWith('/startPageToken') ? json({ startPageToken: 'SyntheticToken-7' }) : json({ changes: [{ changeType: 'file', fileId: 'SyntheticF0000', removed: false, file: { id: 'SyntheticF0000', parents: ['SyntheticP0000'], trashed: false } }], newStartPageToken: 'SyntheticToken-8' })));
    expect(await dc.changesFeed()).toEqual({ changes: [], newStartPageToken: 'SyntheticToken-7' });
    const page = await dc.changesFeed('SyntheticToken-7');
    expect(page).toEqual({ changes: [{ fileId: 'SyntheticF0000', removed: false, file: { id: 'SyntheticF0000', parents: ['SyntheticP0000'], trashed: false } }], newStartPageToken: 'SyntheticToken-8' });
    expect(urls[0]!.pathname).toBe('/drive/v3/changes/startPageToken');
    expect(urls[0]!.searchParams.get('fields')).toBe('startPageToken');
    const list = urls[1]!;
    expect(list.pathname).toBe('/drive/v3/changes');
    expect(Object.fromEntries(list.searchParams)).toEqual({
      pageToken: 'SyntheticToken-7',
      pageSize: '1000',
      includeRemoved: 'true',
      restrictToMyDrive: 'false',
      spaces: 'drive',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: CHANGES_FIELDS,
    });
    // No new scope: the research client's drive.readonly is what is asked for.
    expect(new Set(scopesSeen.flat())).toEqual(new Set([SCOPES.driveReadonly]));
  });

  it('parses defensively: drops malformed and shared-drive entries, refuses a page without a token', () => {
    expect(changesFeedUrl(DRIVE)).toContain('/changes/startPageToken?');
    expect(
      parseChangesPage({ changes: [null, { fileId: '' }, { changeType: 'drive', driveId: 'SyntheticDrive0000' }, { fileId: 'SyntheticG0000', removed: true }, { fileId: 'SyntheticH0000', file: { parents: ['SyntheticP0000', 3] } }], nextPageToken: 'SyntheticToken-2' }, false),
    ).toEqual({ changes: [{ fileId: 'SyntheticG0000', removed: true }, { fileId: 'SyntheticH0000', removed: false, file: { id: 'SyntheticH0000', parents: ['SyntheticP0000'] } }], nextPageToken: 'SyntheticToken-2' });
    expect(() => parseChangesPage({ changes: [] }, false)).toThrow(AgentError);
    expect(() => parseChangesPage({}, true)).toThrow(AgentError);
  });

  it('a rejected token reaches the planner as a 400 and becomes a full listing', async () => {
    const { dc } = client((u) => (u.pathname.endsWith('/startPageToken') ? json({ startPageToken: 'SyntheticToken-1' }) : json({ error: { code: 400, message: 'Invalid Value', errors: [{ reason: 'invalid' }] } }, 400)));
    const port = createDriveReadPort(dc);
    expect(typeof port.changesFeed).toBe('function');
    const s = setup();
    await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { store: s.store, port }).then((p) => p.commit());
    const p = await planChangeCheck({ projectId: 'P1', accountId: ACCOUNT_A, assignments: assignments('P1') }, { store: s.store, port });
    expect(p).toMatchObject({ mode: 'full', reason: 'token_rejected' });
  });

  it('a port over a source without changesFeed has none (fakes keep working unchanged)', () => {
    const port = createDriveReadPort({ fileMeta: async () => ({ id: 'x', name: 'x' }), listFolderPaged: async () => ({ files: [], truncated: false }), readText: async () => '' });
    expect(port.changesFeed).toBeUndefined();
  });
});

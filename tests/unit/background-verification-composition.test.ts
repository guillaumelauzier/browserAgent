/**
 * Background composition of the production read ports (#199) and the
 * verification hub (#201) for the research loop (#42).
 * Synthetic IDs, fake HTTP and fake stores only: nothing talks to Google.
 * These are mock results, not live certification.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBackgroundVerificationHub, createLoopReadPorts, loopVerificationHook, seedReceiptLedger, storedReceiptsByProject } from '../../src/background/verificationComposition';
import { HUB_UNAVAILABLE, hubAccountCheck, hubVerifyDelivery } from '../../src/research/loop/hubGate';
import { DOC_MIME, DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { walkAncestry, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import type { RegistryProject } from '../../src/research/orchestration/registry';
import type { LoopAssignment, LoopProject, LoopProjectDetail } from '../../src/research/loop/types';
import { normalizeProfile } from '../../src/research/verification/projectProfile';
import { createReceiptLedger, ProjectScopeError, type FileIndexEntry } from '../../src/research/verification/projectScope';
import { AgentError } from '../../src/shared/types/results';
import { ChangeTokenStore } from '../../src/research/verification/changeHints';
import { accountBoundTokens, accountMismatchError } from '../../src/integrations/google-sheets/GoogleAuth';
import { createVerificationRun } from '../../src/research/verification/drivePorts';
import type { DriveChangesPage } from '../../src/integrations/google-drive/changesFeed';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { fixtureProject, T0 } from '../orchestrationFixtures';

const ROOT = join(__dirname, '../..');
const DRIVE = 'https://drive.fixture.test/drive/v3';
const SHEETS = 'https://sheets.fixture.test/v4';
const FILE = 'SyntheticDoc0001';
const SHEET = 'SyntheticSheet0000';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Records every token scope request and every HTTP method; serves synthetic metadata and register values. */
function fakeGoogle(opts: { driveStatus?: number; driveReason?: string } = {}) {
  const scopes: string[][] = [];
  const requests: { method: string; url: string }[] = [];
  const auth = { getToken: async (s: string[]) => (scopes.push([...s]), 'synthetic-token'), invalidate: async () => undefined };
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ method: init.method ?? 'GET', url });
    if (url.startsWith(DRIVE)) {
      if (opts.driveStatus) return json(opts.driveStatus, { error: { code: opts.driveStatus, message: 'Synthetic', errors: [{ reason: opts.driveReason ?? 'forbidden' }] } });
      return json(200, { id: FILE, name: 'Synthetic report', mimeType: DOC_MIME, parents: ['SyntheticFolder0000'], modifiedTime: new Date(T0).toISOString(), version: '3', webViewLink: 'https://drive.fixture.test/d/synthetic' });
    }
    if (/\/values\//.test(url)) return json(200, { values: [['Evidence ID', 'Assignment ID'], ['EV-001', 'A-001']] });
    return json(200, { spreadsheetId: SHEET, properties: { title: 'Synthetic register' }, sheets: [{ properties: { sheetId: 0, title: 'Register', index: 0, gridProperties: { rowCount: 10, columnCount: 2 } } }] });
  };
  return { scopes, requests, auth, fetchFn };
}

function receipt(projectId: string, assignmentId: string, fileId: string, verifiedAt: number): DeliveryReceipt {
  const folder = `SyntheticRoot${projectId.slice(-1).toUpperCase()}0000`;
  return { projectId, waveId: 'W-001', assignmentId, agentId: 'agent-synthetic', fileId, parentId: folder, ancestry: [folder], authorizedFolderId: folder, revisionKey: 'v:1', verifiedAt, evidenceIds: [] } as unknown as DeliveryReceipt;
}

/** A loop repository double: linked loops store receipts on `v2.receipt`. */
function fakeLoops(loops: { id: string; registryProjectId?: string; receipts: DeliveryReceipt[]; poolReceipts?: DeliveryReceipt[] }[]) {
  return {
    listProjects: async () => loops.map((l) => ({ id: l.id, ...(l.registryProjectId && { orchestration: { registryProjectId: l.registryProjectId } }) }) as unknown as LoopProject),
    detail: async (id: string): Promise<LoopProjectDetail | undefined> => {
      const l = loops.find((x) => x.id === id);
      if (!l) return undefined;
      const assignments = [...l.receipts.map((r) => ({ v2: { receipt: r } })), ...(l.poolReceipts ?? []).map((r) => ({ poolReceipt: r }))] as unknown as LoopAssignment[];
      return { project: {} as LoopProject, rounds: [], assignments, turns: [], events: [] };
    },
  };
}

const project = (tag: string): RegistryProject => {
  const p = fixtureProject({ id: `prj-${tag}`, tag, perplexity: 1, gemini: 0 });
  return { ...p, drive: { folderId: `SyntheticRoot${tag.toUpperCase()}0000`, registerSpreadsheetId: `SyntheticSheet${tag.toUpperCase()}0000`, registerRange: 'Register!A1:H', libraryFolderIds: [] } };
};

describe('background read ports (#199)', () => {
  it('Drive asks only for drive.readonly and only GETs; Sheets only reads', async () => {
    const g = fakeGoogle();
    const ports = createLoopReadPorts(new DriveClient(g.auth, g.fetchFn, { drive: DRIVE, upload: 'https://drive.fixture.test/upload' }, { scopes: [SCOPES.driveReadonly], retries: 0 }), new SheetsClient(g.auth, g.fetchFn, { sheets: SHEETS, drive: DRIVE }));
    expect((await ports.drive.fileMeta(FILE)).id).toBe(FILE);
    expect(await ports.sheets.getValues(SHEET, 'Register!A1:B')).toEqual([['Evidence ID', 'Assignment ID'], ['EV-001', 'A-001']]);
    const meta = await (ports.sheets as ReturnType<typeof createLoopReadPorts>['sheets'] & { getSheetMetadata(id: string): Promise<unknown> }).getSheetMetadata(SHEET);
    expect(meta).toEqual({ sheets: [{ title: 'Register', rowCount: 10 }] });
    await ports.drive.readMarkdown!({ id: FILE, mimeType: 'application/vnd.google-apps.document' }).catch(() => undefined);
    expect(g.requests.some((r) => r.url.includes('text%2Fmarkdown'))).toBe(true);
    // Drive token requests carry drive.readonly only (never drive.file or a write scope).
    const driveScopes = g.scopes.filter((s) => s.some((x) => x.includes('/auth/drive')));
    expect(driveScopes.length).toBeGreaterThan(0);
    for (const s of driveScopes) expect(s).toEqual([SCOPES.driveReadonly]);
    expect(g.requests.every((r) => r.method === 'GET')).toBe(true);
    // The ports expose reads only.
    // `readMarkdown` (#62) is the same export GET as `readText`, in another format.
    // `changesFeed` (#244) is a Drive GET too (changes.getStartPageToken / changes.list), a hint only.
    expect(Object.keys(ports.drive).sort()).toEqual(['changesFeed', 'fileMeta', 'listFolder', 'listFolderPaged', 'readMarkdown', 'readText']);
    // `getValuesBatch` (#174) is a Sheets values:batchGet, read-only.
    expect(Object.keys(ports.sheets).sort()).toEqual(['getSheetMetadata', 'getValues', 'getValuesBatch']);
  });

  it('a Drive 403 rate limit that persists is "try again", never "denied"', async () => {
    const g = fakeGoogle({ driveStatus: 403, driveReason: 'rateLimitExceeded' });
    const ports = createLoopReadPorts(new DriveClient(g.auth, g.fetchFn, { drive: DRIVE, upload: 'https://drive.fixture.test/upload' }, { scopes: [SCOPES.driveReadonly], retries: 1, sleep: async () => undefined }), new SheetsClient(g.auth, g.fetchFn, { sheets: SHEETS, drive: DRIVE }));
    const err = await ports.drive.fileMeta(FILE).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).details).toMatchObject({ inaccessibleReason: 'error' });
    expect((err as AgentError).details).not.toHaveProperty('status', 403);
    expect(g.requests.length).toBe(2);
  });
});

describe('background verification hub (#201)', () => {
  it('seeds the ledger with stored linked receipts per project, oldest first, and ignores others', async () => {
    const loops = fakeLoops([
      { id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-002', 'SyntheticDoc0002', T0 + 2), receipt('prj-a', 'A-001', 'SyntheticDoc0001', T0 + 1), receipt('prj-b', 'B-009', 'SyntheticDoc0009', T0)] },
      { id: 'loop-b', registryProjectId: 'prj-b', receipts: [receipt('prj-b', 'B-001', 'SyntheticDoc0003', T0)] },
      { id: 'loop-unlinked', receipts: [receipt('prj-c', 'C-001', 'SyntheticDoc0004', T0)], poolReceipts: [receipt('loop-unlinked', 'U-001', 'SyntheticDoc0005', T0)] },
    ]);
    const grouped = await storedReceiptsByProject(loops);
    expect([...grouped.keys()].sort()).toEqual(['prj-a', 'prj-b']);
    expect(grouped.get('prj-a')!.map((r) => r.assignmentId)).toEqual(['A-001', 'A-002']);
    // A receipt naming another project than the loop's link is never counted there.
    expect(grouped.get('prj-b')!.map((r) => r.assignmentId)).toEqual(['B-001']);
    const ledger = createReceiptLedger();
    expect(await seedReceiptLedger(ledger, loops)).toBe(3);
    expect(ledger.lookupFile('prj-a', 'SyntheticDoc0002')).toMatchObject({ assignmentId: 'A-002', revisionKey: 'v:1' });
    expect(ledger.receipts('prj-c')).toEqual([]);
  });

  it('builds verifiers over the registry and stored profiles, on the shared read-only ports', async () => {
    const saved: { projectId: string; entries: readonly FileIndexEntry[] }[] = [];
    const drive = { fileMeta: async () => Promise.reject(new Error('not used')), listFolder: async () => [], readText: async () => '' };
    const sheets = { getValues: async () => [] };
    const a = project('a');
    const { hub, ready } = createBackgroundVerificationHub({
      registry: { list: async () => [a, project('b')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a' }, T0)] },
      ports: { drive, sheets },
      loops: fakeLoops([{ id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-001', 'SyntheticDoc0001', T0)] }]),
      fileIndex: { save: async (projectId, entries) => void saved.push({ projectId, entries }) },
    });
    await ready;
    expect(hub.ledger.receipts('prj-a').map((r) => r.assignmentId)).toEqual(['A-001']);
    const v = await hub.verifier('prj-a');
    expect(v.receipts().map((r) => r.fileId)).toEqual(['SyntheticDoc0001']);
    await expect(hub.verifier('prj-b')).resolves.toBeDefined();
    await expect(hub.verifier('prj-unknown')).rejects.toBeInstanceOf(ProjectScopeError);
    expect((await hub.isolation()).problems.filter((x) => x.severity === 'error')).toEqual([]);
    // Seeding never writes the file index (a hint written by verifiers only).
    expect(saved).toEqual([]);
  });

  it('a profile bound to an account is not verified under an unknown account (no account ID is wired)', async () => {
    const reads: string[] = [];
    const drive = { fileMeta: async (id: string) => (reads.push(id), Promise.reject(new Error('not used'))), listFolder: async () => (reads.push('list'), []), readText: async () => '' };
    const { hub, ready } = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-a' }, T0)] },
      ports: { drive, sheets: { getValues: async () => [] } },
      loops: fakeLoops([{ id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-001', 'SyntheticDoc0001', T0)] }]),
    });
    await ready;
    const res = await (await hub.verifier('prj-a')).recheckReceipt(hub.ledger.receipts('prj-a')[0]!);
    expect(res.valid).toBe(false);
    expect(res.scope.status).toBe('account_mismatch');
    expect(reads).toEqual([]);
  });

  it('the connected account is wired: a bound project is checked against it, with no Google read for the check', async () => {
    const reads: string[] = [];
    const drive = { fileMeta: async (id: string) => (reads.push(id), Promise.reject(new Error('not used'))), listFolder: async () => (reads.push('list'), []), readText: async () => (reads.push('text'), '') };
    let current: string | undefined = 'synthetic-account-a';
    const v = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-a' }, T0)] },
      ports: { drive, sheets: { getValues: async () => (reads.push('values'), []) } },
      loops: fakeLoops([]),
      currentAccountId: async () => current,
    });
    const hook = loopVerificationHook(v);
    // The check is the verifier's own accountOk() (#249): no probe receipt, no recheck.
    const calls = { accountOk: 0, recheck: 0 };
    const spied = {
      ...hook,
      verifierFor: async (id: string) => {
        const ver = await hook.verifierFor(id);
        return { ...ver, accountOk: () => (calls.accountOk++, ver.accountOk()), recheckReceipt: (r: DeliveryReceipt) => (calls.recheck++, ver.recheckReceipt(r)) };
      },
    };
    expect(await hubAccountCheck(spied, 'prj-a')).toEqual({ status: 'ok' });
    expect(calls).toEqual({ accountOk: 1, recheck: 0 });
    current = 'synthetic-account-b';
    expect(await hubAccountCheck(hook, 'prj-a')).toMatchObject({ status: 'held', message: expect.stringMatching(/bound to a different Google account/) });
    current = undefined;
    expect(await hubAccountCheck(hook, 'prj-a')).toMatchObject({ status: 'held' });
    expect(reads).toEqual([]);
  });

  it("delivery uses the stricter of the loop's and the profile's minChars (verifier.deliveryPolicy())", async () => {
    const v = createBackgroundVerificationHub({
      registry: { list: async () => [project('a'), project('b')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', deliveryPolicy: { minChars: 5_000 } }, T0)] },
      ports: { drive: { fileMeta: async () => Promise.reject(new Error('x')), listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } },
      loops: fakeLoops([]),
    });
    const hook = loopVerificationHook(v);
    const seen: (number | undefined)[] = [];
    const spied = {
      ...hook,
      verifierFor: async (id: string) => {
        const ver = await hook.verifierFor(id);
        return { ...ver, verifyDelivery: (input: Parameters<typeof ver.verifyDelivery>[0]) => (seen.push(input.minChars), Promise.reject(new ProjectScopeError('busy', 'stop here (synthetic)'))) };
      },
    };
    for (const [id, loopMin] of [['prj-a', 200], ['prj-a', 9_000], ['prj-b', 200]] as const) await hubVerifyDelivery(spied, id, { minChars: loopMin } as never);
    expect(seen).toEqual([5_000, 9_000, 200]);
  });

  it('a failing receipt load is reported once and fails closed: the hook gives no verifier', async () => {
    const errors: unknown[] = [];
    const v = createBackgroundVerificationHub(
      { registry: { list: async () => [project('a')] }, profiles: { all: async () => [] }, ports: { drive: { fileMeta: async () => Promise.reject(new Error('x')), listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } }, loops: { listProjects: () => Promise.reject(new Error('synthetic IndexedDB failure')), detail: async () => undefined } },
      (e) => errors.push(e),
    );
    await v.ready;
    expect(errors).toHaveLength(1);
    expect(v.seedFailed()).toBe(true);
    const hook = loopVerificationHook(v);
    await expect(hook.verifierFor('prj-a')).rejects.toBeInstanceOf(ProjectScopeError);
    // The gate maps it to the hub-unavailable hold; the error is not reported again.
    expect(await hubVerifyDelivery(hook, 'prj-a', {} as never)).toEqual({ status: 'error', message: HUB_UNAVAILABLE, auth: false });
    expect(await hubAccountCheck(hook, 'prj-a')).toEqual({ status: 'held', message: HUB_UNAVAILABLE });
    expect(errors).toHaveLength(1);
  });
});

describe('extension/background/index.ts composition', () => {
  const src = readFileSync(join(ROOT, 'extension/background/index.ts'), 'utf8');
  it('the loop and the hub share read-only ports built over a drive.readonly DriveClient', () => {
    expect(src).toMatch(/const loopDriveSource = new DriveClient\(google, undefined, driveEndpoints, \{ scopes: \[SCOPES\.driveReadonly\] \}\);\s*const loopReadPorts = createLoopReadPorts\(loopDriveSource, sheets\);/);
    expect(src).toMatch(/drive: loopReadPorts\.drive,\s*sheets: loopReadPorts\.sheets,/);
    expect(src).toMatch(/const verificationProfiles = new VerificationProfileStore\(chromeLocalArea\(\)\);/);
    expect(src).toMatch(/createBackgroundVerificationHub\(\s*(\/\/[^\n]*\n\s*)?\{ registry: registryStore, profiles: verificationProfiles, ports: loopReadPorts, sources: \{ drive: loopDriveSource, sheets \}, sourcesFor: loopSourcesFor, changeTokens: new ChangeTokenStore\(chromeLocalArea\(\)\), loops: loopRepo, fileIndex: new FileIndexStore\(chromeLocalArea\(\)\), currentAccountId: \(\) => google\.currentAccountId\(\[SCOPES\.driveReadonly\]\) \}/);
    // A bound project's sources take every token from its own account (#253), never interactively.
    expect(src).toMatch(/const loopSourcesFor = \(accountId: string\) => \{\s*const tokens = accountBoundTokens\(google, \(\) => accountId\);\s*return \{\s*drive: new DriveClient\(tokens, undefined, driveEndpoints, \{ scopes: \[SCOPES\.driveReadonly\] \}\),\s*sheets: new SheetsClient\(tokens,/);
    // The engine's hook carries the seeding state (fail closed); minChars comes from the verifier's deliveryPolicy().
    expect(src).toMatch(/verification: loopVerificationHook\(verification\),/);
  });
});

const memoryArea = (): KeyValueArea => {
  const m = new Map<string, unknown>();
  return { get: async (k) => (m.has(k) ? { [k]: structuredClone(m.get(k)) } : {}), set: async (o) => void Object.entries(o).forEach(([k, v]) => m.set(k, structuredClone(v))) };
};

describe('one verification pass per check (#174) and the Drive changes feed as a hint (#244)', () => {
  const AGENT_A = project('a').researchers[0]!.id;
  const FOLDER = 'SyntheticFolder0000';
  const googleFolder = () => {
    const requests: string[] = [];
    const auth = { getToken: async () => 'synthetic-token', invalidate: async () => undefined };
    const fetchFn = async (url: string): Promise<Response> => {
      requests.push(url);
      return json(200, { id: FOLDER, name: 'Synthetic folder', mimeType: 'application/vnd.google-apps.folder', parents: [], modifiedTime: new Date(T0).toISOString(), trashed: false });
    };
    return { requests, client: new DriveClient(auth, fetchFn, { drive: DRIVE, upload: 'https://drive.fixture.test/upload' }, { scopes: [SCOPES.driveReadonly], retries: 0 }) };
  };

  it('ports bound to a run read a folder\'s metadata once per pass (and again in the next pass)', async () => {
    const g = googleFolder();
    const sheets = new SheetsClient({ getToken: async () => 't', invalidate: async () => undefined }, async () => json(200, {}), { sheets: SHEETS, drive: DRIVE });
    const run = createVerificationRun();
    const inRun = createLoopReadPorts(g.client, sheets, run);
    await inRun.drive.fileMeta(FOLDER);
    await inRun.drive.fileMeta(FOLDER);
    expect(g.requests.length).toBe(1);
    expect(run.stats).toEqual({ hits: 1, misses: 1 });
    // A new pass has a new memo: nothing is kept across passes.
    await createLoopReadPorts(g.client, sheets, createVerificationRun()).drive.fileMeta(FOLDER);
    expect(g.requests.length).toBe(2);
  });

  it('during a pass the hub reads the project through the pass\'s own ports; after it, through the shared ports', async () => {
    const g = googleFolder();
    const shared: string[] = [];
    const v = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => [] },
      ports: { drive: { fileMeta: async (id: string) => (shared.push(id), Promise.reject(new AgentError('NOT_FOUND', 'synthetic'))), listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } },
      sources: { drive: g.client, sheets: new SheetsClient({ getToken: async () => 't', invalidate: async () => undefined }, async () => json(200, {}), { sheets: SHEETS, drive: DRIVE }) },
      loops: fakeLoops([{ id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-001', FOLDER, T0)] }]),
    });
    await v.ready;
    const r = v.hub.ledger.receipts('prj-a')[0]!;
    const pass = v.beginPass('prj-a');
    const nested = v.beginPass('prj-a');
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    nested.end();
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    expect(shared).toEqual([]);
    expect(g.requests.length).toBeGreaterThan(0);
    expect(pass.stats?.().hits).toBeGreaterThan(0);
    pass.end();
    pass.end(); // idempotent
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    expect(shared).toEqual([FOLDER]);
  });

  const feedHub = (opts: { tokens?: boolean; account?: string; boundTo?: string; pages?: DriveChangesPage[] }) => {
    const feed: (string | undefined)[] = [];
    const pages = [...(opts.pages ?? [])];
    const drive = {
      fileMeta: async () => Promise.reject(new Error('not used')),
      listFolder: async () => [],
      readText: async () => '',
      changesFeed: async (token?: string): Promise<DriveChangesPage> => (feed.push(token), token ? pages.shift() ?? { changes: [], newStartPageToken: 'tok-next' } : { changes: [], newStartPageToken: 'tok-1' }),
    };
    const v = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', ...(opts.boundTo && { accountId: opts.boundTo }), submissionFolders: { [AGENT_A]: 'SyntheticAgentFolderA' } }, T0)] },
      ports: { drive, sheets: { getValues: async () => [] } },
      loops: fakeLoops([]),
      ...(opts.tokens !== false && { changeTokens: new ChangeTokenStore(memoryArea()) }),
      currentAccountId: async () => opts.account,
    });
    return { v, feed };
  };
  const open = [
    { assignmentId: 'W-001-A1', researcherId: AGENT_A },
    { assignmentId: 'W-001-A2', researcherId: 'agent-b' },
  ];

  it('without a token store there is no plan: every due assignment is checked, as before', async () => {
    const { v, feed } = feedHub({ tokens: false });
    expect(await v.planCheck('prj-a', open)).toBeUndefined();
    expect(feed).toEqual([]);
  });

  it('an account-bound project under another account gets no plan and the feed is never asked', async () => {
    const { v, feed } = feedHub({ boundTo: 'synthetic-account-a', account: 'synthetic-account-b' });
    expect(await v.planCheck('prj-a', open)).toBeUndefined();
    expect(feed).toEqual([]);
  });

  it('first check is full; after commit, the feed names only the assignment whose folder changed', async () => {
    const { v, feed } = feedHub({ account: 'synthetic-account-a', pages: [{ changes: [{ fileId: 'SyntheticNewDoc', removed: false, file: { id: 'SyntheticNewDoc', parents: ['SyntheticAgentFolderA'] } } as never, { fileId: 'SyntheticOther', removed: false, file: { id: 'SyntheticOther', parents: ['SyntheticElsewhere'] } } as never], newStartPageToken: 'tok-2' }] });
    const first = (await v.planCheck('prj-a', open))!;
    expect(first).toMatchObject({ mode: 'full', reason: 'first_run', assignmentIds: ['W-001-A1', 'W-001-A2'] });
    // Not committed: the next check is a full one again.
    expect((await v.planCheck('prj-a', open))!.mode).toBe('full');
    expect(await (await v.planCheck('prj-a', open))!.commit()).toBe(true);
    const hint = (await v.planCheck('prj-a', open))!;
    expect(hint).toMatchObject({ mode: 'hint', assignmentIds: ['W-001-A1'], changesRead: 2, changesMatched: 1 });
    expect(feed.filter((t) => t === 'tok-1')).toHaveLength(1);
  });

  it('a project whose profile is not valid gets no plan (no throw, no feed request)', async () => {
    const { v, feed } = feedHub({ account: 'synthetic-account-a' });
    const badDrive = { fileMeta: async () => Promise.reject(new Error('not used')), listFolder: async () => [], readText: async () => '', changesFeed: async (): Promise<DriveChangesPage> => (feed.push('bad'), { changes: [] }) };
    const bad = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', submissionFolders: { 'agent-not-in-project': 'SyntheticAgentFolderA' } }, T0)] },
      ports: { drive: badDrive, sheets: { getValues: async () => [] } },
      loops: fakeLoops([]),
      changeTokens: new ChangeTokenStore(memoryArea()),
    });
    expect(await bad.planCheck('prj-a', open)).toBeUndefined();
    expect(await bad.planCheck('prj-unknown', open)).toBeUndefined();
    expect(feed).toEqual([]);
    void v;
  });

  it('no open assignment: no plan and no feed request', async () => {
    const { v, feed } = feedHub({ account: 'synthetic-account-a' });
    expect(await v.planCheck('prj-a', [])).toBeUndefined();
    expect(feed).toEqual([]);
  });
});

describe('account-bound read ports per project (#253)', () => {
  const FOLDER = 'SyntheticFolder0000';
  /** A Google connection double: the connected account, and every token handed out (by account) and request sent (by token). */
  function connection(connected: string) {
    const tokens: string[] = [];
    const sent: string[] = [];
    const auth = {
      getToken: async () => (tokens.push('unbound'), 'tok-unbound'),
      getTokenAs: async (_s: string[], id: string) => {
        if (id !== conn.connected) throw accountMismatchError();
        tokens.push(id);
        return `tok-${id}`;
      },
      invalidate: async () => undefined,
    };
    const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
      sent.push(new Headers(init.headers).get('authorization') ?? '');
      if (url.includes('/changes/startPageToken')) return json(200, { startPageToken: 'tok-start' });
      // A document in a subfolder of project A's root: the ancestry walk reads the subfolder's metadata (memoised per pass).
      if (url.includes('/files/SyntheticDoc0001')) return json(200, { id: 'SyntheticDoc0001', name: 'Synthetic report', mimeType: DOC_MIME, parents: ['SyntheticSubFolder01'], modifiedTime: new Date(T0).toISOString(), version: '1', trashed: false });
      if (url.includes('/files/SyntheticSubFolder01')) return json(200, { id: 'SyntheticSubFolder01', name: 'Synthetic subfolder', mimeType: 'application/vnd.google-apps.folder', parents: ['SyntheticRootA0000'], modifiedTime: new Date(T0).toISOString(), trashed: false });
      return json(200, { id: FOLDER, name: 'Synthetic folder', mimeType: 'application/vnd.google-apps.folder', parents: [], modifiedTime: new Date(T0).toISOString(), trashed: false });
    };
    const made: string[] = [];
    const sourcesFor = (accountId: string) => {
      made.push(accountId);
      const t = accountBoundTokens(auth, () => accountId);
      return { drive: new DriveClient(t, fetchFn, { drive: DRIVE, upload: 'https://drive.fixture.test/upload' }, { scopes: [SCOPES.driveReadonly], retries: 0 }), sheets: new SheetsClient(t, fetchFn, { sheets: SHEETS, drive: DRIVE }) };
    };
    const conn = { connected, tokens, sent, made, sourcesFor };
    return conn;
  }
  const hubFor = (conn: ReturnType<typeof connection>, shared: string[]) =>
    createBackgroundVerificationHub({
      registry: { list: async () => [project('a'), project('b')] },
      profiles: { all: async () => [normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-a' }, T0)] },
      ports: { drive: { fileMeta: async (id: string) => (shared.push(id), Promise.reject(new AgentError('NOT_FOUND', 'synthetic'))), listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } },
      sourcesFor: conn.sourcesFor,
      changeTokens: new ChangeTokenStore(memoryArea()),
      loops: fakeLoops([
        { id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-001', FOLDER, T0)] },
        { id: 'loop-b', registryProjectId: 'prj-b', receipts: [receipt('prj-b', 'B-001', FOLDER, T0)] },
      ]),
      currentAccountId: async () => conn.connected,
    });

  it('a bound project is read only with its own account\'s tokens (in and out of a pass, the feed included); an unbound one with the shared ports', async () => {
    const conn = connection('synthetic-account-a');
    const shared: string[] = [];
    const v = hubFor(conn, shared);
    await v.ready;
    const ra = v.hub.ledger.receipts('prj-a')[0]!;
    await (await v.hub.verifier('prj-a')).recheckReceipt(ra);
    const pass = v.beginPass('prj-a');
    await (await v.hub.verifier('prj-a')).recheckReceipt(ra);
    const plan = await v.planCheck('prj-a', [{ assignmentId: 'A-002', researcherId: project('a').researchers[0]!.id }]);
    pass.end();
    expect(plan?.mode).toBe('full');
    expect(conn.sent.length).toBeGreaterThan(2);
    expect(new Set(conn.sent)).toEqual(new Set(['Bearer tok-synthetic-account-a']));
    expect(conn.tokens.every((t) => t === 'synthetic-account-a')).toBe(true);
    // One source per account, reused.
    expect(conn.made).toEqual(['synthetic-account-a']);
    // Project B has no bound account: the shared ports, never the bound ones.
    await (await v.hub.verifier('prj-b')).recheckReceipt(v.hub.ledger.receipts('prj-b')[0]!);
    expect(shared).toEqual([FOLDER]);
  });

  it('after the connected account changes, a bound project sends nothing to Google: held before any read, and no token for another account', async () => {
    const conn = connection('synthetic-account-a');
    const v = hubFor(conn, []);
    await v.ready;
    conn.connected = 'synthetic-account-b';
    const res = await (await v.hub.verifier('prj-a')).recheckReceipt(v.hub.ledger.receipts('prj-a')[0]!);
    expect(res.scope.status).toBe('account_mismatch');
    expect(await v.planCheck('prj-a', [{ assignmentId: 'A-002', researcherId: project('a').researchers[0]!.id }])).toBeUndefined();
    expect(conn.sent).toEqual([]);
    expect(conn.tokens).toEqual([]);
  });

  it('a project rebound to another account during a pass gets a fresh folder memo: nothing read as one account serves the other', async () => {
    const conn = connection('synthetic-account-a');
    const profiles = [normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-a' }, T0)];
    const v = createBackgroundVerificationHub({
      registry: { list: async () => [project('a')] },
      profiles: { all: async () => profiles },
      ports: { drive: { fileMeta: async () => Promise.reject(new Error('not used')), listFolder: async () => [], readText: async () => '' }, sheets: { getValues: async () => [] } },
      sourcesFor: conn.sourcesFor,
      loops: fakeLoops([{ id: 'loop-a', registryProjectId: 'prj-a', receipts: [receipt('prj-a', 'A-001', 'SyntheticDoc0001', T0)] }]),
      currentAccountId: async () => conn.connected,
    });
    await v.ready;
    const r = v.hub.ledger.receipts('prj-a')[0]!;
    const sentAs = (id: string) => conn.sent.filter((h) => h === `Bearer tok-${id}`).length;
    const pass = v.beginPass('prj-a');
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    const asA = sentAs('synthetic-account-a');
    // The owner rebinds the project (and connects that account) while the pass is open.
    profiles[0] = normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-b' }, T0 + 1);
    conn.connected = 'synthetic-account-b';
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    await (await v.hub.verifier('prj-a')).recheckReceipt(r);
    pass.end();
    // Account B repeats exactly A's requests: none was answered from A's memo.
    expect(asA).toBeGreaterThan(0);
    expect(sentAs('synthetic-account-b')).toBe(asA);
  });

  it('a wrong-account read keeps its "reconnect the original account" message (classified as auth, #278)', async () => {
    const mismatch = new AgentError('AUTH_REQUIRED', accountMismatchError().message, false, { kind: 'account_mismatch' });
    const a = await walkAncestry({ fileMeta: async () => Promise.reject(mismatch) }, { parents: ['SyntheticParent0001'] }, new Set(['SyntheticRoot0001']), 5);
    expect(a).toMatchObject({ ok: false, inaccessible: { reason: 'auth', message: accountMismatchError().message } });
    const plain = await walkAncestry({ fileMeta: async () => Promise.reject(new AgentError('AUTH_REQUIRED', 'sign in')) }, { parents: ['SyntheticParent0001'] }, new Set(['SyntheticRoot0001']), 5);
    expect(plain).toMatchObject({ ok: false, inaccessible: { reason: 'auth', message: 'Connect Google Drive so deliveries can be checked.' } });
  });

  it('even past the account check (a switch in between), the bound port never gets a token of another account', async () => {
    const conn = connection('synthetic-account-b');
    const t = accountBoundTokens({ getToken: async () => 'tok-unbound', getTokenAs: async (_s, id) => (id === conn.connected ? `tok-${id}` : Promise.reject(accountMismatchError())), invalidate: async () => undefined }, () => 'synthetic-account-a');
    await expect(t.getToken([SCOPES.driveReadonly])).rejects.toMatchObject({ details: { kind: 'account_mismatch' } });
  });
});

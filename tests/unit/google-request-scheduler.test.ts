/**
 * #174 Google perf PR-2 (#5): quota-aware Google request scheduling, shared
 * rate-limit cooldown, retry rules, per-run parent-folder memo and batched
 * Sheets reads. A fake fetch answers every request; all ids are synthetic
 * ("Synthetic…0000") and nothing reaches Google. Mock results, not live
 * certification.
 */
import { describe, expect, it } from 'vitest';
import { DOC_MIME, DRIVE_DISCOVERY_PAGE_SIZE, DriveClient, FOLDER_MIME } from '../../src/integrations/google-drive/DriveClient';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { GOOGLE_LANE_LIMITS, GoogleRequestScheduler, googleRequestScheduler, rateLimitCooldownMs } from '../../src/integrations/googleRequestScheduler';
import { verifyDelivery, type VerifyDeliveryInput } from '../../src/research/orchestration/deliveryReceipt';
import { createDriveReadPort, createSheetsReadPort, createVerificationRun, toInaccessibleReason } from '../../src/research/verification/drivePorts';
import type { IntegrationCallRecord } from '../../src/agent/types';

const DRIVE = { drive: 'https://drive.fixture.test/drive/v3', upload: 'https://drive.fixture.test/upload/drive/v3' };
const SHEETS = { sheets: 'https://sheets.fixture.test/v4', drive: 'https://drive.fixture.test/drive/v3' };
const tokens = () => ({ getToken: async () => 'SyntheticToken0000', invalidate: async () => undefined });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const rateLimit403 = (reason = 'rateLimitExceeded') => json({ error: { code: 403, message: 'Synthetic', errors: [{ domain: 'usageLimits', reason, message: 'Synthetic' }] } }, 403);
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A fetch whose requests stay open until released; counts what is in flight. */
function heldFetch(answer: (url: URL, init: RequestInit) => Response = () => json({ values: [], files: [], id: 'SyntheticDoc0000' })) {
  const open: { url: URL; release: () => void }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const order: string[] = [];
  const fetchFn = (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push(url.searchParams.get('tag') ?? url.pathname);
    return new Promise((resolve, reject) => {
      const entry = {
        url,
        release: () => {
          inFlight--;
          resolve(answer(url, init));
        },
      };
      open.push(entry);
      init.signal?.addEventListener('abort', () => {
        const i = open.indexOf(entry);
        if (i >= 0) open.splice(i, 1);
        inFlight--;
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  };
  const releaseAll = async () => {
    while (open.length) {
      for (const o of open.splice(0)) o.release();
      await tick();
    }
  };
  return { fetchFn, open, order, releaseAll, get inFlight() { return inFlight; }, get maxInFlight() { return maxInFlight; } };
}

/** A fake clock whose sleep advances it and records the waits. */
function fakeTime(start = Date.UTC(2026, 11, 20)) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

describe('lane limits (owner decision: 6 Drive / 4 Sheets in flight)', () => {
  it('the defaults are 6 and 4, and the worker scheduler is shared by clients that use the real fetch', () => {
    expect(GOOGLE_LANE_LIMITS).toEqual({ drive: 6, sheets: 4 });
    expect(new DriveClient(tokens()).scheduler).toBe(googleRequestScheduler);
    expect(new SheetsClient(tokens()).scheduler).toBe(googleRequestScheduler);
    // An injected fetch (tests, bench) gets a private scheduler, so tests never share a cooldown.
    expect(new DriveClient(tokens(), async () => json({})).scheduler).not.toBe(googleRequestScheduler);
  });

  it('never has more than 6 Drive requests in flight under a load of 40, across two clients sharing the scheduler', async () => {
    const h = heldFetch();
    const scheduler = new GoogleRequestScheduler();
    const a = new DriveClient(tokens(), h.fetchFn, DRIVE, { scheduler });
    const b = new DriveClient(tokens(), h.fetchFn, DRIVE, { scheduler });
    const all = Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).readText({ id: `SyntheticDoc${String(i).padStart(4, '0')}`, mimeType: 'text/plain' }));
    await tick();
    expect(h.inFlight).toBe(6);
    expect(scheduler.stats('drive')).toMatchObject({ inFlight: 6, queued: 34 });
    await h.releaseAll();
    await Promise.all(all);
    expect(h.maxInFlight).toBe(6);
    expect(scheduler.stats('drive')).toMatchObject({ inFlight: 0, queued: 0, maxInFlight: 6, started: 40 });
  });

  it('never has more than 4 Sheets requests in flight, and Drive listings of the Sheets client use the Drive lane', async () => {
    const h = heldFetch();
    const scheduler = new GoogleRequestScheduler();
    const s = new SheetsClient(tokens(), h.fetchFn, SHEETS, { scheduler, retries: 0 });
    const reads = Array.from({ length: 20 }, (_, i) => s.getValues('SyntheticSheet0000', `Tab!A${i + 1}:B${i + 1}`));
    const lists = Array.from({ length: 3 }, (_, i) => s.listSpreadsheets(`q${i}`));
    await tick();
    expect(scheduler.stats('sheets').inFlight).toBe(4);
    expect(scheduler.stats('drive').inFlight).toBe(3);
    expect(h.inFlight).toBe(7);
    await h.releaseAll();
    await Promise.all([...reads, ...lists]);
    expect(scheduler.stats('sheets').maxInFlight).toBe(4);
  });

  it('a read joining an identical read in flight takes no slot', async () => {
    const h = heldFetch(() => json({ id: 'SyntheticFolder0000', name: 'Synthetic folder' }));
    const scheduler = new GoogleRequestScheduler({ limits: { drive: 1 } });
    const c = new DriveClient(tokens(), h.fetchFn, DRIVE, { scheduler });
    const same = [c.fileMeta('SyntheticFolder0000'), c.fileMeta('SyntheticFolder0000'), c.fileMeta('SyntheticFolder0000')];
    await tick();
    expect(h.inFlight).toBe(1);
    expect(scheduler.stats('drive').queued).toBe(0);
    await h.releaseAll();
    await Promise.all(same);
    expect(scheduler.stats('drive').started).toBe(1);
  });
});

describe('priority: CRM yields to verification', () => {
  it('a waiting verification request starts before CRM and default requests that asked earlier', async () => {
    const h = heldFetch();
    const scheduler = new GoogleRequestScheduler({ limits: { sheets: 1 } });
    const base = new SheetsClient(tokens(), h.fetchFn, SHEETS, { scheduler, retries: 0 });
    const crm = base.withLane('crm');
    const verify = base.withLane('verification');
    const first = base.getValues('SyntheticSheet0000', 'A1:A1');
    await tick();
    const c1 = crm.getValues('SyntheticSheet0000', 'C1:C1');
    const d1 = base.getValues('SyntheticSheet0000', 'D1:D1');
    const c2 = crm.getValues('SyntheticSheet0000', 'C2:C2');
    const v1 = verify.getValues('SyntheticSheet0000', 'V1:V1');
    const v2 = verify.getValues('SyntheticSheet0000', 'V2:V2');
    await tick();
    while (h.open.length) {
      h.open.shift()!.release();
      await tick();
      await tick();
    }
    await Promise.all([first, c1, d1, c2, v1, v2]);
    const ranges = h.order.map((p) => decodeURIComponent(p.split('/values/')[1] ?? ''));
    expect(ranges).toEqual(['A1:A1', 'V1:V1', 'V2:V2', 'D1:D1', 'C1:C1', 'C2:C2']);
  });

  it('a steady stream of CRM requests never holds back verification', async () => {
    const scheduler = new GoogleRequestScheduler({ limits: { drive: 1 } });
    const held = await scheduler.acquire('drive', { priority: 'crm' });
    const started: string[] = [];
    const waits = Array.from({ length: 10 }, (_, i) => scheduler.acquire('drive', { priority: 'crm' }).then((s) => (started.push(`crm${i}`), s)));
    const v = scheduler.acquire('drive', { priority: 'verification' }).then((s) => (started.push('verify'), s));
    held.release();
    (await v).release();
    for (const w of waits) (await w).release();
    expect(started[0]).toBe('verify');
  });

  it('records carry the lane; the research read ports run in the verification lane', async () => {
    const records: IntegrationCallRecord[] = [];
    const drive = new DriveClient(tokens(), async () => json({ id: 'SyntheticDoc0000', name: 'x', mimeType: DOC_MIME, parents: ['SyntheticFolder0000'] }), DRIVE, { metrics: (r) => records.push(r) });
    const sheets = new SheetsClient(tokens(), async () => json({ values: [['a']] }), SHEETS, { metrics: (r) => records.push(r) });
    await createDriveReadPort(drive).fileMeta('SyntheticDoc0000');
    await createSheetsReadPort(sheets).getValues('SyntheticSheet0000', 'A1:A1');
    await sheets.withLane('crm').getValues('SyntheticSheet0000', 'A2:A2');
    await drive.fileMeta('SyntheticDoc0000');
    expect(records.map((r) => `${r.api}.${r.lane}`)).toEqual(['drive.verification', 'sheets.verification', 'sheets.crm', 'drive.default']);
  });
});

describe('shared quota cooldown', () => {
  it('a 429 with Retry-After pauses the Drive lane for every caller, and both waits are recorded', async () => {
    const time = fakeTime();
    const scheduler = new GoogleRequestScheduler({ now: time.now, sleep: time.sleep });
    let limited = false;
    const records: IntegrationCallRecord[] = [];
    const fetchFn = async (input: string) => {
      if (!limited && input.includes('SyntheticDocA')) {
        limited = true;
        return json({ error: { code: 429 } }, 429, { 'retry-after': '2' });
      }
      return json({ id: new URL(input).pathname.split('/').at(-1), name: 'Synthetic document' });
    };
    const clientSleeps: number[] = [];
    const a = new DriveClient(tokens(), fetchFn, DRIVE, { scheduler, sleep: async (ms) => void clientSleeps.push(ms), metrics: (r) => records.push(r) });
    const b = new DriveClient(tokens(), fetchFn, DRIVE, { scheduler, metrics: (r) => records.push(r) });
    await a.fileMeta('SyntheticDocA0000');
    // A's own wait is Retry-After (2 s); the lane stays paused until then for B (the fake clock did not move).
    expect(clientSleeps).toEqual([2000]);
    expect(scheduler.stats('drive').pausedUntil).toBe(time.now() + 2000);
    await b.fileMeta('SyntheticDocB0000');
    expect(time.sleeps).toEqual([2000]);
    expect(records[0]).toMatchObject({ retries: 1, waitedMs: 2000, rateLimited: true, status: 'ok' });
    expect(records[1]).toMatchObject({ retries: 0, waitedMs: 2000, rateLimited: false, status: 'ok' });
    // The pause does not touch the Sheets lane.
    expect(scheduler.stats('sheets').pausedUntil).toBe(0);
  });

  it('a 403 userRateLimitExceeded on Sheets pauses the Sheets lane and the read is retried (reads only)', async () => {
    const time = fakeTime();
    const scheduler = new GoogleRequestScheduler({ now: time.now, sleep: time.sleep });
    const answers = [rateLimit403('userRateLimitExceeded'), json({ values: [['ok']] })];
    const calls: string[] = [];
    const s = new SheetsClient(tokens(), async (u) => (calls.push(u), answers.shift() ?? json({ values: [] })), SHEETS, { scheduler, sleep: time.sleep, random: () => 0.5 });
    expect(await s.getValues('SyntheticSheet0000', 'A1:A1')).toEqual([['ok']]);
    expect(calls).toHaveLength(2);
    // No Retry-After: full jitter on the first rate limit, 0.5 × min(30 s, 1 s).
    expect(time.sleeps).toEqual([500]);
  });

  it('Retry-After as an HTTP date is honoured and a long one is capped at 30 s', () => {
    expect(rateLimitCooldownMs(3000, 0)).toBe(3000);
    expect(rateLimitCooldownMs(120_000, 0)).toBe(30_000);
    expect(rateLimitCooldownMs(undefined, 0, () => 0.999)).toBe(999);
    expect(rateLimitCooldownMs(undefined, 3, () => 0.5)).toBe(4000);
    expect(rateLimitCooldownMs(undefined, 10, () => 1)).toBe(30_000);
    expect(rateLimitCooldownMs(undefined, 0, () => Number.NaN)).toBe(1000);
  });

  it('a later rate limit extends the pause and waiters wait again; an earlier pause is never shortened', async () => {
    const time = fakeTime();
    const scheduler = new GoogleRequestScheduler({ now: time.now, sleep: time.sleep });
    const until = scheduler.cooldown('drive', 5000);
    expect(scheduler.cooldown('drive', 1000)).toBe(until);
    const slot = await scheduler.acquire('drive');
    expect(slot.cooldownWaitedMs).toBe(5000);
    slot.release();
  });
});

describe('retries: idempotent reads only, bounded, final error mapping', () => {
  it('a Drive write answered 429 is never retried; the lane still cools down', async () => {
    const calls: string[] = [];
    const scheduler = new GoogleRequestScheduler({ sleep: async () => undefined });
    const c = new DriveClient(tokens(), async (u) => (calls.push(u), json({ error: { code: 429 } }, 429, { 'retry-after': '1' })), DRIVE, { scheduler, sleep: async () => undefined });
    const out = await c.createFolder('Synthetic folder', { k: 'v' });
    expect(out.status).toBe('failed');
    expect(calls).toHaveLength(1);
    expect(scheduler.stats('drive').pausedUntil).toBeGreaterThan(Date.now());
  });

  it('Sheets writes are not retried by default on 503, 429 or a network error', async () => {
    for (const answer of [() => json({}, 503), () => json({ error: { code: 429 } }, 429), () => Promise.reject(new TypeError('network'))]) {
      let n = 0;
      const s = new SheetsClient(tokens(), async () => (n++, answer()), SHEETS, { sleep: async () => undefined });
      await expect(s.batchUpdate('SyntheticSheet0000', [{ range: 'A1', values: [['x']] }])).rejects.toBeTruthy();
      await expect(s.batchUpdateSpreadsheet('SyntheticSheet0000', [{ appendDimension: {} }])).rejects.toBeTruthy();
      expect(n).toBe(2);
    }
  });

  it('a persistent Drive 403 rate limit stops after the bounded attempts and maps to "error", never "denied" or a pass', async () => {
    let n = 0;
    const c = new DriveClient(tokens(), async () => (n++, rateLimit403()), DRIVE, { sleep: async () => undefined, retries: 2 });
    const port = createDriveReadPort(c);
    const e = await port.fileMeta('SyntheticDoc0000').catch((x: unknown) => x);
    expect(n).toBe(3);
    expect(toInaccessibleReason(e)).toBe('error');
    const check = await verifyDelivery(port, verifyInput('SyntheticDoc0000'));
    expect(check.status).toBe('inaccessible');
    expect(check).toMatchObject({ reason: 'error' });
  });

  it('a plain 403 (no rate-limit reason) is not retried and stays "denied"', async () => {
    let n = 0;
    const c = new DriveClient(tokens(), async () => (n++, json({ error: { code: 403, errors: [{ reason: 'forbidden' }] } }, 403)), DRIVE, { sleep: async () => undefined });
    const e = await createDriveReadPort(c).fileMeta('SyntheticDoc0000').catch((x: unknown) => x);
    expect(n).toBe(1);
    expect(toInaccessibleReason(e)).toBe('denied');
  });

  it('a persistent Sheets 429 stops after the bounded attempts with kind rate_limit', async () => {
    let n = 0;
    const s = new SheetsClient(tokens(), async () => (n++, json({ error: { code: 429 } }, 429)), SHEETS, { sleep: async () => undefined, retries: 2 });
    await expect(s.getValues('SyntheticSheet0000', 'A1:A1')).rejects.toMatchObject({ details: { kind: 'rate_limit', status: 429 } });
    expect(n).toBe(3);
  });
});

describe('bounded queue and abort', () => {
  it('a full lane queue fails at once (retryable) and never runs the request', async () => {
    const scheduler = new GoogleRequestScheduler({ limits: { drive: 1 }, maxQueued: 1 });
    const held = await scheduler.acquire('drive');
    const queued = scheduler.acquire('drive');
    await expect(scheduler.acquire('drive')).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR', retryable: true, details: { kind: 'queue_full' } });
    held.release();
    (await queued).release();
  });

  it('an aborted request leaves the queue and fails; the verification port reads it as "error"', async () => {
    const h = heldFetch();
    const scheduler = new GoogleRequestScheduler({ limits: { drive: 1 } });
    const ctrl = new AbortController();
    const c = new DriveClient(tokens(), h.fetchFn, DRIVE, { scheduler });
    const blocker = c.readText({ id: 'SyntheticDoc0001', mimeType: 'text/plain' });
    await tick();
    const port = createDriveReadPort(c, { run: createVerificationRun({ signal: ctrl.signal }) });
    const waiting = port.fileMeta('SyntheticDoc0002').catch((x: unknown) => x);
    await tick();
    expect(scheduler.stats('drive').queued).toBe(1);
    ctrl.abort();
    const e = await waiting;
    expect(e).toMatchObject({ details: { kind: 'aborted' } });
    expect(toInaccessibleReason(e)).toBe('error');
    expect(scheduler.stats('drive').queued).toBe(0);
    await h.releaseAll();
    await blocker;
    expect(scheduler.stats('drive').started).toBe(1);
  });

  it('an abort during the request cancels the fetch and is not retried', async () => {
    const h = heldFetch();
    const ctrl = new AbortController();
    const s = new SheetsClient(tokens(), h.fetchFn, SHEETS, { sleep: async () => undefined }).withLane('verification', ctrl.signal);
    const p = s.getValues('SyntheticSheet0000', 'A1:A1').catch((x: unknown) => x);
    await tick();
    expect(h.inFlight).toBe(1);
    ctrl.abort();
    expect(await p).toMatchObject({ details: { kind: 'aborted' } });
    expect(h.inFlight).toBe(0);
    expect(s.scheduler.stats('sheets').started).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Per-run parent-folder memo                                           */
/* ------------------------------------------------------------------ */

const ROOT = 'SyntheticRoot0000';
const MID = 'SyntheticMid0000';
const LEAF = 'SyntheticLeaf0000';
const T0 = Date.UTC(2026, 11, 1);
const docText = (id: string) => `# Report ${id}\n\n${'Synthetic findings text. '.repeat(20)}\nEV-${id}\n`;

function verifyInput(fileId: string, assignmentId = 'ASG-1'): VerifyDeliveryInput {
  return {
    projectId: 'P-1',
    waveId: 'W1',
    assignment: { assignmentId, agentId: 'R1', expectedFile: `${assignmentId}.md`, driveFolderId: ROOT, evidenceIds: [`EV-${assignmentId}`] },
    report: { assignmentId, status: 'published', fileId, evidenceIds: [`EV-${assignmentId}`] },
    dispatchedAt: T0,
    baseline: { folderIds: [ROOT], takenAt: T0, files: {}, truncated: false },
    authorizedFolderIds: [ROOT],
    receipts: [],
    now: () => T0 + 120_000,
  };
}

/** Drive tree ROOT → MID → LEAF → documents; counts metadata reads per id. */
function tree(docs: number) {
  const files = new Map<string, { id: string; name: string; mimeType: string; parents: string[]; modifiedTime: string; version: string; text?: string }>();
  const folder = (id: string, parent: string) => files.set(id, { id, name: id, mimeType: FOLDER_MIME, parents: [parent], modifiedTime: new Date(T0 - 1e6).toISOString(), version: '1' });
  folder(ROOT, 'SyntheticTop0000');
  folder(MID, ROOT);
  folder(LEAF, MID);
  for (let i = 1; i <= docs; i++) {
    const id = `SyntheticDoc${String(i).padStart(4, '0')}`;
    files.set(id, { id, name: `ASG-${i}.md`, mimeType: DOC_MIME, parents: [LEAF], modifiedTime: new Date(T0 + 60_000).toISOString(), version: '3', text: docText(`ASG-${i}`) });
  }
  const metaReads = new Map<string, number>();
  const contentReads = new Map<string, number>();
  const fetchFn = async (input: string) => {
    const u = new URL(input);
    const id = decodeURIComponent(u.pathname.split('/files/')[1]?.split('/')[0] ?? '');
    const f = files.get(id);
    if (u.pathname.endsWith('/export') || u.searchParams.get('alt') === 'media') {
      contentReads.set(id, (contentReads.get(id) ?? 0) + 1);
      return new Response(f?.text ?? '', { status: 200 });
    }
    metaReads.set(id, (metaReads.get(id) ?? 0) + 1);
    if (!f) return json({ error: { code: 404 } }, 404);
    const { text: _t, ...meta } = f;
    return json(meta);
  };
  return { files, metaReads, contentReads, client: new DriveClient(tokens(), fetchFn, DRIVE, { sleep: async () => undefined }) };
}

describe('per-verification-run parent-folder memo (owner decision: per run only, never the verified file)', () => {
  it('within one run, parent folders are read once; every verified file is read from Google each time (metadata twice, content once)', async () => {
    const t = tree(5);
    const run = createVerificationRun();
    const port = createDriveReadPort(t.client, { run });
    for (let i = 1; i <= 5; i++) {
      const id = `SyntheticDoc${String(i).padStart(4, '0')}`;
      const check = await verifyDelivery(port, verifyInput(id, `ASG-${i}`));
      expect(check.status).toBe('verified');
      expect(t.metaReads.get(id)).toBe(2);
      expect(t.contentReads.get(id)).toBe(1);
    }
    expect(t.metaReads.get(LEAF)).toBe(1);
    expect(t.metaReads.get(MID)).toBe(1);
    expect(run.folders.size).toBe(2);
    expect([...run.folders.keys()].some((k) => k.startsWith('SyntheticDoc'))).toBe(false);
    expect(run.stats).toEqual({ hits: 8, misses: 12 });
  });

  it('verifying the same file again in the same run reads it from Google again', async () => {
    const t = tree(1);
    const port = createDriveReadPort(t.client, { run: createVerificationRun() });
    await verifyDelivery(port, verifyInput('SyntheticDoc0001'));
    await verifyDelivery(port, verifyInput('SyntheticDoc0001'));
    expect(t.metaReads.get('SyntheticDoc0001')).toBe(4);
    expect(t.contentReads.get('SyntheticDoc0001')).toBe(2);
  });

  it('a file whose content was read is never served from the memo, even a folder id', async () => {
    const t = tree(0);
    const run = createVerificationRun();
    const port = createDriveReadPort(t.client, { run });
    await port.fileMeta(LEAF);
    expect(run.folders.has(LEAF)).toBe(true);
    await port.readText({ id: LEAF, mimeType: 'text/plain' }).catch(() => undefined);
    await port.fileMeta(LEAF);
    expect(t.metaReads.get(LEAF)).toBe(2);
    expect(run.folders.has(LEAF)).toBe(false);
  });

  it('the memo is scoped to its run: a new run, or a port without a run, reads the folders again', async () => {
    const t = tree(2);
    await verifyDelivery(createDriveReadPort(t.client, { run: createVerificationRun() }), verifyInput('SyntheticDoc0001'));
    await verifyDelivery(createDriveReadPort(t.client, { run: createVerificationRun() }), verifyInput('SyntheticDoc0002', 'ASG-2'));
    expect(t.metaReads.get(LEAF)).toBe(2);
    const plain = createDriveReadPort(t.client);
    await verifyDelivery(plain, verifyInput('SyntheticDoc0001'));
    await verifyDelivery(plain, verifyInput('SyntheticDoc0002', 'ASG-2'));
    expect(t.metaReads.get(LEAF)).toBe(4);
  });

  it('a trashed folder is never kept, and callers get copies (no shared mutable metadata)', async () => {
    const t = tree(0);
    t.files.get(MID)!.mimeType = FOLDER_MIME;
    (t.files.get(MID) as { trashed?: boolean }).trashed = true;
    const run = createVerificationRun();
    const port = createDriveReadPort(t.client, { run });
    await port.fileMeta(MID);
    expect(run.folders.has(MID)).toBe(false);
    const a = await port.fileMeta(LEAF);
    a.parents!.push('SyntheticTampered0000');
    const b = await port.fileMeta(LEAF);
    expect(b.parents).toEqual([MID]);
  });
});

/* ------------------------------------------------------------------ */
/* Cheaper Drive discovery and Sheets reads                             */
/* ------------------------------------------------------------------ */

describe('cheaper discovery and reads', () => {
  it('research folder listings ask for 1,000 files per page with a fields projection and a parents/trashed filter', async () => {
    const urls: URL[] = [];
    const c = new DriveClient(tokens(), async (u) => (urls.push(new URL(u)), json({ files: [] })), DRIVE, { sleep: async () => undefined });
    await createDriveReadPort(c).listFolderPaged(LEAF);
    expect(DRIVE_DISCOVERY_PAGE_SIZE).toBe(1000);
    expect(urls[0]!.searchParams.get('pageSize')).toBe('1000');
    expect(urls[0]!.searchParams.get('q')).toBe(`'${LEAF}' in parents and trashed = false`);
    expect(urls[0]!.searchParams.get('fields')).toMatch(/^nextPageToken,files\(/);
  });

  it('batchGetValues reads several ranges in one values:batchGet request, in order', async () => {
    const urls: URL[] = [];
    const s = new SheetsClient(tokens(), async (u) => (urls.push(new URL(u)), json({ valueRanges: [{ values: [['a', 1]] }, {}, { values: [[null, 'b']] }] })), SHEETS, { sleep: async () => undefined });
    const port = createSheetsReadPort(s);
    expect(await port.getValuesBatch!('SyntheticSheet0000', ['Tab!A1:B1', 'Tab!C1:C1', 'Other!A2:B2'])).toEqual([[['a', '1']], [], [['', 'b']]]);
    expect(urls).toHaveLength(1);
    expect(urls[0]!.pathname).toMatch(/\/values:batchGet$/);
    expect(urls[0]!.searchParams.getAll('ranges')).toEqual(['Tab!A1:B1', 'Tab!C1:C1', 'Other!A2:B2']);
    expect(urls[0]!.searchParams.get('valueRenderOption')).toBe('FORMATTED_VALUE');
    expect(await s.batchGetValues('SyntheticSheet0000', [])).toEqual([]);
    expect(urls).toHaveLength(1);
  });

  it('batchGetValues fails rather than return a partial answer', async () => {
    const s = new SheetsClient(tokens(), async () => json({ valueRanges: [{ values: [['a']] }] }), SHEETS, { sleep: async () => undefined });
    await expect(s.batchGetValues('SyntheticSheet0000', ['A1:A1', 'B1:B1'])).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR' });
  });
});

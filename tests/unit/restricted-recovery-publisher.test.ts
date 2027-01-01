import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { DriveClient, FOLDER_MIME, type DriveFileMeta, type DriveWriteOutcome } from '../../src/integrations/google-drive/DriveClient';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { baselineFolder, type DriveReadPort } from '../../src/research/orchestration/deliveryReceipt';
import { attributeDeliveries, type ExactOutstanding } from '../../src/research/loop/exactDelivery';
import { recoverExactDelivery, type RecoveryIntent, type RecoveryPorts, type RecoveryWritePort } from '../../src/research/loop/recoveryPublisher';

const t = Date.parse('2025-01-01T12:00:00Z');
const timestamp = new Date(t + 1000).toISOString();
const report = (id: string) => 'BIA-DELIVERY-ID: ' + id + '\n# Findings\n' + 'Synthetic research with evidence. '.repeat(12);
const prompt = (id: string) => 'BIA-DELIVERY-ID: ' + id + '\nBIA-RECOVERY: INLINE\nReturn the complete report in one inline block.';
const reply = (id: string) => 'BIA-RECOVERY-BEGIN\n' + report(id) + '\nBIA-RECOVERY-END';

function fixture() {
  const files = new Map<string, DriveFileMeta & { text: string }>();
  const intents = new Map<string, RecoveryIntent>(), writes: string[] = [], reads: string[] = [];
  let reserved = 0, authorized = true, rejectMove = false, loseReply = false;
  const set = (id: string, name: string, folders: string[], type: string, text = '') => {
    files.set(id, { id, name, parents: folders, mimeType: type, text, createdTime: timestamp, modifiedTime: timestamp, version: '1' });
  };
  const read: DriveReadPort = {
    async fileMeta(id) { const f = files.get(id); if (!f) throw new Error('missing synthetic file'); return structuredClone(f); },
    async listFolder(folder) { return [...files.values()].filter((f) => f.parents?.includes(folder)).map((f) => structuredClone(f)); },
    async readText(file) { reads.push(file.id); return files.get(file.id)!.text; },
  };
  const response = (file: DriveFileMeta): DriveWriteOutcome => loseReply ? { status: 'uncertain', message: 'fixture response lost' } : { status: 'created', file };
  const write: RecoveryWritePort = {
    async generateIds() { return ['fixture-reserved-' + ++reserved]; },
    async uploadMarkdown(meta, text) {
      assert.ok([...intents.values()].some((i) => i.fileId === meta.id)); // durable intent first
      assert.ok(!files.has(meta.id));
      writes.push('upload:' + meta.id);
      set(meta.id, meta.name, meta.parents, 'text/markdown', text);
      return response(files.get(meta.id)!);
    },
    async moveFileWithinProject(id, from, to, version) {
      assert.ok([...intents.values()].some((i) => i.fileId === id));
      writes.push('move:' + id);
      if (rejectMove) return { status: 'failed', code: 'PERMISSION_REQUIRED', message: 'fixture permission denied' };
      const f = files.get(id)!;
      assert.deepEqual(f.parents, [from]); assert.equal(f.version, version);
      f.parents = [to]; f.version = '2';
      return response(f);
    },
  };
  const ports: RecoveryPorts = { read, write, accountId: 'fixture-account', excludedFolders: new Set(), stillAuthorized: async () => authorized };
  const batch = async (project: string, n: number) => {
    set(project, project, [], FOLDER_MIME);
    const submissionFolders: Record<string, string> = {};
    const outstanding: ExactOutstanding[] = [];
    for (let i = 0; i < n; i++) {
      const researcherId = 'fixture-agent-' + i;
      const folder = project + '-folder-' + i;
      submissionFolders[researcherId] = folder;
      set(folder, folder, [project], FOLDER_MIME);
      outstanding.push({ assignmentId: project + '-assignment-' + i, researcherId, deliveryId: project + '-report-' + i, dispatchedAt: t, doneAt: t + 2000 });
    }
    const scope = { rootFolderId: project, submissionFolders };
    const baseline = await baselineFolder(read, [project, ...Object.values(submissionFolders)], t - 100);
    assert.ok(baseline.ok);
    return { scope, baseline: baseline.baseline, outstanding, deliveryIds: outstanding.map((o) => o.deliveryId), claimed: new Set<string>(), minChars: 200, now: t + 3000 };
  };
  type Batch = Awaited<ReturnType<typeof batch>>;
  const input = (b: Batch, i: number) => {
    const o = b.outstanding[i]!;
    return { ...b, outstanding: o, prompt: prompt(o.deliveryId!), reply: reply(o.deliveryId!), hasProviderLink: false,
      intent: intents.get(o.assignmentId), persist: async (intent: RecoveryIntent) => { intents.set(o.assignmentId, structuredClone(intent)); } };
  };
  return { files, intents, reads, writes, ports, batch, input, set,
    revoke: () => { authorized = false; }, rejectMove: () => { rejectMove = true; }, loseReply: () => { loseReply = true; } };
}

describe('restricted recovery publisher (#326)', () => {
  it('automatically places eight project-root files and eight inline deliveries into sixteen distinct folders, then independently verifies all sixteen', async () => {
    const f = fixture(), a = await f.batch('fixture-project-a', 8), b = await f.batch('fixture-project-b', 8);
    for (const batch of [a, b]) for (const o of batch.outstanding.slice(0, 4)) {
      f.set(o.assignmentId, o.deliveryId!, [batch.scope.rootFolderId], 'text/plain', report(o.deliveryId!));
    }
    f.loseReply(); // emulate lost responses (writes actually reached Drive)
    const ids = new Set<string>();
    for (const batch of [a, b]) {
      const other = batch === a ? b : a;
      const ports = { ...f.ports, excludedFolders: new Set([other.scope.rootFolderId, ...Object.values(other.scope.submissionFolders)]) };
      const results = await Promise.all(batch.outstanding.map((_, i) => recoverExactDelivery(ports, f.input(batch, i))));
      assert.deepEqual(results.map((x) => x.status), Array(8).fill('placed'));
      const receipts = await attributeDeliveries(ports.read, { ...batch, claimed: ids, content: { minChars: 200 } });
      for (const o of batch.outstanding) {
        const r = receipts.get(o.assignmentId);
        assert.equal(r?.status, 'verified');
        if (r?.status !== 'verified') throw Error('missing receipt');
        assert.deepEqual(r.file.parents, [batch.scope.submissionFolders[o.researcherId]]);
        assert.ok(!ids.has(r.file.id)); ids.add(r.file.id);
      }
      // Recreate the publisher invocation from persisted state, not an in-memory cache.
      for (let i = 0; i < 8; i++) assert.equal((await recoverExactDelivery(ports, f.input(batch, i))).status, 'placed');
    }
    assert.equal(ids.size, 16);
    assert.equal(f.writes.filter((w) => w.startsWith('move:')).length, 8);
    assert.equal(f.writes.filter((w) => w.startsWith('upload:')).length, 8);
    assert.equal(f.intents.size, 16);
  });

  it('holds an inaccessible or wrong-folder provider document without copying or retrying', async () => {
    const f = fixture(), b = await f.batch('fixture-project-a', 2);
    const o = b.outstanding[0]!;
    f.set(o.assignmentId, o.deliveryId!, [b.scope.rootFolderId], 'text/plain', report(o.deliveryId!));
    f.rejectMove();
    assert.equal((await recoverExactDelivery(f.ports, f.input(b, 0))).status, 'held');
    assert.equal(f.writes.length, 1);
    assert.equal((await recoverExactDelivery(f.ports, f.input(b, 0))).status, 'held');
    assert.equal(f.writes.length, 1);
    const external = b.outstanding[1]!;
    f.set(external.assignmentId, external.deliveryId!, ['fixture-unrelated'], 'text/plain', report(external.deliveryId!));
    assert.equal((await recoverExactDelivery(f.ports, { ...f.input(b, 1), hasProviderLink: true })).status, 'held');
    assert.ok(!f.reads.includes(external.assignmentId));
    assert.equal(f.writes.length, 1);
  });

  it('refuses revoked authorization, duplicate marker/name, incomplete or foreign folders, and partial inline reports', async () => {
    const f = fixture(), b = await f.batch('fixture-project-a', 1);
    const o = b.outstanding[0]!, x = f.input(b, 0);
    assert.equal((await recoverExactDelivery(f.ports, { ...x, deliveryIds: [o.deliveryId, o.deliveryId] })).status, 'held');
    assert.equal((await recoverExactDelivery(f.ports, { ...x, baseline: { ...b.baseline, truncated: true } })).status, 'held');
    assert.equal((await recoverExactDelivery(f.ports, { ...x, reply: report(o.deliveryId!) })).status, 'held');
    assert.equal((await recoverExactDelivery(f.ports, { ...x, prompt: x.prompt.replace('BIA-RECOVERY: INLINE', '') })).status, 'held');
    f.set('fixture-duplicate-one', o.deliveryId!, [b.scope.rootFolderId], 'text/plain', report(o.deliveryId!));
    f.set('fixture-duplicate-two', o.deliveryId!, [b.scope.rootFolderId], 'text/plain', report(o.deliveryId!));
    assert.equal((await recoverExactDelivery(f.ports, x)).status, 'held');
    f.files.delete('fixture-duplicate-one'); f.files.delete('fixture-duplicate-two');
    assert.equal((await recoverExactDelivery({ ...f.ports, excludedFolders: new Set([b.scope.submissionFolders[o.researcherId]!]) }, x)).status, 'held');
    f.revoke();
    assert.equal((await recoverExactDelivery(f.ports, x)).status, 'held');
    assert.equal(f.writes.length, 0);
  });

  it('does not issue a write after a persisted intent and interrupted worker, or when the account changes', async () => {
    const f = fixture(), b = await f.batch('fixture-project-a', 1);
    const x = f.input(b, 0);
    assert.equal((await recoverExactDelivery(f.ports, { ...x, persist: async (i) => { await x.persist(i); throw Error('fixture interrupted'); } })).status, 'held');
    assert.equal(f.intents.size, 1);
    assert.equal(f.writes.length, 0);
    assert.equal((await recoverExactDelivery(f.ports, f.input(b, 0))).status, 'held');
    assert.equal((await recoverExactDelivery({ ...f.ports, accountId: 'fixture-other-account' }, f.input(b, 0))).status, 'held');
    assert.equal(f.writes.length, 0);
  });

  it('holds a recorded recovery if the destination moves before the write', async () => {
    const f = fixture(), b = await f.batch('fixture-project-a', 1);
    const x = f.input(b, 0);
    const target = b.scope.submissionFolders[b.outstanding[0]!.researcherId]!;
    const result = await recoverExactDelivery(f.ports, {
      ...x,
      persist: async (intent) => {
        await x.persist(intent);
        f.set('fixture-unrelated', 'Unrelated', [], FOLDER_MIME);
        f.files.get(target)!.parents = ['fixture-unrelated'];
      },
    });
    assert.equal(result.status, 'held');
    assert.match(result.message, /destination changed after recording intent/);
    assert.equal(f.intents.size, 1);
    assert.deepEqual(f.writes, []);
    f.files.get(target)!.parents = [b.scope.rootFolderId];
    assert.equal((await recoverExactDelivery(f.ports, f.input(b, 0))).status, 'held');
    assert.deepEqual(f.writes, []);
  });

  it('ends the step without writing when the loop is stopped or its lease is lost at any check before the write', async () => {
    for (const failing of [1, 2, 3]) {
      const f = fixture(), b = await f.batch('fixture-project-a', 1);
      let n = 0;
      const ports: RecoveryPorts = { ...f.ports, checkpoint: async () => { if (++n === failing) throw new Error('fixture lease lost'); } };
      await assert.rejects(recoverExactDelivery(ports, f.input(b, 0)), /fixture lease lost/);
      assert.equal(n, failing);
      assert.deepEqual(f.writes, []);
    }
  });
});

describe('restricted Drive move transport', () => {
  it('uses a limited token, validates parent and version before PATCH, and does not retry an uncertain write', async () => {
    const requests: Array<{ url: URL; method: string }> = [];
    const tokenScopes: string[][] = [];
    const auth = { async getToken(scopes: string[]) { tokenScopes.push(scopes); return 'fixture-token'; }, async invalidate() {} };
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      requests.push({ url, method });
      if (method === 'PATCH') return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ id: 'fixture-file', name: 'fixture-report', mimeType: 'text/plain', parents: ['fixture-root'], version: '1' }));
    };
    const client = new DriveClient(auth, fetcher, undefined, { scopes: [SCOPES.driveFile], retries: 0, metrics: () => {} });
    const broad = new DriveClient(auth, fetcher, undefined, { scopes: [SCOPES.driveReadonly], retries: 0, metrics: () => {} });
    assert.equal((await broad.moveFileWithinProject('fixture-file', 'fixture-root', 'fixture-target', '1')).status, 'failed');
    assert.equal(requests.length, 0);
    assert.equal((await client.moveFileWithinProject('fixture-file', 'fixture-other', 'fixture-target', '1')).status, 'failed');
    assert.equal((await client.moveFileWithinProject('fixture-file', 'fixture-root', 'fixture-target', '2')).status, 'failed');
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'GET']);
    assert.equal((await client.moveFileWithinProject('fixture-file', 'fixture-root', 'fixture-target', '1')).status, 'uncertain');
    assert.deepEqual(requests.map((r) => r.method), ['GET', 'GET', 'GET', 'PATCH']);
    const patch = requests.at(-1)!.url;
    assert.equal(patch.searchParams.get('addParents'), 'fixture-target');
    assert.equal(patch.searchParams.get('removeParents'), 'fixture-root');
    assert.ok(tokenScopes.every((s) => s.length === 1 && s[0] === SCOPES.driveFile));
  });
});

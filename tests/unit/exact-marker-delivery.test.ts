import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { attributeDeliveries, checkOwnerPick, deliveryIdFromPrompt, type ExactOutstanding } from '../../src/research/loop/exactDelivery';
import { baselineFolder, type DriveReadPort } from '../../src/research/orchestration/deliveryReceipt';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { AgentError } from '../../src/shared/types/results';

const time = Date.parse('2025-01-01T12:00:00Z');
const timestamp = new Date(time + 1000).toISOString();
const marker = (id: string) => 'BIA-DELIVERY-ID: ' + id;
const body = (id: string) => marker(id) + '\nFindings\n' + 'Synthetic report contents. '.repeat(12);
function fixture() {
  const files = new Map<string, DriveFileMeta & { text: string }>();
  const reads: string[] = [];
  const put = (id: string, name: string, folder: string, text = body(name)) =>
    files.set(id, { id, name, parents: [folder], mimeType: 'text/plain', text, createdTime: timestamp, modifiedTime: timestamp, version: '1' });
  const port: DriveReadPort = {
    async fileMeta(id) {
      const f = files.get(id);
      if (!f) throw new AgentError('NOT_FOUND', 'Missing synthetic file.');
      return structuredClone(f);
    },
    async listFolder(folder) {
      return [...files.values()].filter((f) => f.parents?.includes(folder)).map((f) => structuredClone(f));
    },
    async readText(file) {
      reads.push(file.id);
      return files.get(file.id)!.text;
    },
  };
  return { files, reads, put, port };
}
const outstanding = (project: string, n: number): ExactOutstanding =>
  ({ assignmentId: project + '-assignment-' + n, researcherId: 'researcher-' + n,
     dispatchedAt: time, doneAt: time + 2000, deliveryId: project + '-report-' + n });

describe('exact delivery markers (#37)', () => {
  it('recovers 16 overlapping sessions in two project folders after eight misplaced and eight missing outputs are corrected; no cross-project reads', async () => {
    const f = fixture();
    const projects = ['project-alpha', 'project-beta'];
    const batches = await Promise.all(projects.map(async (project) => {
      const scope = { rootFolderId: project };
      const baseline = await baselineFolder(f.port, [project], time - 100);
      assert.ok(baseline.ok);
      const assignments = Array.from({ length: 8 }, (_, n) => outstanding(project, n));
      return { scope, baseline: baseline.baseline, outstanding: assignments, now: time + 3000, claimed: new Set<string>(), content: { minChars: 200 } };
    }));
    for (const b of batches) {
      for (const o of b.outstanding.slice(0, 4)) f.put(o.assignmentId, o.deliveryId!, 'unrelated-root');
    }
    for (const b of batches) {
      const held = await attributeDeliveries(f.port, b);
      assert.equal(held.size, 8);
      assert.ok([...held.values()].every((r) => r.status === 'missing'));
    }
    assert.equal(f.reads.length, 0);
    // Synthetic repair by the owner / authorized external publisher, NOT the verifier.
    for (const b of batches) {
      for (const o of b.outstanding.slice(0, 4)) f.files.get(o.assignmentId)!.parents = [b.scope.rootFolderId];
      for (const o of b.outstanding.slice(4)) f.put(o.assignmentId, o.deliveryId!, b.scope.rootFolderId);
    }
    const all = new Set<string>();
    for (const b of batches) {
      const receipts = await attributeDeliveries(f.port, { ...b, claimed: all });
      assert.equal(receipts.size, 8);
      for (const [assignmentId, receipt] of receipts) {
        assert.equal(receipt.status, 'verified');
        if (receipt.status !== 'verified') throw Error('Not verified');
        assert.equal(receipt.via, 'delivery_marker');
        assert.equal(receipt.file.id, assignmentId);
        assert.deepEqual(receipt.file.parents, [b.scope.rootFolderId]);
        assert.equal(receipt.contentFingerprint?.length, 64);
        all.add(receipt.file.id);
      }
    }
    assert.equal(all.size, 16);
    assert.equal(f.reads.length, 16);
    // Re-running cannot count a receipt twice.
    for (const b of batches) {
      const repeated = await attributeDeliveries(f.port, { ...b, claimed: all });
      assert.ok([...repeated.values()].every((r) => r.status === 'missing'));
    }
  });

  it('rejects duplicate filenames, duplicate prompt IDs and malformed markers', async () => {
    const f = fixture();
    const o = outstanding('project-alpha', 0);
    const baseline = await baselineFolder(f.port, ['project-alpha'], time - 100);
    assert.ok(baseline.ok);
    const input = { scope: { rootFolderId: 'project-alpha' }, outstanding: [o], baseline: baseline.baseline, claimed: new Set<string>(), now: time + 3000 };
    f.put('file-a', o.deliveryId!, 'project-alpha');
    f.put('file-b', o.deliveryId!, 'project-alpha');
    assert.match((await attributeDeliveries(f.port, input)).get(o.assignmentId)?.status ?? '', /^missing$/);
    f.files.delete('file-b');
    const dup = await attributeDeliveries(f.port, { ...input, deliveryIds: [o.deliveryId, o.deliveryId] });
    assert.equal(dup.get(o.assignmentId)?.status, 'missing');
    assert.equal(f.reads.length, 0);
    assert.equal(deliveryIdFromPrompt(marker(o.deliveryId!)), o.deliveryId);
    assert.equal(deliveryIdFromPrompt(marker(o.deliveryId!) + '\n' + marker(o.deliveryId!)), null);
    assert.equal(deliveryIdFromPrompt('BIA-DELIVERY-ID: bad'), null);
    assert.equal(deliveryIdFromPrompt('Legacy prompt'), undefined);
  });

  it('requires a fresh ID, real creation time, complete baseline, correct folder and exact content marker', async () => {
    const f = fixture();
    const o = outstanding('project-alpha', 0);
    f.put('old-file', o.deliveryId!, 'project-alpha');
    const baseline = await baselineFolder(f.port, ['project-alpha'], time - 100);
    assert.ok(baseline.ok);
    const args = { scope: { rootFolderId: 'project-alpha' }, researcherId: o.researcherId, dispatchedAt: time, baseline: baseline.baseline, deliveryId: o.deliveryId };
    assert.equal((await checkOwnerPick(f.port, 'old-file', args)).ok, false);
    f.put('new-file', o.deliveryId!, 'unrelated-root');
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, false);
    assert.equal(f.reads.length, 0);
    const file = f.files.get('new-file')!;
    file.parents = ['project-alpha'];
    delete file.createdTime;
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, false);
    file.createdTime = timestamp;
    assert.equal((await checkOwnerPick(f.port, 'new-file', { ...args, baseline: undefined })).ok, false);
    file.text = body(o.deliveryId + '-other');
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, false);
    file.text = marker(o.deliveryId!) + '\n';
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, false);
    file.text = body(o.deliveryId!);
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, true);
    file.parents = ['unrelated-root'];
    assert.equal((await checkOwnerPick(f.port, 'new-file', args)).ok, false);
  });
});

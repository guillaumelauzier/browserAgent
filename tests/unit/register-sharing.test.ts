/**
 * Several projects at once (#42): the owner setting for a shared register
 * worksheet, and what the coordinator is told about project IDs and evidence
 * IDs. Synthetic IDs, in-memory stores and ports.
 */
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { envelopeExample, evidencePrefix, EVIDENCE_ID_RE } from '../../src/research/orchestration/assignmentProtocol';
import { receiptsMessage } from '../../src/research/orchestration/registerGate';
import type { RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { VerificationProfileStore } from '../../src/research/verification/profileStore';
import { createVerificationHub } from '../../src/research/verification/projectScope';
import type { RegisterSharingView } from '../../src/research/verification/registerSharing';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { fixtureProject } from '../orchestrationFixtures';
import { FakeDrive } from '../orchestrationDriveFakes';

const area = (): KeyValueArea => {
  const data: Record<string, unknown> = {};
  return { get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};
const SHEET = 'fixtureShareSheet01';
const HEADER = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at', 'project_id'];

async function world() {
  const registry = new MemoryRegistryStore();
  const make = async (id: string, name: string, range: string, folderId: string) => {
    const p: RegistryProject = { ...fixtureProject({ id, tag: id }), name, drive: { folderId, registerSpreadsheetId: SHEET, registerRange: range, libraryFolderIds: [] } };
    p.coordinator.active.conversationUrl = `https://chatgpt.com/c/fixture-${id}`;
    await registry.save(p, null);
  };
  await make('prj-a', 'Alpha', 'Register!A1:H', 'fixtureShareFolderA');
  await make('prj-b', 'Beta', "'register'!A1:H", 'fixtureShareFolderB');
  await make('prj-c', 'Gamma', 'Other!A1:H', 'fixtureShareFolderC');
  const profiles = new VerificationProfileStore(area());
  const deps: OrchestrationDeps = { registry, loops: new MemoryLoopRepository(), profiles };
  const get = (projectId: string) => routeOrchestration({ type: 'orchRegisterSharingGet', projectId }, deps) as Promise<RegisterSharingView>;
  const set = (projectId: string, shared: unknown) => routeOrchestration({ type: 'orchRegisterSharingSet', projectId, shared: shared as boolean }, deps) as Promise<RegisterSharingView>;
  let values: string[][] = [HEADER];
  let reads = 0;
  const hub = createVerificationHub({
    entries: async () => {
      const byId = new Map((await profiles.all()).map((p) => [p.projectId, p]));
      return (await registry.list()).map((project) => ({ project, ...(byId.has(project.id) && { profile: byId.get(project.id)! }) }));
    },
    portsFor: () => ({ drive: new FakeDrive(1), sheets: { getValues: async () => (reads++, values) } }),
  });
  const gate = async (id: string) => (await hub.verifier(id)).runRegisterGate({ waveId: 'W-001', receipts: [], requireContentVerification: true });
  return { deps, profiles, get, set, gate, reads: () => reads, setRows: (rows: string[][]) => (values = [HEADER, ...rows]) };
}

describe('register sharing setting (#42)', () => {
  it('is off by default and names the other projects on the same worksheet only', async () => {
    const w = await world();
    expect(await w.get('prj-a')).toEqual({ projectId: 'prj-a', shared: false, others: [{ id: 'prj-b', name: 'Beta', shared: false }] });
    expect((await w.get('prj-c')).others).toEqual([]);
  });

  it('keeps every other field of the profile', async () => {
    const w = await world();
    await w.profiles.put({ projectId: 'prj-a', accountId: 'synthetic-account', deliveryPolicy: { minChars: 500 } });
    await w.set('prj-a', true);
    expect(await w.profiles.get('prj-a')).toMatchObject({ accountId: 'synthetic-account', deliveryPolicy: { minChars: 500 }, registerSharing: 'project_id_column' });
    expect((await w.set('prj-a', false)).shared).toBe(false);
    expect(await w.profiles.get('prj-a')).toMatchObject({ accountId: 'synthetic-account', registerSharing: 'exclusive' });
  });

  it('refuses an unknown project, a value that is not on or off, and a missing store', async () => {
    const w = await world();
    await expect(w.set('prj-none', true)).rejects.toThrow(/No such research project/);
    for (const bad of ['yes', null, undefined, 1]) await expect(w.set('prj-a', bad)).rejects.toThrow(/on or off/);
    expect(await w.profiles.all()).toEqual([]);
    await expect(routeOrchestration({ type: 'orchRegisterSharingGet', projectId: 'prj-a' }, { ...w.deps, profiles: undefined })).rejects.toThrow(/not available/);
  });

  it('the worksheet is read only once every project on it has the setting, and a row without project_id still holds', async () => {
    const w = await world();
    const refused = { open: false, scope: { status: 'cross_project' } };
    expect(await w.gate('prj-a')).toMatchObject(refused);
    await w.set('prj-a', true);
    expect(await w.gate('prj-a')).toMatchObject(refused);
    expect(w.reads()).toBe(0);
    await w.set('prj-b', true);
    expect(await w.gate('prj-a')).toMatchObject({ scope: { status: 'in_scope' } });
    expect(w.reads()).toBe(1);
    w.setRows([['EV-X-1', 'W-000-A1', 'W-000', 'fixtureShareFile0001', 'integrated', new Date(1).toISOString(), '']]);
    const g = await w.gate('prj-b');
    expect(g.open).toBe(false);
    expect(g.problems.map((p) => p.message).join(' ')).toContain('has no project_id');
  });
});

describe('what the coordinator is told', () => {
  it('evidence IDs start with a prefix that is specific to the project and valid at any ID length', () => {
    expect(evidencePrefix('prj-a')).toBe('EV-PRJ-A-');
    expect(evidencePrefix('prj-a')).not.toBe(evidencePrefix('prj-b'));
    expect(EVIDENCE_ID_RE.test(`${evidencePrefix(`p${'x'.repeat(63)}`)}001`)).toBe(true);
    const example = JSON.parse(envelopeExample('prj-a')) as { assignments: { evidence_ids: string[] }[] };
    expect(example.assignments[0]!.evidence_ids).toEqual(['EV-PRJ-A-001']);
  });

  it('the receipts message asks for the project ID in a project_id column', () => {
    expect(receiptsMessage('prj-a', 'W-001', [])).toContain('if the register has a project_id column, write prj-a in it on every row');
  });
});

/** The owner's consent for recovery writes (#326): what turns it on, what it stores, and what refuses it. Synthetic only. */
import { describe, expect, it } from 'vitest';
import { routeOrchestration, type OrchestrationDeps } from '../../src/background/orchestrationRoutes';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { VerificationProfileStore } from '../../src/research/verification/profileStore';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { fixtureProject } from '../orchestrationFixtures';

const area = (): KeyValueArea => {
  const data: Record<string, unknown> = {};
  return { get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}), set: async (items) => void Object.assign(data, structuredClone(items)) };
};
type View = { enabled: boolean; folders: Record<string, string> };

async function world(account: string | undefined = 'synthetic-account') {
  const registry = new MemoryRegistryStore();
  for (const [id, folderId] of [['prj-a', 'fixtureRootFolderA'], ['prj-b', 'fixtureRootFolderB']] as const) {
    const p = { ...fixtureProject({ id, tag: id }), drive: { folderId, libraryFolderIds: [] } };
    p.coordinator.active.conversationUrl = `https://chatgpt.com/c/fixture-${id}`;
    await registry.save(p, null);
  }
  const a = (await registry.get('prj-a'))!;
  const profiles = new VerificationProfileStore(area());
  const deps: OrchestrationDeps = { registry, loops: new MemoryLoopRepository(), profiles, recoveryAccount: async () => account };
  const folders = Object.fromEntries(a.researchers.filter((r) => r.enabled).map((r, i) => [r.id, `fixtureSubmitFolder${i}`]));
  const set = (o: { enabled?: boolean; confirmed?: boolean; revision?: number; folders?: Record<string, string> } = {}) =>
    routeOrchestration({ type: 'orchRecoverySet', projectId: 'prj-a', revision: a.revision, enabled: true, confirmed: true, folders, ...o }, deps) as Promise<View>;
  const get = () => routeOrchestration({ type: 'orchRecoveryGet', projectId: 'prj-a' }, deps) as Promise<View>;
  return { profiles, folders, first: Object.keys(folders)[0]!, set, get, a };
}

describe('recovery consent (#326)', () => {
  it('is off by default; confirming stores the account, root and folders, and disabling removes the consent only', async () => {
    const w = await world();
    expect(await w.get()).toEqual({ enabled: false, folders: {} });
    expect(await w.set()).toEqual({ enabled: true, folders: w.folders });
    expect((await w.profiles.get('prj-a'))!.recovery).toEqual({ accountId: 'synthetic-account', rootFolderId: 'fixtureRootFolderA', submissionFolders: w.folders });
    expect((await w.get()).enabled).toBe(true);
    await w.set({ enabled: false });
    expect(await w.get()).toEqual({ enabled: false, folders: w.folders });
    expect((await w.profiles.get('prj-a'))!.recovery).toBeUndefined();
  });

  it('refuses without the confirmation, on a changed project, and with missing, shared or root folders', async () => {
    const w = await world();
    await expect(w.set({ confirmed: false })).rejects.toThrow(/Confirm/);
    await expect(w.set({ revision: w.a.revision + 1 })).rejects.toThrow(/Confirm/);
    const { [w.first]: _, ...missing } = w.folders;
    const other = Object.values(w.folders)[1]!;
    for (const folders of [missing, { ...w.folders, [w.first]: other }, { ...w.folders, [w.first]: 'fixtureRootFolderA' }, { ...w.folders, [w.first]: 'not an id' }]) {
      await expect(w.set({ folders })).rejects.toThrow(/one distinct submission folder/);
    }
    // Another project's research folder is never a destination.
    await expect(w.set({ folders: { ...w.folders, [w.first]: 'fixtureRootFolderB' } })).rejects.toThrow(/overlap/);
    expect((await w.get()).enabled).toBe(false);
  });

  it('refuses without a connected Google account, or with another account than the project uses', async () => {
    const none = await world('');
    await expect(none.set()).rejects.toThrow(/Connect the matching Google account/);
    const w = await world();
    await w.profiles.put({ projectId: 'prj-a', accountId: 'other-synthetic-account' });
    await expect(w.set()).rejects.toThrow(/Connect the matching Google account/);
    expect((await w.get()).enabled).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { openTabsAfterPoolSave, type PoolSaveTabsDeps } from '../../src/research/loop/poolSaveTabs';
import type { LoopProject } from '../../src/research/loop/types';

const loop = (id: string, registryProjectId?: string, rev = 0): LoopProject =>
  ({ id, createdAt: 1, updatedAt: rev, ...(registryProjectId && { orchestration: { registryProjectId } }) }) as unknown as LoopProject;

function rig(projects: LoopProject[], failFor: string[] = []) {
  const events: string[] = [];
  const store = new Map(projects.map((p) => [p.id, p]));
  const d: PoolSaveTabsDeps = {
    listProjects: async () => [...store.values()],
    getProject: async (id) => store.get(id),
    afterSave: async (id) => {
      events.push(`open:${id}`);
      // The open records a notice and bumps the project; the event must carry this copy, not the listed one.
      store.set(id, { ...store.get(id)!, updatedAt: 99 });
      if (failFor.includes(id)) throw new Error(`synthetic failure ${id}`);
    },
    emit: (p) => events.push(`emit:${p.id}@${p.updatedAt}`),
  };
  return { d, events };
}

describe('openTabsAfterPoolSave (#196 second flake: the dashboard is told once the background open finished)', () => {
  it('announces each linked loop after its open finished, re-read from storage; unlinked loops are left alone', async () => {
    const { d, events } = rig([loop('a', 'pool-1'), loop('b', 'pool-2'), loop('c', 'pool-1'), loop('d')]);
    await openTabsAfterPoolSave('pool-1', d);
    expect(events).toEqual(['open:a', 'emit:a@99', 'open:c', 'emit:c@99']);
  });

  it('one loop failing does not stop the next loop from opening; the first failure is still reported', async () => {
    const { d, events } = rig([loop('a', 'pool-1'), loop('b', 'pool-1')], ['a']);
    await expect(openTabsAfterPoolSave('pool-1', d)).rejects.toThrow('synthetic failure a');
    expect(events).toEqual(['open:a', 'emit:a@99', 'open:b', 'emit:b@99']);
  });

  it('a loop deleted while its tabs opened is not announced', async () => {
    const { d, events } = rig([loop('a', 'pool-1')]);
    d.getProject = async () => undefined;
    await openTabsAfterPoolSave('pool-1', d);
    expect(events).toEqual(['open:a']);
  });
});

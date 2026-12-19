/**
 * Coordinator rollover (#31) for loops without a researcher pool. Such a loop
 * has no registry project, so it is its own: the same RolloverManager runs
 * over two adapters backed by the loop project. The intent lives in
 * `LoopProject.coordinatorRollover`; the "registry" is the loop's coordinator
 * (active generation, archived conversations, revision). Activation is one
 * save of the loop project, checked against the revision the rollover began
 * at, so the old or the new coordinator is active, never both or none.
 * Researcher conversations and research IDs are never touched.
 */
import { RegistryError, migrateLegacyLoopProject, type RegistryProject } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import { RolloverManager, type RolloverStore } from '../orchestration/rollover';
import type { LoopProject } from './types';

/** The unlinked loop seen as a registry project: its two agents and its coordinator generations. */
export function loopAsRegistryProject(p: LoopProject, now: number): RegistryProject {
  const rp = migrateLegacyLoopProject(p, now);
  rp.revision = p.coordinatorRevision ?? 0;
  rp.coordinator = {
    active: { generation: p.coordinatorGeneration ?? 1, conversationUrl: p.config.coordinatorUrl, state: 'active', activatedAt: p.createdAt },
    archived: structuredClone(p.coordinatorArchive ?? []),
  };
  return rp;
}

export interface LocalRolloverDeps {
  now: () => number;
  /** Writes the loop project (the engine's save, under its lock). */
  persist: () => Promise<void>;
  /** Registry projects (pools), so a pool's conversation is never captured; absent: none. */
  pools?: () => Promise<RegistryProject[]>;
  random?: () => string;
}

/** A RolloverManager whose only project and intent are this loop's. Mutates `p` and persists it. */
export function localRolloverManager(p: LoopProject, d: LocalRolloverDeps): RolloverManager {
  const self = () => loopAsRegistryProject(p, d.now());
  const intents: RolloverStore = {
    async get(id) {
      return p.coordinatorRollover?.id === id ? structuredClone(p.coordinatorRollover) : undefined;
    },
    async put(i) {
      p.coordinatorRollover = structuredClone(i);
      await d.persist();
    },
    async list() {
      return p.coordinatorRollover ? [structuredClone(p.coordinatorRollover)] : [];
    },
  };
  const registry: RegistryStore = {
    async get(id) {
      const me = self();
      return id === me.id ? me : undefined;
    },
    async list() {
      return [self(), ...((await d.pools?.().catch(() => [])) ?? [])];
    },
    async save(next, expectedRevision) {
      const me = self();
      if (next.id !== me.id) throw new RegistryError('Only this loop\'s coordinator can change here.', 'invalid');
      if (expectedRevision !== me.revision) throw new RegistryError('The loop\'s coordinator changed meanwhile.', 'conflict');
      // Only the coordinator fields: researchers, Drive and everything else stay as configured.
      p.config.coordinatorUrl = next.coordinator.active.conversationUrl;
      p.coordinatorGeneration = next.coordinator.active.generation;
      p.coordinatorArchive = structuredClone(next.coordinator.archived);
      p.coordinatorRevision = me.revision + 1;
      await d.persist();
      return self();
    },
    async delete() {
      throw new RegistryError('A loop cannot be deleted here.', 'invalid');
    },
  };
  return new RolloverManager({ intents, registry, now: d.now, ...(d.random && { random: d.random }) });
}

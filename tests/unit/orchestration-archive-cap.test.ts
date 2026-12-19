/**
 * Archived coordinator generations at their cap (REGISTRY_LIMITS, 200): a
 * rollover still succeeds; the oldest archived generations are pruned and
 * counted (a tombstone count), so validation never refuses the save forever.
 */
import { describe, expect, it } from 'vitest';
import { REGISTRY_LIMITS, archiveGeneration, validateProject, type CoordinatorGeneration, type RegistryProject } from '../../src/research/orchestration/registry';
import { activatedProject, type RolloverIntent } from '../../src/research/orchestration/rollover';
import { T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

/** A project whose active coordinator is generation `n + 1`, with `n` archived generations. */
function withArchive(n: number): RegistryProject {
  const p = fixtureProject({ id: 'prj-cap', perplexity: 1, gemini: 1, tag: 'cap' });
  const archived: CoordinatorGeneration[] = Array.from({ length: n }, (_, i) => ({ generation: i + 1, conversationUrl: chatgptUrl(`cap-old-${i + 1}`), state: 'archived', activatedAt: T0, archivedAt: T0, archiveReason: 'rollover' }));
  return { ...p, coordinator: { active: { ...p.coordinator.active, generation: n + 1, conversationUrl: chatgptUrl(`cap-active-${n + 1}`) }, archived } };
}

const intent = (p: RegistryProject): RolloverIntent =>
  ({ oldGeneration: p.coordinator.active.generation, oldUrl: p.coordinator.active.conversationUrl, newUrl: chatgptUrl(`cap-new-${p.coordinator.active.generation + 1}`) }) as RolloverIntent;

describe('archived coordinator generation cap', () => {
  it('a project exactly at the cap is valid, and one more archived generation alone would not be', () => {
    expect(validateProject(withArchive(REGISTRY_LIMITS.maxArchivedGenerations))).toEqual([]);
    const over = withArchive(REGISTRY_LIMITS.maxArchivedGenerations + 1);
    expect(validateProject(over)).toContain('Too many archived coordinator generations.');
  });

  it('a rollover at the cap prunes the oldest generation, keeps a tombstone count and stays valid', () => {
    const p = withArchive(REGISTRY_LIMITS.maxArchivedGenerations);
    const next = activatedProject(p, intent(p), T0 + 1);
    expect(validateProject(next)).toEqual([]);
    expect(next.coordinator.archived).toHaveLength(REGISTRY_LIMITS.maxArchivedGenerations);
    expect(next.coordinator.prunedArchived).toBe(1);
    expect(next.coordinator.archived[0]!.generation).toBe(2);
    expect(next.coordinator.archived.at(-1)!.generation).toBe(REGISTRY_LIMITS.maxArchivedGenerations + 1);
    expect(next.coordinator.active.generation).toBe(REGISTRY_LIMITS.maxArchivedGenerations + 2);
    // The pruned conversation is no longer kept anywhere in the project.
    expect(JSON.stringify(next)).not.toContain('cap-old-1"');
    // Repeated rollovers keep pruning and counting.
    const again = activatedProject(next, intent(next), T0 + 2);
    expect(again.coordinator.prunedArchived).toBe(2);
    expect(validateProject(again)).toEqual([]);
  });

  it('below the cap nothing is pruned and no tombstone count is written', () => {
    const p = withArchive(3);
    const next = activatedProject(p, intent(p), T0 + 1);
    expect(next.coordinator.archived).toHaveLength(4);
    expect(next.coordinator.prunedArchived).toBeUndefined();
    expect(archiveGeneration({ ...p.coordinator, prunedArchived: 5 }, p.coordinator.active).prunedArchived).toBe(5);
  });

  it('refuses a tombstone count that is not a whole number', () => {
    const p = withArchive(1);
    expect(validateProject({ ...p, coordinator: { ...p.coordinator, prunedArchived: -1 } })).toContain('The count of pruned coordinator generations is not valid.');
  });
});

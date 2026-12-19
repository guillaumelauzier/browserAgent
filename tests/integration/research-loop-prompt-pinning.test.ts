/**
 * Master prompt pinning through the engine path (#30): the version a
 * coordinator generation is briefed with is recorded on that generation
 * (version ID and digest), a later activation never changes it, and a
 * rollover pins the new generation to the version active when it began and
 * briefs it with exactly that version. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { briefingPromptVersion, pinGeneration } from '../../src/research/loop/orchestrationLink';
import { DEFAULT_MASTER_TEMPLATE, MemoryPromptStore, PromptLibrary, promptPins, type PromptVersion } from '../../src/research/orchestration/promptLibrary';
import { validateProject } from '../../src/research/orchestration/registry';
import { RolloverManager, type RolloverIntent } from '../../src/research/orchestration/rollover';
import { chatgptUrl } from '../orchestrationFixtures';
import { pool } from './poolHarness';

const NEW = chatgptUrl('pin-coord-2');
const template = (marker: string) => `${marker}\n${DEFAULT_MASTER_TEMPLATE}`;
const readyReply = (i: Pick<RolloverIntent, 'projectId' | 'nonce'>) =>
  'Taking over.\n```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: i.projectId, nonce: i.nonce }) + '\n```';

/** A linked pool whose engine briefs from a prompt library with version ONE active. */
async function pinned(o: Parameters<typeof pool>[0] = {}) {
  const s = await pool({ waves: 2, ...o });
  const store = new MemoryPromptStore();
  const lib = new PromptLibrary(store);
  const one = await lib.createVersion('global', template('SYNTHETIC-TEMPLATE-ONE'), s.clock.t);
  await lib.activate('global', one.id, s.clock.t);
  s.deps.orchestration!.prompts = lib;
  s.restart();
  await s.engine.linkRegistry(s.id, s.rp.id);
  const registry = async () => (await s.registry.get(s.rp.id))!;
  const activateTwo = async (): Promise<PromptVersion> => {
    const two = await lib.createVersion('global', template('SYNTHETIC-TEMPLATE-TWO'), s.clock.t);
    await lib.activate('global', two.id, s.clock.t);
    return two;
  };
  return { s, lib, store, one, registry, activateTwo };
}

describe('master prompt pinning on coordinator generations (#30)', () => {
  it('briefing pins the version actually used; a later activation does not change the pin', async () => {
    const { s, lib, one, registry, activateTwo } = await pinned();
    expect((await registry()).coordinator.active.promptVersionId).toBeUndefined();

    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    // The briefing that went out is version ONE, and generation 1 records it with its digest.
    expect(s.nexts).toHaveLength(1);
    expect(s.nexts[0]).toContain('SYNTHETIC-TEMPLATE-ONE');
    let rp = await registry();
    expect(rp.coordinator.active).toMatchObject({ generation: 1, promptVersionId: one.id, promptDigest: one.digest });
    expect(one.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(validateProject(rp)).toEqual([]);

    // Another version is activated: the pin is history and stays as briefed.
    const two = await activateTwo();
    await s.until((x) => x.phase === 'ready');
    rp = await registry();
    expect(rp.coordinator.active).toMatchObject({ generation: 1, promptVersionId: one.id, promptDigest: one.digest });
    // Briefing generation 1 again (e.g. after a lost briefing) uses the pinned version, never the newly active one.
    expect((await briefingPromptVersion({ prompts: lib, registry: s.registry }, rp, s.clock.t)).id).toBe(one.id);
    // A direct pin attempt never replaces an existing pin.
    await pinGeneration(s.registry, rp.id, 1, two, s.clock.t);
    expect((await registry()).coordinator.active.promptVersionId).toBe(one.id);
    // The editor's pin badges come from the registry.
    expect(promptPins([await registry()], new Set([one.id, two.id]))).toEqual([{ versionId: one.id, projectId: rp.id, projectName: rp.name, generation: 1, state: 'active' }]);

    // The next "Next" of the same generation carries no second briefing.
    await s.engine.requestNext(s.id);
    await s.until((x) => x.phase === 'researching');
    expect(s.nexts.at(-1)).not.toContain('SYNTHETIC-TEMPLATE');
  });

  it('an altered pinned version fails the briefing closed instead of using another version', async () => {
    const { s, store, one, registry } = await pinned();
    await pinGeneration(s.registry, s.rp.id, 1, one, s.clock.t);
    const tampered = store.records.get(one.id) as PromptVersion;
    store.records.set(one.id, { ...tampered, template: template('SYNTHETIC-TAMPERED') });
    await expect(briefingPromptVersion({ prompts: new PromptLibrary(store), registry: s.registry }, await registry(), s.clock.t)).rejects.toThrow(/does not match its digest/);
  });

  it('the built-in template is used, and nothing pinned, while no version is active', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    expect(s.nexts[0]).toMatch(/You are the research coordinator/);
    const g = (await s.registry.get(s.rp.id))!.coordinator.active;
    expect(g.promptVersionId).toBeUndefined();
    expect(g.promptDigest).toBeUndefined();
  });

  it('engine rollover: the new generation is pinned to, and briefed with, the version active when it began', async () => {
    const { s, one, registry, activateTwo } = await pinned();
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    const two = await activateTwo();

    const begun = await s.engine.rolloverBegin(s.id);
    expect(begun.state).toBe('requested');
    expect((await s.intents.list()).at(-1)).toMatchObject({ promptVersionId: two.id, promptDigest: two.digest });
    // Activating a third version after the rollover began does not change what the handoff uses.
    const old = s.world.conv(s.coord).respond;
    s.world.add(NEW, 'chatgpt', (text, c) => {
      const ready = text.match(/\{"type":"coordinator_ready"[^\n]*\}/)?.[0];
      return ready ? { text: 'Taking over.\n```json\n' + ready + '\n```', polls: 1 } : old(text, c);
    });
    await s.engine.rolloverCapture(s.id, NEW);
    await s.engine.rolloverSend(s.id);
    const handoff = s.world.userTexts(NEW)[0]!;
    expect(handoff).toContain('SYNTHETIC-TEMPLATE-TWO');
    expect(handoff).not.toContain('SYNTHETIC-TEMPLATE-ONE');
    for (let k = 0; k < 6; k++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    expect((await s.engine.rolloverStatus(s.id))!.state).toBe('activated');
    const rp = await registry();
    expect(validateProject(rp)).toEqual([]);
    expect(rp.coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW, promptVersionId: two.id, promptDigest: two.digest });
    expect(rp.coordinator.archived).toEqual([expect.objectContaining({ generation: 1, state: 'archived', promptVersionId: one.id, promptDigest: one.digest })]);
    expect(promptPins([rp], new Set([one.id, two.id])).map((p) => [p.versionId, p.generation, p.state])).toEqual([
      [two.id, 2, 'active'],
      [one.id, 1, 'archived'],
    ]);
  });

  it('owner rollover flow: start pins the then-active version; capture briefs with it even after another activation', async () => {
    const { s, lib, one, registry, activateTwo } = await pinned();
    s.world.add(NEW, 'chatgpt', s.coordinatorScript);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    const two = await activateTwo();
    const flow = () => new LoopRollover({ engine: s.engine, repo: s.repo, registry: s.registry, manager: new RolloverManager({ intents: s.intents, registry: s.registry, now: s.clock.now }), intents: s.intents, prompts: lib, now: s.clock.now });

    await flow().start(s.id);
    const three = await lib.createVersion('global', template('SYNTHETIC-TEMPLATE-THREE'), s.clock.t);
    await lib.activate('global', three.id, s.clock.t);
    const v = await flow().capture(s.id, NEW);
    expect(v.current!.handoffText).toContain('SYNTHETIC-TEMPLATE-TWO');
    expect(v.current!.handoffText).not.toContain('SYNTHETIC-TEMPLATE-THREE');
    const i = (await s.intents.list()).at(-1)!;
    expect(i).toMatchObject({ promptVersionId: two.id, promptDigest: two.digest });
    await flow().confirm(s.id, readyReply(i));
    const rp = await registry();
    expect(rp.coordinator.active).toMatchObject({ generation: 2, promptVersionId: two.id, promptDigest: two.digest });
    expect(rp.coordinator.archived[0]).toMatchObject({ generation: 1, promptVersionId: one.id, promptDigest: one.digest });
  });
});

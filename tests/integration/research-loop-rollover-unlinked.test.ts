/**
 * Manual coordinator rollover (#31) of a loop without a researcher pool: the
 * loop is its own coordinator registry (src/research/loop/localRollover.ts)
 * and goes through the same owner steps as a linked loop: start, paste the new
 * conversation, paste the confirmation. The extension types nothing into the
 * new conversation. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager, type RolloverIntent } from '../../src/research/orchestration/rollover';
import type { Scripted } from './loopFakes';
import { COORD, GEM, PPLX } from './loopFakes';
import { setup, until } from './loopHarness';

const NEW_COORD = 'https://chatgpt.com/c/fixture-coord-2222';
type S = ReturnType<typeof setup>;

const readyReply = (i: Pick<RolloverIntent, 'projectId' | 'nonce'>, projectId = i.projectId) =>
  'Taking over.\n```json\n' + JSON.stringify({ type: 'coordinator_ready', protocol: 'bia.assignments/v2', project_id: projectId, nonce: i.nonce }) + '\n```';

/** The new conversation answers like the coordinator once "Next" reaches it, briefed by the handoff the owner pasted. */
function successor(s: S, handoff: string) {
  const projectId = handoff.match(/"project_id": "([^"]+)"/)?.[1];
  return s.world.add(NEW_COORD, 'chatgpt', (_text, conv): Scripted | undefined => {
    if (projectId) conv.projectId = projectId;
    const next = s.coordinatorReplies.shift();
    return next === undefined ? undefined : { text: next, polls: 1 };
  });
}

function harness() {
  const s = setup({ userUrls: true, autoContinue: false });
  const registry = new MemoryRegistryStore();
  const intents = new MemoryRolloverStore();
  /** A fresh flow over the same stores (as after a worker restart). */
  const flow = () => new LoopRollover({ engine: s.engine, repo: s.repo, registry, manager: new RolloverManager({ intents, registry, now: s.clock.now }), intents, now: s.clock.now });
  const intent = async (id: string) => (await s.repo.getProject(id))!.coordinatorRollover!;
  return { s, flow, intent };
}

/** Initialized, round 1 under way. */
async function researching(t: ReturnType<typeof harness>) {
  const p0 = await t.s.create();
  expect((await t.flow().status(p0.id)).startProblem).toMatch(/Initialize the loop first/);
  await t.s.engine.initialize(p0.id);
  await until(t.s, p0.id, (x) => x.phase === 'ready');
  await t.s.engine.start(p0.id);
  await until(t.s, p0.id, (x) => x.phase === 'researching');
  return p0.id;
}

describe('manual coordinator rollover of an unlinked loop (#31)', () => {
  it('freezes "Next", fixes the handoff without typing it, activates generation 2 on the pasted confirmation, and the held "Next" goes to the new coordinator once', async () => {
    const t = harness();
    const { s } = t;
    const id = await researching(t);

    let v = await t.flow().start(id);
    expect(v).toMatchObject({ unlinked: true, generation: 1, current: { state: 'requested', trigger: 'owner_request', oldGeneration: 1, pending: 2, lastWaveId: 'DFS-001' } });
    expect(v.registryProjectId).toBeUndefined();
    const oldTexts = s.world.userTexts(COORD).length;

    // The round finishes meanwhile; the owner's "Request Next" is held, not typed into the old conversation.
    await until(s, id, (x) => x.phase === 'ready');
    await s.engine.requestNext(id);
    const held = await until(s, id, (x) => x.status !== 'running', 5);
    expect(held.blockedReason).toMatch(/rollover is in progress/);
    expect(s.world.userTexts(COORD)).toHaveLength(oldTexts);

    await expect(t.flow().capture(id, PPLX)).rejects.toThrow(/ChatGPT/);
    await expect(t.flow().capture(id, COORD)).rejects.toThrow();
    v = await t.flow().capture(id, NEW_COORD);
    expect(v.current?.state).toBe('handoff_prepared');
    const handoff = v.current!.handoffText!;
    const i = await t.intent(id);
    expect(handoff).toMatch(/do not send a research_config object/);
    expect(handoff).toMatch(/bia\.assignments\/v2/);
    expect(handoff).toContain(PPLX);
    expect(handoff).toContain(GEM);
    expect(handoff).toContain('DFS-001');
    expect(handoff).toContain(i.nonce);
    expect(handoff).not.toContain(COORD);
    expect(handoff).not.toContain(NEW_COORD);
    // The owner sends the handoff: nothing was typed by the extension, in either conversation.
    successor(s, handoff);
    expect(s.world.userTexts(NEW_COORD)).toEqual([]);

    v = await t.flow().confirm(id, readyReply(i));
    expect(v.current).toBeUndefined();
    expect(v.last?.state).toBe('activated');
    expect(v.generation).toBe(2);
    const p = (await s.repo.getProject(id))!;
    expect(p.config.coordinatorUrl).toBe(NEW_COORD);
    expect(p.coordinatorGeneration).toBe(2);
    expect(p.coordinatorAdopted).toBe(2);
    expect(p.coordinatorArchive).toEqual([expect.objectContaining({ generation: 1, conversationUrl: COORD, state: 'archived', archiveReason: 'rollover' })]);
    expect(p.config.agents.perplexity.url).toBe(PPLX);
    const view = await s.engine.view(id);
    expect(view.ops.coordinatorGeneration).toBe(2);
    expect(view.turns.filter((x) => x.kind === 'next').at(-1)).toMatchObject({ state: 'pending', url: NEW_COORD });
    expect(view.events.some((e) => /Coordinator generation 2 is active.*1 unsent message/.test(e.message))).toBe(true);

    await s.engine.resume(id);
    await until(s, id, (x) => x.phase === 'researching');
    expect(s.world.userTexts(NEW_COORD).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect(s.world.userTexts(COORD)).toHaveLength(oldTexts);
    expect((await s.engine.view(id)).rounds.at(-1)!.researchId).toBe('DFS-002');
  });

  it('refuses another loop\'s conversation and a coordinator change mid-rollover; a wrong project rolls back and the old coordinator stays', async () => {
    const t = harness();
    const { s } = t;
    await s.engine.create({ projectName: 'Other', coordinatorUrl: NEW_COORD });
    const id = await researching(t);
    await s.engine.pause(id);
    await t.flow().start(id);
    await expect(t.flow().start(id)).rejects.toThrow(/already in progress/);
    await expect(t.flow().capture(id, NEW_COORD)).rejects.toThrow(/another research loop/);
    await expect(s.engine.updateConfig(id, { projectName: 'DeFi Scoring', coordinatorUrl: 'https://chatgpt.com/c/fixture-coord-3333' })).rejects.toThrow(/rollover is in progress/);

    await t.flow().capture(id, 'https://chatgpt.com/c/fixture-coord-4444');
    const i = await t.intent(id);
    const v = await t.flow().confirm(id, readyReply(i, 'prj-someone-else'));
    expect(v.last).toMatchObject({ state: 'rolled_back' });
    const p = (await s.repo.getProject(id))!;
    expect(p.config.coordinatorUrl).toBe(COORD);
    expect(p.coordinatorGeneration ?? 1).toBe(1);
    expect((await s.engine.view(id)).ops.coordinatorGeneration).toBe(1);
    // Cancelled or rolled back, a new rollover may start again.
    expect((await t.flow().start(id)).current?.state).toBe('requested');
    expect((await t.flow().cancel(id)).last?.state).toBe('rolled_back');
  });

  it('after a restart between activation and adoption, recover moves the loop to the new coordinator once', async () => {
    const t = harness();
    const { s } = t;
    const id = await researching(t);
    await s.engine.pause(id);
    await t.flow().start(id);
    await t.flow().capture(id, NEW_COORD);
    await t.flow().confirm(id, readyReply(await t.intent(id)));
    // Simulate the crash: the generation is active but the loop never adopted it.
    const p = (await s.repo.getProject(id))!;
    delete p.coordinatorAdopted;
    await s.repo.putProject(p);
    await expect(s.engine.resume(id)).resolves.toBeDefined();
    await s.engine.pause(id);

    expect((await t.flow().recover()).adopted).toEqual([id]);
    expect((await t.flow().recover()).adopted).toEqual([]);
    expect((await s.repo.getProject(id))!.coordinatorAdopted).toBe(2);
  });
});

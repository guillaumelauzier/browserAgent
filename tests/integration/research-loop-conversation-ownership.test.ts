/**
 * One conversation, one project (#36), after #290: a conversation moved from
 * an archived project can be sent to again, a refused conversation is shown
 * instead of stalling silently, and unlinked and linked loops never share one.
 * Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { freeStaleBinding } from '../../src/research/loop/durability';
import type { RegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { conversationKeyOf, createProject, type RegistryProject } from '../../src/research/orchestration/registry';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { T0, chatgptUrl, roster, seqRandom } from '../orchestrationFixtures';
import { exactLoops, waveReply } from './exactHarness';
import { pool } from './poolHarness';

const setup = (names = ['Project A']) => exactLoops(names, { waves: 1, reply: (_p, w) => waveReply(w) }, { config: structuredClone(DEFAULT_SCHEDULER_CONFIG) });
type Fixture = Awaited<ReturnType<typeof setup>>;
const finished = async (h: Fixture, id: string) => {
  const d = (await h.repo.detail(id))!;
  return d.assignments.length === 8 && d.assignments.every((a) => a.status === 'completed') && d.turns.some((t) => t.kind === 'next' && t.state !== 'pending');
};
/** An archived project that leased `url` before, and released it. */
async function leasedBefore(h: Pick<Fixture, 'clock' | 'deps'> & { registry: RegistryStore }, url: string) {
  const key = conversationKeyOf(url)!;
  const now = h.clock.now();
  const old = createProject({ id: 'prj-old', name: 'Project Z', coordinatorUrl: chatgptUrl('old-coord-1'), researchers: roster(1, 1, 'old'), drive: {} }, T0, seqRandom('oldx'));
  await h.registry.save({ ...old, archived: true }, null);
  const leases = h.deps.orchestration!.leases;
  const r = await leases.acquire({ conversationKey: key, projectId: 'prj-old', agentId: 'px-1', holder: 'old-worker', now, ttlMs: 60_000 });
  if (!r.ok) throw new Error('not leased');
  return { key, leases, token: r.lease.fencingToken };
}

describe('a conversation an archived project used before', () => {
  it.each(['researcher', 'coordinator'] as const)('exact mode sends to the reused %s conversation exactly once', async (who) => {
    const h = await setup();
    const p = h.projects[0]!;
    const url = who === 'researcher' ? p.rp.researchers[0]!.conversationUrl! : p.coord;
    const { key, leases, token } = await leasedBefore(h, url);
    await leases.release(key, token, h.clock.now());
    await h.engine.start(p.id);
    await h.untilAll(() => finished(h, p.id));
    expect(h.world.submissions(url)).toHaveLength(1);
    // The earlier project's token stays fenced.
    expect((await leases.validateFence(key, token, h.clock.now())).ok).toBe(false);
  });

  it('pool dispatch sends to it too', async () => {
    const h = await pool();
    const url = h.rp.researchers[0]!.conversationUrl!;
    const { key, leases, token } = await leasedBefore({ clock: h.clock, registry: h.registry, deps: h.deps }, url);
    await leases.release(key, token, h.clock.now());
    await h.engine.linkRegistry(h.id, h.rp.id);
    await h.engine.start(h.id);
    for (let i = 0; i < 60; i++) await h.step();
    expect(h.world.submissions(url)).toHaveLength(1);
  });
});

describe('a conversation in use elsewhere', () => {
  it.each(['researcher', 'coordinator'] as const)('nothing is sent to the %s, the reason is shown once, and it continues when freed', async (who) => {
    const h = await setup();
    const p = h.projects[0]!;
    const url = who === 'researcher' ? p.rp.researchers[0]!.conversationUrl! : p.coord;
    const { key, leases, token } = await leasedBefore(h, url);
    await leases.renew({ conversationKey: key, holder: 'old-worker', fencingToken: token, now: h.clock.now(), ttlMs: 3_600_000 });
    await h.engine.start(p.id);
    for (let i = 0; i < 60; i++) await h.stepAll();
    expect(h.world.submissions(url)).toHaveLength(0);
    const v = await h.engine.view(p.id);
    expect(v.turns.find((t) => t.state === 'pending' && t.url === url)?.error).toContain('in use elsewhere');
    expect(v.events.filter((e) => e.message.includes('in use elsewhere'))).toHaveLength(1);
    await leases.release(key, token, h.clock.now());
    await h.untilAll(() => finished(h, p.id));
    expect(h.world.submissions(url)).toHaveLength(1);
    expect((await h.repo.detail(p.id))!.turns.some((t) => t.error?.includes('in use elsewhere'))).toBe(false);
  });
});

describe('freeStaleBinding', () => {
  const project = (id: string, tag: string, archived = false): RegistryProject => ({ ...createProject({ id, name: id, coordinatorUrl: chatgptUrl(`${tag}-coord-1`), researchers: roster(1, 1, tag), drive: {} }, T0, seqRandom(`${tag}x`)), archived });
  const url = roster(1, 1, 'same')[0]!.conversationUrl!;
  const key = conversationKeyOf(url)!;
  const run = async (projects: RegistryProject[], live = false) => {
    const leases = new MemoryLeaseStore();
    const r = await leases.acquire({ conversationKey: key, projectId: 'prj-a', agentId: 'px-1', holder: 'w', now: T0, ttlMs: 60_000 });
    if (r.ok && !live) await leases.release(key, r.lease.fencingToken, T0);
    return freeStaleBinding(leases, { get: async (id) => projects.find((p) => p.id === id) }, { conversationKey: key, projectId: 'prj-b', boundTo: 'prj-a', now: T0 });
  };
  const b = project('prj-b', 'same');

  it('frees it when the bound project is archived, deleted or moved to another conversation', async () => {
    expect(await run([project('prj-a', 'same', true), b])).toBe(true);
    expect(await run([b])).toBe(true);
    expect(await run([project('prj-a', 'other'), b])).toBe(true);
  });

  it('keeps it while the bound project owns it, a lease is live, or the asking project does not own it', async () => {
    expect(await run([project('prj-a', 'same'), b])).toBe(false);
    expect(await run([project('prj-a', 'same', true), b], true)).toBe(false);
    expect(await run([project('prj-a', 'same', true), project('prj-b', 'same', true)])).toBe(false);
    expect(await run([project('prj-a', 'same', true), project('prj-b', 'other')])).toBe(false);
  });
});

describe('unlinked and linked loops', () => {
  const unlinked = (url: string) => ({ projectName: 'Project U', coordinatorUrl: chatgptUrl('unl-coord-1'), protocol: 'exact' as const, perplexity: { enabled: true, url }, gemini: { enabled: false } });

  it('only one concurrent save across workers can claim a conversation', async () => {
    const h = await setup();
    const one = new ResearchLoopEngine(h.deps);
    const two = new ResearchLoopEngine(h.deps);
    const url = roster(1, 0, 'race')[0]!.conversationUrl!;
    const config = unlinked(url);
    const results = await Promise.allSettled([
      one.create(config),
      two.create({ ...unlinked(url + '#anchor'), coordinatorUrl: chatgptUrl('race-other'), projectName: 'Second fixture' }),
    ]);
    const accepted = results.filter((r) => r.status === 'fulfilled');
    expect(accepted).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: 'INVALID_STATE' });
    expect(h.world.calls.filter((c) => c.op === 'submit')).toEqual([]);
  });

  it('an unlinked loop is refused a conversation of another loop\'s researcher pool', async () => {
    const h = await setup();
    await expect(h.engine.create(unlinked(h.projects[0]!.rp.researchers[0]!.conversationUrl!))).rejects.toThrow('already used by the unfinished project');
    await h.engine.stop(h.projects[0]!.id);
    await expect(h.engine.create(unlinked(h.projects[0]!.rp.researchers[0]!.conversationUrl!))).resolves.toBeDefined();
  });

  it('a loop cannot be linked to a pool with another loop\'s conversation, nor started once the pool gains one', async () => {
    const h = await setup();
    const p = h.projects[0]!;
    const url = p.rp.researchers[0]!.conversationUrl!;
    await h.engine.linkRegistry(p.id, null);
    const u = await h.engine.create(unlinked(url));
    await expect(h.engine.linkRegistry(p.id, p.rp.id)).rejects.toThrow('already used by the unfinished project');
    await h.engine.stop(u.id);
    await h.engine.linkRegistry(p.id, p.rp.id);
    const free = roster(1, 1, 'spare')[0]!.conversationUrl!;
    await h.engine.create(unlinked(free));
    const cur = (await h.registry.get(p.rp.id))!;
    cur.researchers[0]!.conversationUrl = free;
    await h.registry.save(cur, cur.revision);
    await expect(h.engine.start(p.id)).rejects.toThrow('already used by the unfinished project');
  });
});

import { describe, expect, it } from 'vitest';
import { TurnConflictError } from '../../src/research/loop/LoopRepository';
import { conversationKeyOf } from '../../src/research/orchestration/registry';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { LABELS, exactLoops, promptOf } from './exactHarness';

const names = ['Project A', 'Project B', 'Project C', 'Project D', 'Project E'];
const prompt = (project: number, wave: number, researcher: number) => `${names[project]} · ${promptOf(wave, researcher)}`;
const reply = (project: number, wave: number) =>
  LABELS.map((label, i) => `### ${label}\n\n\`\`\`text\n${prompt(project, wave, i)}\n\`\`\`\n`).join('\n');
type Fixture = Awaited<ReturnType<typeof exactLoops>>;

async function done(h: Fixture, ids: readonly string[]) {
  const details = await Promise.all(ids.map((id) => h.repo.detail(id)));
  return details.every((d) => d?.assignments.length === 8 && d.assignments.every((a) => a.status === 'completed'))
    && h.projects.filter((p) => ids.includes(p.id)).every((p) => h.world.userTexts(p.coord).includes('Next'));
}

describe('linked exact scheduling with shared provider budgets', () => {
  it.each([[1, 1], [3, 3], [5, 3], [5, 5]])('%i projects, admission limit %i', async (count, cap) => {
    const config = structuredClone(DEFAULT_SCHEDULER_CONFIG);
    config.maxActiveProjects = cap;
    const h = await exactLoops(names.slice(0, count), { waves: 1, reply }, { config });
    const o = h.deps.orchestration!;
    const peak = { perplexity: 0, gemini: 0 };
    const observed = new Map<number, { projectId: string; agentId: string; provider: 'perplexity' | 'gemini' }>();
    for (const project of h.projects) {
      for (const researcher of project.rp.researchers) {
        const conversation = h.world.conv(researcher.conversationUrl!);
        const script = conversation.respond;
        conversation.respond = (text, c) => {
          const result = script(text, c);
          return result && { ...result, polls: 6 };
        };
      }
    }
    let submissions = 0;
    const send = h.world.submit.bind(h.world);
    h.world.submit = async (tabId, provider, text) => {
      const url = h.world.tabs.get(tabId)!;
      const project = h.projects.find(({ rp }) => rp.researchers.some((r) => h.world.conv(r.conversationUrl!).url === url));
      const researcher = project?.rp.researchers.find((r) => h.world.conv(r.conversationUrl!).url === url);
      const key = conversationKeyOf(url)!;
      const lease = await o.leases.current(key, h.clock.now());
      if (researcher && project) {
        const state = (await o.scheduler.store.load())!;
        expect(lease).toMatchObject({ projectId: project.rp.id, agentId: researcher.id });
        expect(state.running.filter(({ item }) => item.conversationKey === key)).toHaveLength(1);
        for (const name of ['perplexity', 'gemini'] as const) {
          const active = state.running.filter(({ item }) => item.provider === name).length;
          expect(active).toBeLessThanOrEqual(config.budgets[name].maxConcurrent);
          peak[name] = Math.max(peak[name], active);
        }
        observed.set(tabId, { projectId: project.rp.id, agentId: researcher.id, provider: researcher.provider });
        submissions++;
      } else {
        expect(text).toBe('Next');
        expect(lease?.agentId).toBe('coordinator');
      }
      return send(tabId, provider, text);
    };
    const clock = performance.now();
    for (const project of h.projects) await h.engine.start(project.id);
    await h.stepAll();
    expect((await h.admission!.view()).active).toHaveLength(cap);
    expect((await h.admission!.view()).queue).toHaveLength(count - cap);
    let ticks = 1;
    const ids = h.projects.map((p) => p.id);
    for (; ticks < 150 && !(await done(h, ids)); ticks++) await h.stepAll();
    expect(await done(h, ids)).toBe(true);
    const elapsed = performance.now() - clock;
    expect(h.world.tabs.size).toBe(count * 9);
    expect(new Set(h.world.tabs.values()).size).toBe(count * 9);
    expect(observed.size).toBe(count * 8);
    expect(submissions).toBe(count * 8);
    expect((await o.scheduler.store.load())?.running).toEqual([]);
    expect(await o.leases.live(h.clock.now())).toEqual([]);
    for (const [p, project] of h.projects.entries()) {
      for (const [i, researcher] of project.rp.researchers.entries()) {
        expect(h.world.userTexts(researcher.conversationUrl!)).toEqual([prompt(p, 1, i)]);
      }
      expect(h.world.userTexts(project.coord)).toEqual(['Owner master prompt (synthetic).', 'Next']);
    }
    console.log(JSON.stringify({ synthetic: true, projects: count, tabs: h.world.tabs.size, cap, submissions, peak, ticks, wallMs: Math.round(elapsed) }));
  });

  it('rejects Send if another holder supersedes the exact conversation lease after typing', async () => {
    const h = await exactLoops(names.slice(0, 1), { waves: 1, reply }, { config: DEFAULT_SCHEDULER_CONFIG });
    const project = h.projects[0]!;
    const url = project.rp.researchers[0]!.conversationUrl!;
    const key = conversationKeyOf(url)!;
    const leases = h.deps.orchestration!.leases;
    const insert = h.world.insert.bind(h.world);
    h.world.insert = async (tabId, provider, text) => {
      const result = await insert(tabId, provider, text);
      if (h.world.tabs.get(tabId) === url) {
        const lease = (await leases.current(key, h.clock.now()))!;
        expect((await leases.takeover({ conversationKey: key, fencingToken: lease.fencingToken, holder: 'synthetic-fence-test', now: h.clock.now(), ttlMs: 120_000 })).ok).toBe(true);
      }
      return result;
    };
    await h.engine.start(project.id);
    await h.untilAll(() => h.world.calls.some((c) => c.op === 'insert' && c.url === url));
    expect(h.world.submissions(url)).toHaveLength(0);
    const held = (await leases.current(key, h.clock.now()))!;
    expect(held.holder).toBe('synthetic-fence-test');
    h.world.insert = insert;
    await leases.release(key, held.fencingToken, h.clock.now());
    await h.untilAll(() => done(h, [project.id]));
    expect(h.world.submissions(url).map((c) => c.text)).toEqual([prompt(0, 1, 0)]);
  });

  it('keeps the slot and send ledger through restart, reopens a closed tab and frees stopped work', async () => {
    const dbName = 'exact-schedule-restart';
    let db = await openDatabase(dbName);
    try {
      const config = structuredClone(DEFAULT_SCHEDULER_CONFIG);
      config.budgets.perplexity.maxConcurrent = 2;
      const h = await exactLoops(names.slice(0, 3), { waves: 1, reply }, { config, getDb: async () => db });
      const first = h.projects[0]!;
      const surviving = h.projects.slice(1).map((p) => p.id);
      const researcher = first.rp.researchers[0]!;
      const url = h.world.conv(researcher.conversationUrl!).url;
      const key = conversationKeyOf(url)!;
      let interrupted = false;
      const putTurn = h.repo.putTurn.bind(h.repo);
      h.repo.putTurn = async (turn) => {
        if (!interrupted && turn.url === url && turn.state === 'submitted') {
          interrupted = true;
          throw new TurnConflictError(turn.id);
        }
        return putTurn(turn);
      };
      await h.engine.start(first.id);
      await h.untilAll(() => interrupted);
      expect(h.world.submissions(url)).toHaveLength(1);
      expect((await h.deps.orchestration!.leases.current(key, h.clock.now()))?.projectId).toBe(first.rp.id);
      const closed = [...h.world.tabs].find(([, address]) => address === url)![0];
      h.world.tabs.delete(closed);
      db.close();
      db = await openDatabase(dbName);
      await h.restart().recover();
      const live = (await h.repo.detail(first.id))!;
      expect(live.turns.find((t) => t.url === url)?.state).toBe('submitted');
      expect([...h.world.tabs].find(([, address]) => address === url)?.[0]).not.toBe(closed);
      await h.engine.stop(first.id);
      expect((await h.deps.orchestration!.scheduler.store.load())?.running.some(({ item }) => item.projectId === first.rp.id)).toBe(false);
      expect((await h.deps.orchestration!.leases.live(h.clock.now())).some((l) => l.projectId === first.rp.id)).toBe(false);
      const countAtStop = h.world.calls.filter((c) => c.op === 'submit').length;
      for (const id of surviving) await h.engine.start(id);
      await h.untilAll(() => done(h, surviving));
      expect(h.world.calls.filter((c) => c.op === 'submit')).toHaveLength(countAtStop + 18);
      expect(h.world.submissions(url).map((c) => c.text)).toEqual([prompt(0, 1, 0)]);
    } finally {
      db.close();
    }
  });
});

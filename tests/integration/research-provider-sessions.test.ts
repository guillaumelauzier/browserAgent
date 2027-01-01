import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { exactLoop, exactLoops, waveReply, promptOf } from './exactHarness';

const labels = ['Perplexity', 'Gemini'].flatMap((provider) =>
  Array.from({ length: 5 }, (_, i) => `${provider} ${String(i + 1).padStart(2, '0')}`));

describe('persistent research sessions', () => {
  it('watches five concurrent sessions per provider, isolates a plan hold, and completes two waves with exact dispatch', async () => {
    const config = structuredClone(DEFAULT_SCHEDULER_CONFIG);
    config.maxParallelPerProject = 10;
    const h = await exactLoops(['Provider pool'], { perProvider: 5, dispatchMode: 'rolling', waves: 2, reply: (_, wave) => waveReply(wave, labels) }, { config });
    const project = h.projects[0]!;
    const send = h.world.submit.bind(h.world);
    h.world.submit = async (tab, provider, text) => {
      const result = await send(tab, provider, text);
      if (provider !== 'chatgpt' && text.startsWith('Wave 1')) {
        const c = h.world.conv(h.world.tabs.get(tab)!);
        c.signals = { research: { state: 'running', text: 'Synthetic background progress' } };
      }
      return result;
    };
    const detail = async () => (await h.repo.detail(project.id))!;
    const researchers = project.rp.researchers;
    await h.engine.start(project.id);
    await h.untilAll(async () => (await detail()).turns.filter((t) => t.kind === 'research' && t.state === 'submitted').length === 10);
    for (const provider of ['gemini', 'perplexity']) {
      expect((await detail()).turns.filter((t) => t.session === provider && t.state === 'submitted')).toHaveLength(5);
    }
    const blocked = researchers.find((r) => r.provider === 'gemini')!;
    const blockedUrl = blocked.conversationUrl!;
    for (const r of researchers) {
      h.world.conv(r.conversationUrl!).signals = r === blocked
        ? { research: { state: 'plan', text: 'Review the synthetic plan before starting' } }
        : { research: { state: 'done', text: 'Synthetic research report ready' } };
    }
    await h.untilAll(async () => (await detail()).assignments.filter((a) => a.status === 'completed').length === 9);
    const held = await detail();
    expect(held.project.attentionHold?.sessions).toEqual([{ researcherId: blocked.id, session: 'gemini', kind: 'provider_confirmation' }]);
    expect(held.turns.find((t) => t.researcherId === blocked.id)).toMatchObject({ state: 'blocked', error: expect.stringContaining('PROVIDER_PLAN_APPROVAL') });
    expect(h.world.userTexts(project.coord)).toHaveLength(1);
    expect(h.world.userTexts(blockedUrl)).toHaveLength(1);

    h.restart();
    h.world.conv(blockedUrl).signals = { research: { state: 'running', text: 'The owner started research' } };
    await h.engine.resume(project.id);
    await h.stepAll();
    expect((await detail()).assignments.filter((a) => a.status === 'completed')).toHaveLength(9);
    h.world.conv(blockedUrl).signals = { research: { state: 'done', text: 'Synthetic report completed' } };
    await h.untilAll(async () => (await detail()).assignments.filter((a) => a.status === 'completed' && a.artifact).length === 20 &&
      h.world.userTexts(project.coord).length === 3);
    for (const [i, r] of researchers.entries()) {
      expect(h.world.userTexts(r.conversationUrl!)).toEqual([promptOf(1, i), promptOf(2, i)]);
    }
    expect((await detail()).assignments.filter((a) => a.status === 'completed' && a.artifact)).toHaveLength(20);
    expect(h.world.userTexts(project.coord)).toEqual(['Owner master prompt (synthetic).', 'Next', 'Next']);
  }, 15_000);

  it('holds a conversation changed after typing and never sends the draft after restart', async () => {
    const h = await exactLoop({ waves: 1 });
    const researcher = h.rp.researchers[0]!;
    const url = researcher.conversationUrl!;
    const insert = h.world.insert.bind(h.world);
    h.world.insert = async (tab, provider, text) => {
      const result = await insert(tab, provider, text);
      if (h.world.tabs.get(tab) === url) h.world.conv(url).redirectTo = 'https://www.perplexity.ai/search/anotherSyntheticThread';
      return result;
    };
    await h.engine.start(h.id);
    await h.until(async () => (await h.repo.detail(h.id))!.turns.some((t) => t.researcherId === researcher.id && t.state === 'uncertain'));
    expect(h.world.userTexts(url)).toEqual([]);
    expect(h.sends.filter((s) => s.url === url)).toEqual([]);
    h.restart();
    await h.step();
    expect(h.world.userTexts(url)).toEqual([]);
    const turn = (await h.repo.detail(h.id))!.turns.find((t) => t.researcherId === researcher.id);
    expect(turn?.error).toContain('PROVIDER_THREAD_CHANGED');
  });

  it('keeps acknowledgement separate from observed research progress', async () => {
    const h = await exactLoop({ waves: 1 });
    const researcher = h.rp.researchers[0]!;
    const url = researcher.conversationUrl!;
    const c = h.world.conv(url);
    const send = h.world.submit.bind(h.world);
    h.world.submit = async (tab, provider, text) => {
      const result = await send(tab, provider, text);
      if (h.world.tabs.get(tab) === url && c.pending) c.pending.left = 10_000;
      return result;
    };
    const inspect = h.world.inspect.bind(h.world);
    h.world.inspect = async (tab) => {
      const snapshot = await inspect(tab);
      return snapshot.url === url ? { ...snapshot, generating: false } : snapshot;
    };
    const assignment = async () => (await h.repo.detail(h.id))!.assignments.find((a) => a.exact?.researcherId === researcher.id);
    await h.engine.start(h.id);
    await h.until(async () => !!(await assignment())?.exact?.submitVerified);
    await h.step();
    expect(await assignment()).toMatchObject({ status: 'prompt_submitted' });
    c.blocker = { kind: 'login', message: 'Synthetic sign-in expired' };
    await h.until(async () => (await assignment())?.status === 'auth_required');
    delete c.blocker;
    await h.engine.resume(h.id);
    expect(await assignment()).toMatchObject({ status: 'prompt_submitted' });
    c.signals = { research: { state: 'running', text: 'Synthetic background progress' } };
    await h.until(async () => (await assignment())?.status === 'research_in_progress');
    expect(h.world.userTexts(url)).toHaveLength(1);
  });
});

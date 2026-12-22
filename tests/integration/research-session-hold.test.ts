/**
 * #157 item 5: a human-verification check on one researcher holds only that
 * session. The other researchers of the same loop finish their work, and the
 * next wave still waits for the held one. Every other kind of problem holds
 * the whole loop as before. Synthetic pages, Drive and tabs only.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { exactLoops, waveReply } from './exactHarness';
import { COORD, GEM, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';
import { pool } from './poolHarness';

const captcha = { kind: 'captcha' as const, message: 'This page shows a synthetic verification check.' };
const login = { kind: 'login' as const, message: 'You are signed out of this synthetic page.' };
const auto = { deps: { autoResumeChallenges: async () => true } };

async function loop(slow?: { perplexity?: number; gemini?: number }) {
  const s = setup({ userUrls: true, autoContinue: true, ...(slow && { slow }), ...auto });
  const { id } = await s.create();
  await s.engine.initialize(id);
  await until(s, id, (x) => x.phase === 'requesting_next');
  const nexts = () => s.world.userTexts(COORD).filter(isNext).length;
  const touched = (url: string) => s.world.calls.filter((c) => c.url === url && c.op !== 'peek').length;
  return { s, id, nexts, touched };
}

describe('one researcher on a human-verification check (#157)', () => {
  it('the other researcher finishes; then the loop waits, and "Next" is not sent until the held one is done', async () => {
    const { s, id, nexts } = await loop();
    s.world.conv(PPLX).blocker = captcha;
    const held = await until(s, id, (x) => !!x.attentionHold);
    expect(held.status).toBe('running');
    expect(held.blockedReason).toMatch(/Perplexity needs human verification.*other researchers keep working/);
    expect(s.notices.some((n) => n.includes('needs human verification'))).toBe(true);

    const waiting = await until(s, id, (x) => x.status !== 'running');
    expect(waiting.status).toBe('awaiting_user');
    expect(waiting.blockedReason).toMatch(/the wave waits for it/);
    expect(s.world.submissions(GEM)).toHaveLength(1);
    expect((await s.engine.view(id)).assignments.find((a) => a.agent === 'gemini')!.status).toBe('completed');
    await s.run(id, 10);
    expect(s.world.submissions(PPLX)).toHaveLength(0);
    expect(nexts()).toBe(1);

    delete s.world.conv(PPLX).blocker;
    await s.engine.resume(id);
    await until(s, id, () => nexts() === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
  });

  it('a held page is left alone while the loop runs, also when the check was noticed in its tab', async () => {
    const { s, id, touched } = await loop({ gemini: 12 });
    await until(s, id, (x) => x.phase === 'researching');
    s.world.conv(PPLX).blocker = captcha;
    const p = await s.engine.sessionNeedsAttention(id, 'perplexity', 'captcha');
    expect(p.status).toBe('running');
    const before = touched(PPLX);
    expect((await s.run(id, 8)).status).toBe('running');
    expect(touched(PPLX)).toBe(before);
    expect(s.world.submissions(GEM)).toHaveLength(1);
  });

  it('continues by itself while the other one is still working', async () => {
    const { s, id, nexts } = await loop({ gemini: 25 });
    s.world.conv(PPLX).blocker = captcha;
    await until(s, id, (x) => !!x.attentionHold);
    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
    const p = (await s.engine.view(id)).project;
    expect([p.status, p.attentionHold, p.blockedReason]).toEqual(['running', undefined, undefined]);
    await until(s, id, () => nexts() === 2);
    expect([PPLX, GEM].map((u) => s.world.submissions(u).length)).toEqual([1, 1]);
  });

  it('Resume while it still shows a check changes nothing; pause then Resume lets the others go on', async () => {
    const { s, id } = await loop({ gemini: 25 });
    s.world.conv(PPLX).blocker = captcha;
    await until(s, id, (x) => !!x.attentionHold);
    const again = await s.engine.resume(id);
    expect(again.status).toBe('running');
    expect(again.blockedReason).toMatch(/^Still needs attention/);
    await s.engine.pause(id);
    const resumed = await s.engine.resume(id);
    expect(resumed.status).toBe('running');
    expect(resumed.attentionHold?.sessions).toHaveLength(1);
    await until(s, id, async () => (await s.engine.view(id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'completed'));
    expect(s.world.submissions(PPLX)).toHaveLength(0);
  });

  it('a sign-in on another researcher, or a check on the coordinator, still holds the whole loop', async () => {
    const a = await loop({ gemini: 25 });
    a.s.world.conv(PPLX).blocker = captcha;
    await until(a.s, a.id, (x) => !!x.attentionHold);
    a.s.world.conv(GEM).blocker = login;
    const both = await until(a.s, a.id, (x) => x.status !== 'running');
    expect(both.attentionHold?.sessions.map((h) => h.kind).sort()).toEqual(['captcha', 'signed_out']);
    delete a.s.world.conv(PPLX).blocker;
    expect(await a.s.engine.checkChallengeHolds()).toEqual([]);

    const b = await loop({ gemini: 25 });
    await until(b.s, b.id, (x) => x.phase === 'researching');
    expect((await b.s.engine.sessionNeedsAttention(b.id, 'coordinator', 'captcha')).status).toBe('awaiting_user');
  });
});

describe('researcher pools and exact mode (#157)', () => {
  it('a held researcher that was not dispatched yet takes no scheduler slot from its own or another project', async () => {
    const one = { ...DEFAULT_SCHEDULER_CONFIG, budgets: { perplexity: { maxConcurrent: 1, maxPerWindow: 100, windowMs: 1_000 }, gemini: { maxConcurrent: 2, maxPerWindow: 100, windowMs: 1_000 } } };
    const a = await pool({ tag: 'pa' });
    const b = await pool({ tag: 'pb', shared: a.shared });
    for (const s of [a, b]) {
      s.engine['d'].orchestration!.scheduler.config = one;
      await s.engine.linkRegistry(s.id, s.rp.id);
    }
    const px = (s: typeof a) => s.rp.researchers.filter((r) => r.provider === 'perplexity');
    const [a1, a2, a3] = [...px(a), ...a.rp.researchers.filter((r) => r.provider === 'gemini')];
    await a.engine.start(a.id);
    await a.until((x) => x.phase === 'researching' && a.prompts(a1!.id).length === 1);
    expect(a.prompts(a2!.id)).toEqual([]);
    // A keeps running: a researcher of the other provider is still working.
    a.convs.get(a3!.id)!.pending!.left = 10_000;
    expect((await a.engine.sessionNeedsAttention(a.id, a2!.id, 'captcha')).status).toBe('running');
    await b.engine.start(b.id);
    for (let i = 0; i < 60; i++) {
      await a.step();
      await b.step();
    }
    expect((await a.engine.view(a.id)).project.status).toBe('running');
    expect(a.prompts(a2!.id)).toEqual([]);
    expect(px(b).map((r) => b.prompts(r.id).length)).toEqual([1, 1]);

    // Once its check is done, it takes its turn.
    await a.engine.resume(a.id);
    await a.until(() => a.prompts(a2!.id).length === 1);
  });

  it('a pool: two held, one completed: only that one continues, and the wave waits for the other', async () => {
    const s = await pool();
    s.engine['d'].autoResumeChallenges = async () => true;
    const [a, b, ...others] = s.rp.researchers.filter((r) => r.required);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'requesting_next');
    for (const r of [a!, b!]) s.convs.get(r.id)!.blocker = captcha;
    await s.until((x) => x.attentionHold?.sessions.length === 2 && x.status === 'awaiting_user');
    for (const r of others) expect(s.prompts(r.id)).toHaveLength(1);
    expect([s.prompts(a!.id), s.prompts(b!.id)]).toEqual([[], []]);

    delete s.convs.get(a!.id)!.blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([s.id]);
    const p = await s.until((x) => x.status !== 'running');
    expect(p.attentionHold?.sessions.map((h) => h.researcherId)).toEqual([b!.id]);
    expect(s.prompts(a!.id)).toHaveLength(1);
    expect(s.prompts(b!.id)).toEqual([]);

    delete s.convs.get(b!.id)!.blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([s.id]);
    await s.until((x) => x.phase === 'ready');
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
  });

  it.each(['rolling', 'sequential'] as const)('exact mode, %s: a held unsent prompt keeps the promised order, and each prompt goes out once', async (dispatchMode) => {
    const h = await exactLoops(['Fixture'], { waves: 1, reply: (_p, wave) => waveReply(wave), dispatchMode });
    h.deps.autoResumeChallenges = async () => true;
    const p = h.projects[0]!;
    const [first, ...rest] = p.rp.researchers;
    const sent = (r: typeof first) => h.world.userTexts(r!.conversationUrl!).length;
    await h.engine.start(p.id);
    await h.untilAll(async () => (await h.engine.view(p.id)).project.phase === 'requesting_next');
    expect(sent(first)).toBe(0);
    p.convs.get(first!.id)!.blocker = captcha;
    await h.untilAll(async () => !!(await h.engine.view(p.id)).project.attentionHold);
    for (let i = 0; i < 40; i++) await h.stepAll();
    expect(sent(first)).toBe(0);
    // Rolling: only its own lane waits. Sequential: later prompts never overtake an unsent one.
    expect(rest.map(sent)).toEqual(rest.map(() => (dispatchMode === 'rolling' ? 1 : 0)));

    delete p.convs.get(first!.id)!.blocker;
    expect(await h.engine.checkChallengeHolds()).toEqual([p.id]);
    await h.untilAll(() => p.rp.researchers.every((r) => sent(r) === 1));
    for (let i = 0; i < 10; i++) await h.stepAll();
    expect(p.rp.researchers.map(sent)).toEqual(p.rp.researchers.map(() => 1));
  });

  it('exact mode, sequential: a check after the prompt was sent and verified does not stop the later prompts', async () => {
    const h = await exactLoops(['Fixture'], { waves: 1, reply: (_p, wave) => waveReply(wave), dispatchMode: 'sequential' });
    const p = h.projects[0]!;
    const [first, ...rest] = p.rp.researchers;
    await h.engine.start(p.id);
    await h.untilAll(async () => !!(await h.engine.view(p.id)).assignments.find((a) => a.exact?.researcherId === first!.id)?.exact?.submitVerified);
    p.convs.get(first!.id)!.blocker = captcha;
    await h.untilAll(() => rest.every((r) => h.world.userTexts(r.conversationUrl!).length === 1));
    expect((await h.engine.view(p.id)).project.attentionHold?.sessions).toHaveLength(1);
    expect(h.world.userTexts(first!.conversationUrl!)).toHaveLength(1);
  });
});

/**
 * A session that needs the owner while the loop runs (#66): signed out, a
 * CAPTCHA, another Google account or another page. The loop stops before it
 * types into that conversation, resumes only when the owner asks and the
 * session checks out again, and never retypes a message. An optional pool
 * researcher is only a warning (#120). Synthetic pages, Drive and tabs only.
 */
import { describe, expect, it } from 'vitest';
import { updateResearcher } from '../../src/research/orchestration/registry';
import { SessionTabService } from '../../src/research/loop/sessionTabs';
import { loopSessionTabProjects } from '../../src/research/loop/sessionTabs';
import { COORD, GEM, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';
import { pool } from './poolHarness';
import { FakeTabs, MemoryArea } from './sessionTabFakes';

const signedOut = { kind: 'login' as const, message: 'You are signed out of this site. Sign in, then resume.' };
const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter(isNext).length;
const inserts = (s: ReturnType<typeof setup>, url: string) => s.world.calls.filter((c) => c.op === 'insert' && c.url === url).length;

/** An initialised loop whose first "Next" is out and whose researchers have not been typed to yet. */
async function waitingForAssignments(o: Parameters<typeof setup>[0] = {}) {
  const s = setup({ userUrls: true, ...o });
  const p0 = await s.create();
  await s.engine.initialize(p0.id);
  await until(s, p0.id, (x) => x.phase === 'requesting_next');
  expect(inserts(s, PPLX)).toBe(0);
  return { s, id: p0.id };
}

describe('a session that needs attention mid-wave (#66)', () => {
  it('signed out mid-wave: the loop waits before typing, resume re-checks, then the prompt goes out exactly once', async () => {
    const { s, id } = await waitingForAssignments();
    s.world.conv(PPLX).blocker = signedOut;
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Perplexity is signed out/);
    expect(held.attentionHold?.sessions).toEqual([{ session: 'perplexity', kind: 'signed_out' }]);
    // Nothing was typed into the signed-out conversation, and steps do nothing while it waits.
    await s.run(id, 5);
    expect(inserts(s, PPLX)).toBe(0);

    // The owner resumes before signing in: checked again, still waiting, still nothing typed.
    const again = await s.engine.resume(id);
    expect(again.status).toBe('awaiting_user');
    expect(again.blockedReason).toMatch(/^Still needs attention: Perplexity: You are signed out/);
    await s.run(id, 3);
    expect(inserts(s, PPLX)).toBe(0);

    // Signed in again: resume checks it, releases the hold and the prompt goes out once.
    delete s.world.conv(PPLX).blocker;
    const resumed = await s.engine.resume(id);
    expect(resumed.attentionHold).toBeUndefined();
    await until(s, id, () => nexts(s) === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
    expect(s.world.submissions(GEM)).toHaveLength(1);
  });

  it('wrong Google account: Gemini on /u/1 holds the loop until the owner opens the bound account', async () => {
    const { s, id } = await waitingForAssignments();
    s.world.conv(GEM).redirectTo = 'https://gemini.google.com/u/1/app/gem0000thread1';
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Gemini is on another account: .*Google account 1, not account 0/);
    expect(held.attentionHold?.sessions).toEqual([{ session: 'gemini', kind: 'wrong_account' }]);
    expect(inserts(s, GEM)).toBe(0);
    const turn = (await s.engine.view(id)).turns.find((t) => t.session === 'gemini')!;
    expect(turn).toMatchObject({ state: 'blocked', blockKind: 'conversation' });

    // Still on the other account: resume refuses.
    expect((await s.engine.resume(id)).blockedReason).toMatch(/Still needs attention: Gemini: .*account 1/);
    delete s.world.conv(GEM).redirectTo;
    await s.engine.resume(id);
    await until(s, id, () => nexts(s) === 2);
    expect(s.world.submissions(GEM)).toHaveLength(1);
  });

  it('signed out while researching: the sent prompt is never retyped; its reply is read after the owner resumes', async () => {
    const s = setup({ userUrls: true, slow: { perplexity: 8 } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, () => s.world.submissions(PPLX).length === 1);
    s.world.conv(PPLX).blocker = signedOut;
    const held = await until(s, p0.id, (x) => x.status !== 'running');
    expect(held.blockedReason).toMatch(/Perplexity is signed out/);
    const turn = (await s.engine.view(p0.id)).turns.find((t) => t.session === 'perplexity')!;
    expect(turn).toMatchObject({ state: 'blocked', blockKind: 'auth' });
    delete s.world.conv(PPLX).blocker;
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => nexts(s) === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
  });

  it('an interrupted send whose page then shows a sign-in becomes uncertain and is never retyped by resume', async () => {
    const { s, id } = await waitingForAssignments();
    // The worker stopped between the write-ahead and the outcome, then the page signed out.
    await until(s, id, (x) => x.phase === 'researching');
    const v = await s.engine.view(id);
    const turn = v.turns.find((t) => t.session === 'perplexity')!;
    const { submittedAt: _sent, ...rest } = turn;
    await s.repo.putTurn({ ...rest, state: 'submitting' });
    s.world.conv(PPLX).blocker = signedOut;
    await until(s, id, async () => (await s.repo.getTurn(turn.id))!.state === 'uncertain');
    delete s.world.conv(PPLX).blocker;
    const before = s.world.submissions(PPLX).length;
    await s.engine.resume(id).catch(() => undefined);
    await s.run(id, 6);
    expect(s.world.submissions(PPLX)).toHaveLength(before);
    expect((await s.repo.getTurn(turn.id))!.state).toBe('uncertain');
  });

  it('the coordinator signed out before "Next": nothing is typed, resume re-checks it first', async () => {
    const s = setup({ userUrls: true, autoContinue: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    s.world.conv(COORD).blocker = signedOut;
    const held = await until(s, p0.id, (x) => x.status !== 'running');
    expect(held.attentionHold?.sessions).toEqual([{ session: 'coordinator', kind: 'signed_out' }]);
    expect(nexts(s)).toBe(1);
    expect((await s.engine.resume(p0.id)).blockedReason).toMatch(/Still needs attention: ChatGPT/);
    expect(nexts(s)).toBe(1);
    delete s.world.conv(COORD).blocker;
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => nexts(s) === 2);
  });
});

describe('session tab state noticed between steps (#117 → #66)', () => {
  it('a coordinator tab that navigates away holds the running loop through the session tab service', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const tabs = new FakeTabs();
    const noticed: Promise<unknown>[] = [];
    const observedTabs: { tabId: number; url: string }[] = [];
    const svc = new SessionTabService({
      tabs: tabs.port(),
      waitForLoad: async (tid) => ({ url: tabs.tabs.get(tid) ?? '' }),
      isAllowed: async () => true,
      store: new MemoryArea(),
      listProjects: async () => loopSessionTabProjects(await s.repo.listProjects()),
      onAttention: (projectId, sessionId, attention, observed) => {
        if (observed) observedTabs.push(observed);
        noticed.push(s.engine.sessionNeedsAttention(projectId, sessionId, attention, observed));
      },
      now: () => 1,
    });
    await svc.open({ kind: 'project', projectId: p0.id });
    const coordTab = (await svc.status(p0.id)).find((x) => x.sessionId === 'coordinator')!.tabId!;
    await svc.onTabNavigated(coordTab, 'https://chatgpt.com/auth/login');
    expect(noticed).toHaveLength(1);
    expect(observedTabs).toEqual([{ tabId: coordTab, url: 'https://chatgpt.com/auth/login' }]);
    await Promise.all(noticed);
    const p = await s.engine.view(p0.id);
    expect(p.project.status).toBe('awaiting_user');
    expect(p.project.blockedReason).toMatch(/ChatGPT is signed out \(noticed in its tab\)/);
    // Coming back to the conversation does not call again; the owner resumes, which re-checks the page.
    await svc.onTabNavigated(coordTab, COORD);
    expect(noticed).toHaveLength(1);
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => nexts(s) === 2);
  });

  it('ignores sessions the loop does not use and loops that are not running', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    expect((await s.engine.sessionNeedsAttention(p0.id, 'coordinator', 'login')).status).toBe('draft');
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    expect((await s.engine.sessionNeedsAttention(p0.id, 'someone-else', 'login')).status).toBe('running');
    expect((await s.engine.sessionNeedsAttention(p0.id, 'gemini', 'load_failed')).status).toBe('running');
  });
});

describe('researcher pools: optional researchers only warn (#120 semantics)', () => {
  it('an optional researcher signed out mid-wave is set aside without blocking the wave; nothing is typed to it', async () => {
    const s = await pool();
    const optional = s.rp.researchers[3]!;
    const rp = await s.registry.save(updateResearcher(s.rp, optional.id, { required: false }, s.clock.t), s.rp.revision);
    s.rp.researchers.splice(0, 4, ...rp.researchers);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'requesting_next');
    s.convs.get(optional.id)!.blocker = signedOut;
    const p = await s.until((x) => x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);
    expect(p.attentionHold).toBeUndefined();
    expect(s.prompts(optional.id)).toEqual([]);
    const v = await s.engine.view(s.id);
    const a = v.assignments.find((x) => x.v2?.agentId === optional.id)!;
    expect(a.status).toBe('failed');
    expect(a.error).toMatch(/set aside, so the wave does not wait for it\. Nothing was sent\./);
    expect(v.events.some((e) => e.level === 'warning' && e.message.includes(`Optional researcher ${optional.id}`))).toBe(true);
    // Every required researcher delivered.
    expect(v.assignments.filter((x) => x.v2?.required).every((x) => x.status === 'completed')).toBe(true);
  });

  it('a required pool researcher signed out mid-wave holds the loop; an optional one noticed in its tab only warns', async () => {
    const s = await pool();
    const [required, , , optional] = s.rp.researchers;
    const rp = await s.registry.save(updateResearcher(s.rp, optional!.id, { required: false }, s.clock.t), s.rp.revision);
    s.rp.researchers.splice(0, 4, ...rp.researchers);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'requesting_next');
    expect((await s.engine.sessionNeedsAttention(s.id, optional!.id, 'captcha')).status).toBe('running');
    s.convs.get(required!.id)!.blocker = signedOut;
    const held = await s.until((x) => x.status !== 'running');
    expect(held.blockedReason).toMatch(new RegExp(`Researcher ${required!.id} is signed out`));
    expect(held.attentionHold?.sessions).toEqual([{ session: required!.provider, researcherId: required!.id, kind: 'signed_out' }]);
    expect(s.prompts(required!.id)).toEqual([]);
    delete s.convs.get(required!.id)!.blocker;
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.prompts(required!.id)).toHaveLength(1);
  });
});

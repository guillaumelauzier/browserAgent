/**
 * #157 completion detection in research loops: a loop held only by a
 * human-verification check continues by itself once its bound tab shows the
 * conversation again, without opening a tab or sending anything twice.
 * Everything else keeps waiting for the owner. Synthetic pages only.
 */
import { describe, expect, it } from 'vitest';
import { CHALLENGE_REPEAT_WINDOW_MS } from '../../src/research/loop/sessionAttention';
import type { LoopEngineDeps } from '../../src/research/loop/ResearchLoopEngine';
import { COORD, GEM, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';

const captcha = { kind: 'captcha' as const, message: 'This page shows a synthetic verification check.' };
const login = { kind: 'login' as const, message: 'You are signed out of this synthetic page.' };
type Setup = ReturnType<typeof setup>;
const nexts = (s: Setup) => s.world.userTexts(COORD).filter(isNext).length;
const changes = (s: Setup) => s.world.calls.filter((c) => c.op !== 'peek' && c.op !== 'inspect');

async function heldOn(url: string, blocker: typeof captcha | typeof login = captcha, deps: Partial<LoopEngineDeps> = {}, slow?: { perplexity: number }) {
  const s = setup({ userUrls: true, autoContinue: true, ...(slow && { slow }), deps: { autoResumeChallenges: async () => true, ...deps } });
  const { id } = await s.create();
  await s.engine.initialize(id);
  await until(s, id, (x) => x.phase === (url === COORD ? 'researching' : 'requesting_next'));
  if (slow) await until(s, id, () => s.world.submissions(url).length === 1);
  s.world.conv(url).blocker = blocker;
  const held = await until(s, id, (x) => x.status !== 'running');
  expect(held.attentionHold?.sessions).toHaveLength(1);
  const tabId = [...s.world.tabs].find(([, u]) => u === url)![0];
  const project = async () => (await s.engine.view(id)).project;
  return { s, id, tabId, project };
}

describe('research loop: a completed human-verification check (#157)', () => {
  it('continues by itself once the check is gone, and sends the held prompt exactly once', async () => {
    const { s, id, project } = await heldOn(PPLX);
    const before = changes(s);
    expect(await s.engine.checkChallengeHolds()).toEqual([]);
    expect((await project()).status).toBe('awaiting_user');
    expect(changes(s)).toEqual(before); // Looking opens, types and sends nothing.

    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
    expect((await project()).attentionHold).toBeUndefined();
    await until(s, id, () => nexts(s) === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
    expect(s.world.submissions(GEM)).toHaveLength(1);
  });

  it('a check during research: the reply already asked for is read, never asked for again', async () => {
    const { s, id } = await heldOn(PPLX, captcha, {}, { perplexity: 8 });
    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
    await until(s, id, () => nexts(s) === 2);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
  });

  it('works for the coordinator, and after the owner pressed Resume too early', async () => {
    const { s, id } = await heldOn(COORD);
    expect((await s.engine.resume(id)).blockedReason).toMatch(/^Still needs attention/);
    delete s.world.conv(COORD).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
    await until(s, id, () => nexts(s) === 2);
  });

  it('the coordinator, without an early Resume', async () => {
    const { s, id } = await heldOn(COORD);
    delete s.world.conv(COORD).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
  });

  it('a finished page load looks only at the loop held on that tab', async () => {
    const { s, id, tabId } = await heldOn(PPLX);
    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds(tabId + 1000)).toEqual([]);
    expect(await s.engine.checkChallengeHolds(tabId)).toEqual([id]);
  });

  it('survives a worker restart: the stored hold is checked by a new engine', async () => {
    const { s, id } = await heldOn(PPLX);
    delete s.world.conv(PPLX).blocker;
    const next = setup({ userUrls: true, repo: s.repo, deps: { chat: s.world, now: s.clock.now, autoResumeChallenges: async () => true } });
    expect(await next.engine.checkChallengeHolds()).toEqual([id]);
  });

  it('with "Continue by itself" off, it waits for the owner', async () => {
    const { s, id, project } = await heldOn(PPLX, captcha, { autoResumeChallenges: async () => false });
    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([]);
    expect((await project()).attentionHold).toBeDefined();
    expect((await s.engine.resume(id)).status).toBe('running');
  });

  it('a check that comes back within ten minutes waits for the owner; later it may continue again', async () => {
    const { s, id, project } = await heldOn(PPLX, captcha, {}, { perplexity: 40 });
    const again = async () => {
      s.world.conv(PPLX).blocker = captcha;
      await until(s, id, (x) => x.status !== 'running');
      delete s.world.conv(PPLX).blocker;
    };
    delete s.world.conv(PPLX).blocker;
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
    await again();
    expect((await project()).attentionHold?.sessions).toEqual([{ session: 'perplexity', kind: 'captcha', repeated: true }]);
    expect(await s.engine.checkChallengeHolds()).toEqual([]);
    await s.engine.resume(id);
    s.clock.tick(CHALLENGE_REPEAT_WINDOW_MS);
    await again();
    expect((await project()).attentionHold?.sessions).toEqual([{ session: 'perplexity', kind: 'captcha' }]);
    expect(await s.engine.checkChallengeHolds()).toEqual([id]);
  });

  it('never continues a sign-in hold, a loop the owner paused, or a stopped loop', async () => {
    const signIn = await heldOn(PPLX, login);
    delete signIn.s.world.conv(PPLX).blocker;
    expect(await signIn.s.engine.checkChallengeHolds()).toEqual([]);
    expect((await signIn.project()).status).toBe('awaiting_user');

    for (const act of ['pause', 'stop'] as const) {
      const h = await heldOn(PPLX);
      await h.s.engine[act](h.id);
      delete h.s.world.conv(PPLX).blocker;
      expect(await h.s.engine.checkChallengeHolds()).toEqual([]);
      expect((await h.project()).status).toBe(act === 'pause' ? 'paused' : 'stopped');
    }
  });

  it('waits when another message needs the owner, or another problem replaced the reason', async () => {
    const h = await heldOn(PPLX);
    delete h.s.world.conv(PPLX).blocker;
    const other = (await h.s.engine.view(h.id)).turns.find((t) => t.session === 'gemini')!;
    const done = (await h.s.repo.getAssignment(other.assignmentId!))!;
    await h.s.repo.putAssignment({ ...done, status: 'manual_intervention' });
    await h.s.repo.putTurn({ ...other, state: 'uncertain' });
    expect(await h.s.engine.checkChallengeHolds()).toEqual([]);
    await h.s.repo.putAssignment(done);
    await h.s.repo.putTurn({ ...(await h.s.repo.getTurn(other.id))!, state: other.state });
    const p = await h.project();
    await h.s.repo.putProject({ ...p, blockedReason: 'A synthetic later problem.' });
    expect(await h.s.engine.checkChallengeHolds()).toEqual([]);
    await h.s.repo.putProject(p);
    expect(await h.s.engine.checkChallengeHolds()).toEqual([h.id]);
  });

  it('a closed tab or a page elsewhere is not taken as completed, and no tab is opened', async () => {
    const { s, tabId } = await heldOn(PPLX);
    delete s.world.conv(PPLX).blocker;
    const url = s.world.tabs.get(tabId)!;
    const before = changes(s);
    s.world.conv(PPLX).redirectTo = 'https://www.perplexity.ai/';
    expect(await s.engine.checkChallengeHolds()).toEqual([]);
    delete s.world.conv(PPLX).redirectTo;
    s.world.tabs.delete(tabId);
    expect(await s.engine.checkChallengeHolds()).toEqual([]);
    expect(changes(s)).toEqual(before);
    expect([...s.world.tabs.values()]).not.toContain(url);
  });
});

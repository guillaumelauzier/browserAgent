import { describe, expect, it, vi } from 'vitest';
import { canFocusHumanAttention } from '../../src/research/loop/sessionAttention';
import { exactLoops, promptOf, waveReply } from './exactHarness';

describe('research human verification across projects', () => {
  it.each(['captcha', 'login'] as const)('holds only the affected project on %s, focuses its own tab and resumes without resending', async (kind) => {
    const h = await exactLoops(['Held fixture', 'Healthy fixture'], { waves: 1, reply: (_project, wave) => waveReply(wave) });
    const [held, healthy] = h.projects;
    const researcher = held!.rp.researchers[0]!;
    const url = researcher.conversationUrl!;
    const conversation = held!.convs.get(researcher.id)!;
    const focus = vi.fn(async () => undefined);
    h.deps.focusAttention = focus;
    await h.engine.start(held!.id);
    await h.engine.start(healthy!.id);
    await h.untilAll(() => h.world.userTexts(url).length === 1);
    const tabId = [...h.world.tabs].find(([, current]) => current === url)![0];
    const heldUrls = new Set([held!.coord, ...held!.rp.researchers.map((r) => r.conversationUrl)]);
    const heldWrites = () => h.world.calls.filter((c) => heldUrls.has(c.url) && ['insert', 'submit', 'confirm'].includes(c.op));
    const beforeHold = heldWrites();
    conversation.blocker = { kind, message: 'Owner assistance is required on this synthetic page.' };

    await h.untilAll(async () => !!(await h.engine.view(held!.id)).project.attentionHold);
    expect(focus.mock.calls).toEqual([[{ tabId, url }]]);
    expect(heldWrites()).toEqual(beforeHold);
    const blocked = await h.engine.resume(held!.id);
    expect(blocked.attentionHold?.sessions).toEqual([
      { session: researcher.provider, researcherId: researcher.id, kind: kind === 'login' ? 'signed_out' : 'captcha' },
    ]);
    await h.untilAll(async () => healthy!.rp.researchers.every((r) => h.world.userTexts(r.conversationUrl!).length === 1));
    expect(heldWrites()).toEqual(beforeHold);

    delete conversation.blocker;
    await h.stepAll();
    expect((await h.engine.view(held!.id)).project.attentionHold).toBeDefined();
    await h.engine.resume(held!.id);
    await h.untilAll(async () => held!.rp.researchers.every((r) => h.world.userTexts(r.conversationUrl!).length === 1));
    expect((await h.engine.view(held!.id)).project.attentionHold).toBeUndefined();
    expect(h.world.userTexts(url)).toEqual([promptOf(1, 0)]);
    expect(h.world.calls.filter((c) => c.url === url && c.op === 'submit')).toHaveLength(1);
  });

  it('limits redirect focus to the bound provider and recognized human-attention addresses', () => {
    const gemini = 'https://gemini.google.com/u/0/app/fixture-thread';
    const chatgpt = 'https://chatgpt.com/c/fixture-thread';
    expect(canFocusHumanAttention(chatgpt, chatgpt, 'captcha')).toBe(true);
    expect(canFocusHumanAttention(chatgpt, 'https://chatgpt.com/challenge', 'captcha')).toBe(true);
    expect(canFocusHumanAttention(gemini, 'https://accounts.google.com/signin', 'signed_out')).toBe(true);
    expect(canFocusHumanAttention(chatgpt, 'https://accounts.google.com/signin', 'signed_out')).toBe(false);
    expect(canFocusHumanAttention(chatgpt, 'https://unrelated.example.test/login', 'signed_out')).toBe(false);
    expect(canFocusHumanAttention(chatgpt, 'https://chatgpt.com/c/other-fixture-thread', 'captcha')).toBe(false);
    expect(canFocusHumanAttention(chatgpt, chatgpt, 'wrong_account')).toBe(false);
  });
});

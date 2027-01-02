/**
 * Automatic coordinator replacement after one owner approval (#31, owner
 * decision 2026-12-19), through the engine path: the approval is bound to one
 * loop and one rollover and never reused; nothing happens without it. After
 * it, `LoopRollover.advance` opens ChatGPT's new chat, checks it, types the
 * handoff once, captures the address ChatGPT gives it, reads the
 * confirmation and activates by compare-and-set. Every failure rolls back (or
 * holds an unclear send for the owner), and a restart at every recorded step
 * leaves exactly one active coordinator, no second handoff and no premature
 * "Next". Synthetic only: fake chat pages, no network.
 */
import { describe, expect, it } from 'vitest';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { validateProject, type RegistryProject } from '../../src/research/orchestration/registry';
import type { RegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager, composeHandoff, type RolloverIntent } from '../../src/research/orchestration/rollover';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { chatgptUrl } from '../orchestrationFixtures';
import { NewChatBrowser, readyFor, type NewChatOptions } from './autoRolloverFakes';
import type { Scripted } from './loopFakes';
import { COORD } from './loopFakes';
import { setup, until } from './loopHarness';
import { pool } from './poolHarness';

const NEW = chatgptUrl('auto-coord-2');
const TIMING = { pollMs: 1_000, quietMs: 1_000, replyTimeoutMs: 60_000 };

async function linked(o: Partial<NewChatOptions> = {}) {
  const s = await pool({ waves: 2 });
  await s.engine.linkRegistry(s.id, s.rp.id);
  /** The successor answers the handoff with the confirmation it asks for, then like a coordinator. */
  const respond = (text: string): Scripted | undefined => (text.includes('coordinator handoff') ? { text: readyFor(text), polls: 2 } : s.coordinatorScript(text));
  const browser = new NewChatBrowser(s.world, s.clock, { assign: NEW, respond, ...o });
  const scheduled: number[] = [];
  const manager = (registry: RegistryStore = s.registry) => new RolloverManager({ intents: s.intents, registry, now: s.clock.now });
  /** A fresh flow over the same durable stores (as after a worker restart). */
  const flow = (registry: RegistryStore = s.registry) =>
    new LoopRollover({ engine: s.engine, repo: s.repo, registry, manager: manager(registry), intents: s.intents, now: s.clock.now, chat: browser, autoTiming: TIMING, schedule: (ms) => void scheduled.push(ms) });
  const intent = async (): Promise<RolloverIntent> => (await s.intents.list()).at(-1)!;
  const typed = () => [...s.world.convs.values()].reduce((n, c) => n + c.messages.filter((m) => m.role === 'user').length, 0);
  const oneActive = async (): Promise<RegistryProject> => {
    const rp = (await s.registry.get(s.rp.id))!;
    expect(validateProject(rp)).toEqual([]);
    expect([rp.coordinator.active, ...rp.coordinator.archived].filter((g) => g.state === 'active')).toHaveLength(1);
    expect(rp.researchers).toEqual(s.rp.researchers);
    return rp;
  };
  /** Advances the automatic flow until it has nothing more to do (each call one recorded step). */
  const run = async (f = flow(), max = 120) => {
    for (let k = 0; k < max; k++) {
      s.clock.tick(1_000);
      if ((await f.advance(s.id)) === undefined) return;
    }
    throw new Error(`automatic replacement still running at ${(await intent()).auto?.step}`);
  };
  return { s, browser, flow, manager, intent, typed, oneActive, run, scheduled };
}

/** Wave 1 done and "Next" requested; then a rollover the owner has not approved yet. */
async function betweenWaves(o: Partial<NewChatOptions> = {}) {
  const t = await linked(o);
  await t.s.engine.start(t.s.id);
  await t.s.until((x) => x.phase === 'ready');
  const v = await t.flow().start(t.s.id);
  const p = await t.s.engine.requestNext(t.s.id);
  expect(p.blockedReason).toMatch(/rollover is in progress/);
  return { ...t, before: t.typed(), rolloverId: v.current!.id };
}

/** Approved, as the card does it (bound to the rollover shown). */
async function approved(o: Partial<NewChatOptions> = {}) {
  const t = await betweenWaves(o);
  const v = await t.flow().approveAuto(t.s.id, { rolloverId: t.rolloverId });
  expect(v.current?.auto).toMatchObject({ step: 'approved', sendAttempts: 0 });
  return t;
}

/** Rolled back, old coordinator active and dispatch free, nothing typed into the old coordinator, the manual path open. */
async function rolledBack(t: Awaited<ReturnType<typeof approved>>, error: RegExp) {
  const v = await t.flow().status(t.s.id);
  expect(v.current).toBeUndefined();
  expect(v.last).toMatchObject({ state: 'rolled_back', error: expect.stringMatching(error), auto: { step: 'done' } });
  expect(v.startProblem).toBeUndefined();
  const rp = await t.oneActive();
  expect(rp.coordinator.active).toMatchObject({ generation: 1, conversationUrl: t.s.coord });
  expect((await t.s.repo.getProject(t.s.id))!.config.coordinatorUrl).toBe(t.s.coord);
  expect(await t.s.rollover.isFrozen(t.s.rp.id)).toBe(false);
}

describe('automatic coordinator replacement after one approval (#31)', () => {
  it('full path: opens the new chat, types the handoff once, captures the address ChatGPT gave it, confirms and activates; the held "Next" goes to the new coordinator once', async () => {
    const t = await approved();
    const { s, browser } = t;
    // Approval alone typed nothing.
    expect(t.typed()).toBe(t.before);
    expect(t.scheduled).toContain(0);
    await t.run();
    // Same ChatGPT origin, new-chat page, background tab.
    expect(browser.opened).toEqual(['https://chatgpt.com/']);
    const i = await t.intent();
    expect(i).toMatchObject({ state: 'activated', newUrl: NEW, auto: { step: 'done', sendAttempts: 1 } });
    // ROL-003: the successor URL is the address the page showed, never invented.
    const rp = await t.oneActive();
    expect(rp.coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW });
    expect(rp.coordinator.archived).toEqual([expect.objectContaining({ generation: 1, conversationUrl: s.coord, state: 'archived' })]);
    expect(browser.handoffs()).toHaveLength(1);
    expect(browser.handoffs()[0]).toBe(i.handoff!.text);
    expect(s.world.userTexts(NEW)).toHaveLength(1);
    expect(s.world.userTexts(s.coord).filter((x) => x.includes('bia nonce'))).toHaveLength(1);
    const p = (await s.repo.getProject(s.id))!;
    expect(p.config.coordinatorUrl).toBe(NEW);
    expect(p.orchestration?.briefedGeneration).toBe(2);
    // The successor URL is never in the side-panel view or the timeline.
    expect(JSON.stringify(await t.flow().status(s.id))).not.toContain('auto-coord-2');
    const events = JSON.stringify((await s.engine.view(s.id)).events);
    expect(events).toMatch(/approved the automatic replacement/);
    expect(events).toMatch(/Coordinator generation 2 is active/);
    expect(events).not.toContain('auto-coord-2');

    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect((await s.repo.detail(s.id))!.rounds.map((r) => r.wave?.waveId)).toEqual(['W-001', 'W-002']);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(2);
  });

  it('does nothing without an approval: context exhaustion only proposes, and a manual rollover is never driven', async () => {
    const t = await linked();
    const { s, browser } = t;
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    s.world.conv(s.coord).blocker = { kind: 'error', message: 'This conversation is too long. Please start a new chat to continue.' };
    const p = await s.engine.requestNext(s.id);
    expect(p.blockedReason).toMatch(/Replace automatically/);
    expect((await t.flow().status(s.id)).autoAvailable).toBe(true);
    await t.flow().advanceAll();
    expect(await s.intents.list()).toEqual([]);
    // A manual rollover: advance has nothing to do.
    await t.flow().start(s.id);
    expect(await t.flow().advance(s.id)).toBeUndefined();
    await t.flow().advanceAll();
    expect(browser.opened).toEqual([]);
    expect((await t.intent()).auto).toBeUndefined();
  });

  it('the approval is bound to this loop and this rollover, and never reused', async () => {
    const t = await betweenWaves();
    const { s } = t;
    // A stale card (no rollover shown, or another one) is refused.
    await expect(t.flow().approveAuto(s.id, {})).rejects.toThrow(/changed since you looked/);
    await expect(t.flow().approveAuto(s.id, { rolloverId: 'rollover:prj-pool:1:other' })).rejects.toThrow(/changed since you looked/);
    await t.flow().approveAuto(s.id, { rolloverId: t.rolloverId });
    await expect(t.flow().approveAuto(s.id, { rolloverId: t.rolloverId })).rejects.toThrow(/already approved once/);
    // Another loop's rollover is not covered.
    const other = await pool({ tag: 'other', shared: s.shared });
    expect((await t.flow().status(other.id)).current).toBeUndefined();
    await t.run();
    expect((await t.intent()).state).toBe('activated');
    // The finished rollover's approval cannot start anything again.
    await expect(t.flow().approveAuto(s.id, { rolloverId: t.rolloverId })).rejects.toThrow(/has ended/);
    // A later manual rollover is not automatic: it needs its own approval.
    const v = await t.flow().start(s.id);
    expect(v.current?.auto).toBeUndefined();
    expect(await t.flow().advance(s.id)).toBeUndefined();
    expect(t.browser.opened).toHaveLength(1);
  });

  it('"Replace automatically" with no rollover in progress starts one for this approval (context exhaustion trigger)', async () => {
    const t = await linked();
    const { s } = t;
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready');
    s.world.conv(s.coord).blocker = { kind: 'error', message: 'This conversation is too long. Please start a new chat to continue.' };
    await s.engine.requestNext(s.id);
    const v = await t.flow().approveAuto(s.id, {});
    expect(v.current).toMatchObject({ state: 'requested', trigger: 'context_exhausted', auto: { step: 'approved' } });
    await t.run();
    expect((await t.oneActive()).coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW });
    expect((await s.repo.getProject(s.id))!.orchestration?.rolloverProposal).toBeUndefined();
  });

  const pageProblems: [string, Partial<NewChatOptions>, RegExp][] = [
    ['not signed in (sign-in page)', { blocker: { kind: 'login', message: 'Log in' } }, /not signed in/],
    ['a CAPTCHA', { blocker: { kind: 'captcha', message: 'Verify you are human' } }, /human-verification/],
    ['a redirect to another site', { landAt: 'https://auth.example.test/login' }, /another site/],
    ['a chat that is not empty', { notEmpty: true }, /not empty/],
    ['the tab cannot be opened', { openFails: true }, /could not be opened/],
  ];
  it.each(pageProblems)('session check fails (%s): rolls back before typing anything', async (_n, o, error) => {
    const t = await approved(o);
    await t.run();
    await rolledBack(t, error);
    expect(t.browser.handoffs()).toEqual([]);
    expect(t.typed()).toBe(t.before);
  });

  it('a handoff definitively not sent is typed once more; twice not sent rolls back', async () => {
    const once = await approved({ failTyping: 1 });
    await once.run();
    expect((await once.intent())).toMatchObject({ state: 'activated', auto: { sendAttempts: 2 } });
    expect(once.browser.handoffs()).toHaveLength(1);

    const disabled = await approved({ sendDisabled: 1 });
    await disabled.run();
    expect((await disabled.intent()).state).toBe('activated');
    expect(disabled.browser.handoffs()).toHaveLength(1);

    const twice = await approved({ failTyping: 2 });
    await twice.run();
    await rolledBack(twice, /could not be sent/);
    expect(twice.browser.handoffs()).toEqual([]);
    const ongoingFailure = await approved({ failTyping: 8 });
    await ongoingFailure.run();
    await rolledBack(ongoingFailure, /could not be sent/);
    expect((await ongoingFailure.intent()).auto?.sendAttempts).toBe(2);
    expect(ongoingFailure.s.world.calls.filter(c => c.op === 'insert' && c.text?.includes('coordinator handoff'))).toHaveLength(2);
    expect(twice.typed()).toBe(twice.before);
  });

  it('an unclear send is never retyped: it is held for the owner, who can cancel', async () => {
    const t = await approved({ unclear: true });
    await t.run();
    const i = await t.intent();
    expect(i.state).toBe('requested');
    expect(i.auto).toMatchObject({ step: 'held', sendAttempts: 1, stopped: expect.stringMatching(/never typed again/) });
    expect(t.s.world.submissions().filter((c) => c.text?.includes('coordinator handoff'))).toHaveLength(1);
    expect(await t.flow().advance(t.s.id)).toBeUndefined();
    // Still frozen until the owner decides; the old coordinator stays active.
    expect(await t.s.rollover.isFrozen(t.s.rp.id)).toBe(true);
    expect((await t.oneActive()).coordinator.active.generation).toBe(1);
    const v = await t.flow().cancel(t.s.id);
    expect(v.last).toMatchObject({ state: 'rolled_back', auto: { step: 'done' } });
    expect(t.s.world.submissions().filter((c) => c.text?.includes('coordinator handoff'))).toHaveLength(1);
  });

  it('an unclear send whose handoff does show in the new chat continues automatically', async () => {
    const t = await approved();
    // The page shows the message only after the submit returned unclear.
    const submit = t.browser.submit.bind(t.browser);
    t.browser.submit = async (tabId, platform, expected) => {
      const r = await submit(tabId, platform, expected);
      return { ...r, sent: 'unclear' as never };
    };
    t.browser.inspect = (() => {
      const inspect = NewChatBrowser.prototype.inspect.bind(t.browser);
      let hide = 1;
      return async (tabId: number, platform: 'chatgpt' | 'perplexity' | 'gemini') => {
        const ins = await inspect(tabId, platform);
        if (ins.markers.length && hide-- > 0) return { ...ins, markers: [] };
        return ins;
      };
    })();
    await t.run();
    expect((await t.intent())).toMatchObject({ state: 'activated', auto: { step: 'done', sendAttempts: 1 } });
    expect(t.browser.handoffs()).toHaveLength(1);
  });

  it('a confirmation naming another project rolls back at once', async () => {
    const t = await approved();
    t.browser.o.respond = (text) => ({ text: readyFor(text, { project_id: 'prj-someone-else' }), polls: 2 });
    await t.run();
    await rolledBack(t, /different project/);
    expect((await t.intent()).verifyAttempts).toBe(0);
    expect(t.browser.handoffs()).toHaveLength(1);
  });

  it('a bad confirmation counts as an attempt, nothing is typed, and no valid one before the deadline rolls back', async () => {
    const t = await approved();
    t.browser.o.respond = (text) => ({ text: readyFor(text, { nonce: 'n-wrong0000000' }), polls: 2 });
    await t.run();
    await rolledBack(t, /No valid confirmation/);
    expect((await t.intent()).verifyAttempts).toBe(1);
    expect(t.browser.handoffs()).toHaveLength(1);
    expect(t.s.world.userTexts(NEW)).toHaveLength(1);
  });

  it('no conversation address from ChatGPT before the deadline rolls back', async () => {
    const t = await approved({ noAddress: true });
    await t.run();
    await rolledBack(t, /did not give the new chat a conversation address/);
    expect((await t.intent()).newUrl).toBeUndefined();
  });

  it('an address already used by another project is refused and rolls back', async () => {
    const t = await linked();
    const other = await pool({ tag: 'other2', shared: t.s.shared });
    t.browser.o.assign = other.coord;
    // Same setup as betweenWaves, on this harness.
    await t.s.engine.start(t.s.id);
    await t.s.until((x) => x.phase === 'ready');
    await t.flow().approveAuto(t.s.id, {});
    t.s.world.convs.delete('c:fixture-other2-coord-1');
    await t.run();
    const v = await t.flow().status(t.s.id);
    expect(v.last).toMatchObject({ state: 'rolled_back', error: expect.stringMatching(/another project/) });
    expect((await t.oneActive()).coordinator.active.conversationUrl).toBe(t.s.coord);
  });

  it('a lost compare-and-set rolls back and keeps the other writer\'s change', async () => {
    const t = await approved();
    const { s } = t;
    let raced = false;
    const racing: RegistryStore = {
      get: (id) => s.registry.get(id),
      list: () => s.registry.list(),
      delete: (id, rev) => s.registry.delete(id, rev),
      save: async (next, rev) => {
        if (!raced && next.coordinator.active.generation === 2) {
          raced = true;
          const cur = (await s.registry.get(next.id))!;
          await s.registry.save({ ...cur, name: 'Renamed elsewhere' }, cur.revision);
        }
        return s.registry.save(next, rev);
      },
    };
    await t.run(t.flow(racing));
    expect(raced).toBe(true);
    await rolledBack(t, /changed elsewhere/);
    expect((await t.oneActive()).name).toBe('Renamed elsewhere');
  });

  it('manual steps are refused while the extension is acting, and allowed once it holds', async () => {
    const t = await approved();
    await t.flow().advance(t.s.id); // opening → opened
    await expect(t.flow().capture(t.s.id, NEW)).rejects.toThrow(/Automatic replacement is running/);
    await expect(t.flow().confirm(t.s.id, 'x')).rejects.toThrow(/Automatic replacement is running/);
    // Cancel always works.
    expect((await t.flow().cancel(t.s.id)).last).toMatchObject({ state: 'rolled_back', auto: { step: 'done', stopped: 'Cancelled by the owner.' } });
    expect(await t.flow().advance(t.s.id)).toBeUndefined();
    expect(t.browser.handoffs()).toEqual([]);
  });

  /** After k recorded steps the worker restarts: new engine, new flow, recover(), then the flow continues. */
  it.each(Array.from({ length: 9 }, (_, k) => [k]))('restart after %i automatic step(s): one active coordinator, one handoff, no premature "Next"', async (k) => {
    const t = await approved();
    const { s } = t;
    for (let n = 0; n < k; n++) {
      s.clock.tick(1_000);
      if ((await t.flow().advance(s.id)) === undefined) break;
    }
    s.restart();
    await t.flow().recover();
    await s.engine.recover();
    const rp = await t.oneActive();
    expect((await s.repo.getProject(s.id))!.config.coordinatorUrl).toBe(rp.coordinator.active.conversationUrl);
    // Nothing but the handoff (at most once) was typed; "Next" is still held unless the new generation was adopted.
    expect(t.typed() - t.before).toBe(t.browser.handoffs().length);
    expect(t.browser.handoffs().length).toBeLessThanOrEqual(1);
    if (rp.coordinator.active.generation === 1) {
      expect((await s.engine.resume(s.id)).blockedReason).toMatch(/rollover is in progress/);
      expect(t.typed() - t.before).toBe(t.browser.handoffs().length);
    }
    await t.run();
    expect((await t.intent()).state).toBe('activated');
    expect(t.browser.handoffs()).toHaveLength(1);
    expect((await t.oneActive()).coordinator.active).toMatchObject({ generation: 2, conversationUrl: NEW });
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.world.userTexts(NEW).filter((x) => x.startsWith('Next'))).toHaveLength(1);
    expect(s.world.userTexts(s.coord).filter((x) => x.includes('bia nonce'))).toHaveLength(1);
  });

  it('restart while the handoff was being sent: never retyped; continues if the new chat shows it, holds if not', async () => {
    // Sent before the crash: found by its marker, captured and confirmed.
    const sent = await approved();
    const m = sent.manager();
    while ((await sent.intent()).auto?.step !== 'checked') await sent.flow().advance(sent.s.id);
    let i = await sent.intent();
    // The worker typed and sent the handoff, then died before recording it.
    const text = composeHandoff(i.auto!.master!, i);
    await sent.browser.insert(i.auto!.tabId!, 'chatgpt', text);
    await sent.browser.submit(i.auto!.tabId!, 'chatgpt', text);
    await m.setAuto(i.id, { ...i.auto!, step: 'sending', sendAttempts: 1 });
    sent.s.restart();
    await sent.flow().recover();
    await sent.run();
    i = await sent.intent();
    expect(i).toMatchObject({ state: 'activated', auto: { step: 'done', sendAttempts: 1 } });
    expect(sent.browser.handoffs()).toHaveLength(1);

    // Not sent before the crash: not found, never typed, held for the owner.
    const lost = await approved();
    while ((await lost.intent()).auto?.step !== 'checked') await lost.flow().advance(lost.s.id);
    const j = await lost.intent();
    await lost.manager().setAuto(j.id, { ...j.auto!, step: 'sending', sendAttempts: 1 });
    lost.s.restart();
    await lost.flow().recover();
    await lost.run();
    expect((await lost.intent()).auto).toMatchObject({ step: 'held', stopped: expect.stringMatching(/restarted while sending/) });
    expect(lost.browser.handoffs()).toEqual([]);
    expect((await lost.oneActive()).coordinator.active.generation).toBe(1);
  });

  it('does not activate a valid-looking confirmation after the successor handoff was edited', async () => {
    const t = await approved();
    for (let step = 0; step < 12 && (await t.intent()).auto?.step !== 'captured'; step++) await t.flow().advance(t.s.id);
    expect((await t.intent()).auto?.step).toBe('captured');
    const conversation = t.s.world.conv(NEW);
    const handoff = conversation.messages.find(m => m.role === 'user')!;
    handoff.text += '\nOwner edit after Send';
    t.s.restart();
    await t.flow().recover();
    await t.run();
    await rolledBack(t, /No valid confirmation/);
    expect(t.browser.handoffs()).toHaveLength(1);
  });

  it('without a browser the flow offers no automatic replacement', async () => {
    const t = await betweenWaves();
    const plain = new LoopRollover({ engine: t.s.engine, repo: t.s.repo, registry: t.s.registry, manager: t.manager(), intents: t.s.intents, now: t.s.clock.now });
    expect((await plain.status(t.s.id)).autoAvailable).toBeUndefined();
    await expect(plain.approveAuto(t.s.id, { rolloverId: t.rolloverId })).rejects.toThrow(/not available/);
  });
});

describe('automatic coordinator replacement of an unlinked loop (#31)', () => {
  it('replaces the loop\'s own coordinator after one approval; generation 2 is recorded on the loop and adopted', async () => {
    const s = setup({ userUrls: true, autoContinue: false });
    const registry = new MemoryRegistryStore();
    const intents = new MemoryRolloverStore();
    const browser = new NewChatBrowser(s.world, s.clock, {
      assign: NEW,
      respond: (text, conv) => {
        if (text.includes('coordinator handoff')) {
          conv.projectId = text.match(/"project_id": "([^"]+)"/)?.[1];
          return { text: readyFor(text), polls: 2 };
        }
        const next = s.coordinatorReplies.shift();
        return next === undefined ? undefined : { text: next, polls: 1 };
      },
    });
    const flow = () => new LoopRollover({ engine: s.engine, repo: s.repo, registry, manager: new RolloverManager({ intents, registry, now: s.clock.now }), intents, now: s.clock.now, chat: browser, autoTiming: TIMING });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'ready');
    const v = await flow().approveAuto(p0.id, {});
    expect(v).toMatchObject({ unlinked: true, current: { state: 'requested', auto: { step: 'approved' } } });
    for (let k = 0; k < 60; k++) {
      s.clock.tick(1_000);
      if ((await flow().advance(p0.id)) === undefined) break;
    }
    const p = (await s.repo.getProject(p0.id))!;
    expect(browser.opened).toEqual(['https://chatgpt.com/']);
    expect(p.coordinatorRollover).toMatchObject({ state: 'activated', newUrl: NEW, auto: { step: 'done' } });
    expect(p).toMatchObject({ coordinatorGeneration: 2, coordinatorAdopted: 2 });
    expect(p.config.coordinatorUrl).toBe(NEW);
    expect(p.coordinatorArchive?.map((g) => g.conversationUrl)).toEqual([COORD]);
    expect(browser.handoffs()).toHaveLength(1);
    expect(browser.handoffs()[0]).toMatch(/do not send a research_config object/);
    expect(await intents.list()).toEqual([]);
  });
});

describe('automatic replacement and the owner stop (#265)', () => {
  it('a stop requested while the handoff is typed: Send is not pressed, and nothing is sent afterwards', async () => {
    const t = await approved();
    const realInsert = t.browser.insert.bind(t.browser);
    let stopping: Promise<unknown> = Promise.resolve();
    t.browser.insert = async (tabId, platform, text) => {
      const out = await realInsert(tabId, platform, text);
      // The owner stops the loop while the handoff is in the box. The flow holds the loop's lock: not awaited here.
      if (text.includes('coordinator handoff')) {
        stopping = t.s.engine.stop(t.s.id);
        await new Promise((r) => setTimeout(r, 0));
      }
      return out;
    };
    const f = t.flow();
    for (let k = 0; k < 20; k++) {
      t.s.clock.tick(1_000);
      await f.advance(t.s.id);
    }
    await stopping;
    expect((await t.s.repo.getProject(t.s.id))!.status).toBe('stopped');
    expect(t.browser.handoffs()).toEqual([]);
    expect((await t.intent()).auto?.step).toBe('checked');
    expect(t.typed()).toBe(t.before);
  });
});

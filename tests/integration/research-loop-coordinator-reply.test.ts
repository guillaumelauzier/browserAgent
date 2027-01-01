/**
 * The engine reads the coordinator's v2 replies through the ChatGPT adapter
 * (#32): bounded size, strict envelope extraction, a reply only to this
 * round's "Next", and pages that are not showing a finished reply handed to
 * the owner. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMING } from '../../src/research/loop/ResearchLoopEngine';
import { MAX_COORDINATOR_REPLY_CHARS, detectCutOffReply } from '../../src/research/orchestration/adapters/chatgpt';
import { COORD, GEM, PPLX, asV2Reply, delegationJson, isNext } from './loopFakes';
import { configJson, setup, until } from './loopHarness';

const nonceOf = (t: string) => t.match(/\[bia nonce (n-[a-z0-9]+)\]/)?.[1];

/** A loop whose first "Next" is answered by `first`; later messages get the default script. */
async function firstReply(first: (incoming: string) => string) {
  const s = setup({ userUrls: true });
  const conv = s.world.conv(COORD);
  const script = conv.respond;
  let used = false;
  conv.respond = (text, c) => {
    if (!used && isNext(text)) {
      used = true;
      return { text: first(text), polls: 1 };
    }
    return script(text, c);
  };
  const p0 = await s.create();
  await s.engine.initialize(p0.id);
  return { s, id: p0.id };
}

describe('coordinator replies read through the ChatGPT adapter (#32)', () => {
  it('an oversized reply is not read: nothing is dispatched and a v2 correction is asked with the same nonce', async () => {
    const { s, id } = await firstReply(() => `${'Background. '.repeat(Math.ceil(MAX_COORDINATOR_REPLY_CHARS / 12) + 10)}\n${delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'P' }, { agent: 'gemini', prompt: 'G' }])}`);
    await until(s, id, async () => (await s.engine.view(id)).turns.some((t) => t.kind === 'correction'));
    const v = await s.engine.view(id);
    const next = v.turns.find((t) => t.kind === 'next')!;
    expect(next.reply!.length).toBeGreaterThan(MAX_COORDINATOR_REPLY_CHARS);
    expect(next.error).toMatch(/longer than 400000 characters; it was not read/);
    expect(v.assignments).toEqual([]);
    expect(s.world.userTexts(PPLX)).toEqual([]);
    const fix = v.turns.find((t) => t.kind === 'correction')!;
    expect(nonceOf(fix.text)).toBe(v.rounds[0]!.protocolV2!.nonce);
    // The tag is near the start, where ChatPage's 500-character view of the message keeps it.
    expect(fix.text.indexOf('[bia nonce')).toBeLessThan(100);
    // The corrected reply is read and dispatched.
    await until(s, id, (p) => p.phase === 'researching');
    expect((await s.engine.view(id)).assignments).toHaveLength(2);
  });

  it('a malformed envelope is rejected without dispatching anything', async () => {
    const { s, id } = await firstReply((incoming) => '```json\n{"type": "research_assignments", "protocol": "bia.assignments/v2", "nonce": "' + nonceOf(incoming) + '", "assignments": [\n```');
    await until(s, id, async () => (await s.engine.view(id)).turns.some((t) => t.kind === 'correction'));
    const v = await s.engine.view(id);
    expect(v.turns.find((t) => t.kind === 'next')!.error).toBeTruthy();
    expect(v.rounds[0]!.state).not.toBe('dispatching');
    expect(v.assignments).toEqual([]);
    expect(s.world.userTexts(PPLX)).toEqual([]);
    expect(s.world.userTexts(GEM)).toEqual([]);
  });

  it('a reply to another message (the owner wrote in the conversation after "Next") is stale and not read', async () => {
    const { s, id } = await firstReply(() => {
      // The owner types something after "Next"; the reply that follows answers that, not "Next".
      s.world.conv(COORD).messages.push({ role: 'user', text: 'Owner note: please also look at lending.' });
      return delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'P' }, { agent: 'gemini', prompt: 'G' }]);
    });
    await until(s, id, (p) => p.status === 'awaiting_user' && !!p.blockedReason?.includes('COORDINATOR_REPLY_UNBOUND'));
    const v = await s.engine.view(id);
    expect(v.turns.find((t) => t.kind === 'next')).toMatchObject({ state: 'blocked', error: expect.stringContaining('COORDINATOR_REPLY_UNBOUND') });
    expect(v.turns.find((t) => t.kind === 'next')?.reply).toBeUndefined();
    expect(v.turns.some((t) => t.kind === 'correction')).toBe(false);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    expect(v.assignments).toEqual([]);
    expect(s.world.userTexts(PPLX)).toEqual([]);
  });

  it('a page showing a usage-limit notice instead of a reply holds the loop for the owner; no correction is typed', async () => {
    const { s, id } = await firstReply(() => "You've reached our limit of messages. Try again in 2 hours.");
    const p = await until(s, id, (x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/not showing a finished reply/);
    expect(p.blockedReason).toMatch(/Usage limit notice/);
    let v = await s.engine.view(id);
    expect(v.turns.some((t) => t.kind === 'correction')).toBe(false);
    expect(v.assignments).toEqual([]);
    const coordinatorMessages = s.world.userTexts(COORD).length;
    await s.run(id, 5);
    expect(s.world.userTexts(COORD)).toHaveLength(coordinatorMessages);
    // The owner waits out the limit and asks again: one correction, then the wave is dispatched.
    await s.engine.retryCoordinator(id);
    await until(s, id, (x) => x.phase === 'researching');
    v = await s.engine.view(id);
    expect(v.turns.filter((t) => t.kind === 'correction')).toHaveLength(1);
    expect(v.assignments).toHaveLength(2);
  });

  it('a valid multi-assignment reply is extracted in full: prompts verbatim, one assignment ID each', async () => {
    const prompts = ['Map **lending** protocols.\n\n- Aave\n- Compound', 'List oracle designs.', 'Summarise audit findings.'];
    const { s, id } = await firstReply(() =>
      delegationJson('DFS-001', 1, [
        { agent: 'perplexity', prompt: prompts[0]!, file: 'DFS-001-Lending' },
        { agent: 'gemini', prompt: prompts[1]!, file: 'DFS-001-Oracles' },
        { agent: 'perplexity', prompt: prompts[2]!, file: 'DFS-001-Audits' },
      ]),
    );
    await until(s, id, (x) => x.phase === 'researching');
    const v = await s.engine.view(id);
    const mine = [...v.assignments].sort((a, b) => a.envelope!.assignmentId.localeCompare(b.envelope!.assignmentId));
    expect(mine.map((a) => [a.envelope!.assignmentId, a.agent, a.expectedFile, a.prompt])).toEqual([
      ['DFS-001-A1', 'perplexity', 'DFS-001-Lending', prompts[0]],
      ['DFS-001-A2', 'gemini', 'DFS-001-Oracles', prompts[1]],
      ['DFS-001-A3', 'perplexity', 'DFS-001-Audits', prompts[2]],
    ]);
    const next = v.turns.find((t) => t.kind === 'next')!;
    expect(next.replyPage).toMatchObject({ url: COORD, state: 'complete' });
    expect(next.replyPage!.lastUserText).toContain(`[bia nonce ${v.rounds[0]!.protocolV2!.nonce}]`);
  });

  it('the briefed first "Next" carries its nonce tag at the start, so a long briefing does not hide it', async () => {
    const s = setup({ userUrls: true, coordinator: [configJson()] });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).some(isNext));
    const first = s.world.userTexts(COORD).find(isNext)!;
    expect(first.length).toBeGreaterThan(500);
    expect(first.startsWith(`[bia nonce ${nonceOf(first)}]\n`)).toBe(true);
    expect(first.endsWith(`Next\n[bia nonce ${nonceOf(first)}]`)).toBe(true);
  });
});

/** A v1-shaped delegation (as the other tests here) and the same reply cut off in the middle of its JSON. */
const fullReply = () => delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'P' }, { agent: 'gemini', prompt: 'G' }]);
const cutReply = (full: string) => full.slice(0, Math.floor(full.length * 0.6));

describe('cut-off coordinator replies (item 25)', () => {
  it('detects open code blocks, open envelopes and the continue control; a closed but malformed block is not cut off', () => {
    const full = fullReply();
    expect(detectCutOffReply({ lastAssistantText: full })).toBeUndefined();
    expect(detectCutOffReply({ lastAssistantText: cutReply(full) })).toMatch(/code block is not closed/);
    // As ChatGPT's rendered text shows it: no fences, the envelope's JSON simply stops.
    const rendered = 'json\nCopy code\n{"type": "research_assignments", "protocol": "bia.assignments/v2", "assignments": [{"assignment_id": "A1", "prompt": "Map the';
    expect(detectCutOffReply({ lastAssistantText: rendered })).toMatch(/ends mid-structure/);
    expect(detectCutOffReply({ lastAssistantText: 'Here is the plan so far.', blocker: { kind: 'error', message: 'Continue generating' } })).toMatch(/Continue generating/);
    expect(detectCutOffReply({ lastAssistantText: 'Partial answer', interrupted: 'Response stopped' })).toMatch(/stopped/);
    // Finished but malformed: the closing fence was written, so it gets the usual correction instead.
    expect(detectCutOffReply({ lastAssistantText: '```json\n{"type": "research_assignments", "assignments": [\n```' })).toBeUndefined();
    expect(detectCutOffReply({ lastAssistantText: 'Prose with a brace { that is never closed.' })).toBeUndefined();
  });

  it('waits a bounded time, then holds for the owner: no correction, nothing parsed or dispatched; resume reads the continued reply', async () => {
    const { s, id } = await firstReply(() => cutReply(fullReply()));
    // The reply settles cut off; within the wait the loop is still running and nothing is decided.
    await until(s, id, async () => (await s.engine.view(id)).turns.find((t) => t.kind === 'next')?.state === 'submitted' && s.world.conv(COORD).messages.at(-1)?.role === 'assistant');
    await s.run(id, 5);
    expect((await s.engine.view(id)).project.status).toBe('running');
    const p = await until(s, id, (x) => x.status === 'awaiting_user', DEFAULT_TIMING.cutOffWaitMs / 1_000 + 20);
    expect(p.blockedReason).toMatch(/reply was cut off\. Ask it to continue in the conversation/);
    expect(p.blockedReason).toMatch(/never presses Continue itself/);
    let v = await s.engine.view(id);
    expect(v.turns.some((t) => t.kind === 'correction')).toBe(false);
    expect(v.assignments).toEqual([]);
    expect(v.turns.find((t) => t.kind === 'next')!.reply).toBeUndefined();
    const sentToCoordinator = s.world.userTexts(COORD).length;
    await s.run(id, 5);
    expect(s.world.userTexts(COORD)).toHaveLength(sentToCoordinator);
    expect(s.world.userTexts(PPLX)).toEqual([]);

    // The owner presses ChatGPT's own "Continue generating": the same reply goes on to the end. Then resume.
    const c = s.world.conv(COORD);
    c.messages.at(-1)!.text = asV2Reply(fullReply(), s.world.userTexts(COORD).find(isNext)!, c);
    expect(c.messages.at(-1)!.text).toContain('bia.assignments/v2');
    c.lastChange = s.clock.now();
    await s.engine.resume(id);
    await until(s, id, (x) => x.phase === 'researching');
    v = await s.engine.view(id);
    expect(v.turns.some((t) => t.kind === 'correction')).toBe(false);
    expect(v.assignments).toHaveLength(2);
    // Nothing more was typed into the coordinator conversation for the cut-off.
    expect(s.world.userTexts(COORD)).toHaveLength(sentToCoordinator);
  });

  it('a reply still cut off after resume is held again, never corrected', async () => {
    const { s, id } = await firstReply(() => cutReply(fullReply()));
    await until(s, id, (x) => x.status === 'awaiting_user', DEFAULT_TIMING.cutOffWaitMs / 1_000 + 40);
    await s.engine.resume(id);
    const p = await until(s, id, (x) => x.status === 'awaiting_user', 10);
    expect(p.blockedReason).toMatch(/cut off/);
    expect((await s.engine.view(id)).turns.some((t) => t.kind === 'correction')).toBe(false);
  });
});

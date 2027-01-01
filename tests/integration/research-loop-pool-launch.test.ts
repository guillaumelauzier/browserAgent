import { AgentError } from '../../src/shared/types/results';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { describe, expect, it, vi } from 'vitest';
import { poolBriefing, isResearchConfig } from '../../src/research/loop/poolLaunch';
import { exactLoop, LABELS, promptOf, waveReply } from './exactHarness';

type Harness = Awaited<ReturnType<typeof exactLoop>>;
async function input(h: Harness, mode: 'prepare' | 'adopt' = 'prepare', waves = 1) {
  const p = (await h.engine.view(h.id)).project;
  return { expectedUpdatedAt: p.updatedAt, registryRevision: h.rp.revision, mode, waves };
}
const proposal = (h: Harness) => ({
  type: 'research_config', project: h.rp.name, drive_folder: h.rp.drive.folderId,
  perplexity_url: h.rp.researchers[0]!.conversationUrl, gemini_url: h.rp.researchers[4]!.conversationUrl,
  workflow_instructions: 'Synthetic proposal instructions must not be forwarded.',
});

describe('reviewed pool launch', () => {
  it('prepares ChatGPT once, keeps all saved settings, dispatches eight verbatim, then Next only after verified deliveries; respects the wave budget', async () => {
    const h = await exactLoop({ waves: 2 });
    const briefing = poolBriefing(h.rp);
    const c = h.world.conv(h.coord);
    c.messages.at(-1)!.text = JSON.stringify(proposal(h));
    const original = c.respond;
    c.respond = (text, conv) => text === briefing ? { text: waveReply(1, h.rp.researchers.map((r) => r.id)), polls: 2 } : original(text, conv);
    expect(isResearchConfig(proposal(h))).toBe(true);
    const before = await h.registry.get(h.rp.id);
    await h.engine.launchPool(h.id, { ...await input(h, 'prepare', 2), proposal: proposal(h) });
    // Launch only records intent, it does not type inside the approval call.
    expect(h.typed()).toEqual([]);
    h.restart();
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 16, 300);
    await h.until((p) => p.status === 'awaiting_user', 100);
    expect(h.submitted()).toEqual([
      { url: h.coord, text: briefing },
      ...h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })),
      { url: h.coord, text: 'Next' },
      ...h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(2, i) })),
    ]);
    expect(await h.registry.get(h.rp.id)).toEqual(before);
    const v = await h.engine.view(h.id);
    expect(v.assignments.every((a) => a.artifact?.method === 'drive_api' && a.exact?.submitVerified)).toBe(true);
    for (const a of v.assignments.filter((a) => a.round === 1)) expect(a.completedAt!).toBeLessThanOrEqual(h.nextAt[0]!);
    expect(h.typed().some((x) => x.text.includes('Synthetic proposal instructions'))).toBe(false);
    for (let i = 0; i < 10; i++) await h.step();
    expect(h.submitted()).toHaveLength(18);
  });

  it('can adopt a finished eight-prompt reply without typing to the coordinator', async () => {
    const h = await exactLoop({ waves: 1 });
    await h.engine.launchPool(h.id, await input(h, 'adopt'));
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 8);
    await h.until((p) => p.status === 'awaiting_user');
    expect(h.submitted()).toHaveLength(8);
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).']);
  });

  for (const labels of [LABELS.slice(0, 2), LABELS.slice(0, 7), [...LABELS.slice(0, 7), LABELS[0]!]]) {
    it('holds the entire incomplete or ambiguous wave before any researcher receives a prompt', async () => {
      const h = await exactLoop({ reply: () => waveReply(1, labels) });
      await h.engine.launchPool(h.id, await input(h, 'adopt'));
      const p = await h.until((x) => x.status === 'awaiting_user');
      expect(p.blockedReason).toMatch(/each required researcher/);
      expect(h.typed()).toEqual([]);
      expect((await h.engine.view(h.id)).assignments).toEqual([]);
    });
  }

  it('adopts 1+8+8 and runs three waves across restart with Drive and register verification before each Next', async () => {
    const h = await exactLoop({ pools: { perplexity: 8, gemini: 8 }, waves: 3 });
    await h.engine.launchPool(h.id, await input(h, 'adopt', 3));
    expect(h.typed()).toEqual([]);
    h.restart();
    const completed = async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed');
    await h.until(async () => (await completed()).length === 36, 250);
    const beforeWindowReset = h.submitted().length;
    for (let i = 0; i < 5; i++) await h.step();
    expect(h.submitted()).toHaveLength(beforeWindowReset);
    h.clock.tick(60 * 60_000);
    await h.until(async () => (await completed()).length === 48, 200);
    await h.until((p) => p.status === 'awaiting_user');
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).', 'Next', 'Next']);
    expect(h.submitted().filter((x) => x.url !== h.coord)).toEqual([1, 2, 3].flatMap((wave) =>
      h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(wave, i) })),
    ));
    const assignments = await completed();
    expect(assignments.every((a) => a.artifact?.method === 'drive_api' && a.exact?.submitVerified)).toBe(true);
    for (const [i, next] of h.nextAt.entries()) {
      expect(assignments.filter((a) => a.round === i + 1).every((a) => a.completedAt! <= next)).toBe(true);
    }
  });

  it('accepts a single-provider pool with a required, optional and disabled researcher', async () => {
    const h = await exactLoop({ pools: { perplexity: 0, gemini: 3 }, optional: [1], disabled: [2] });
    expect(poolBriefing(h.rp)).toContain(h.rp.researchers[1]!.id);
    expect(poolBriefing(h.rp)).not.toContain(h.rp.researchers[2]!.id);
    const launch = await h.engine.launchPool(h.id, await input(h, 'adopt'));
    expect(launch.exactPoolLaunch?.requiredIds).toEqual([h.rp.researchers[0]!.id]);
    await h.until(async () => (await h.engine.view(h.id)).assignments.some((a) => a.status === 'completed'));
    expect(h.submitted()).toEqual([{ url: h.rp.researchers[0]!.conversationUrl, text: promptOf(1, 0) }]);
  });

  it('rejects mismatching proposals and stale or repeated reviews', async () => {
    const h = await exactLoop();
    const i = await input(h);
    await expect(h.engine.launchPool(h.id, { ...i, proposal: { ...proposal(h), drive_folder: 'fixtureWrongFolder' } })).rejects.toThrow(/Drive folder/);
    await expect(h.engine.launchPool(h.id, { ...i, registryRevision: i.registryRevision + 1 })).rejects.toThrow(/changed/);
    expect(h.typed()).toEqual([]);
    await h.engine.launchPool(h.id, i);
    await expect(h.engine.launchPool(h.id, i)).rejects.toThrow(/before the first wave/);
  });

  it('holds before the first send when the reviewed pool changes', async () => {
    const h = await exactLoop();
    await h.engine.launchPool(h.id, await input(h));
    await h.registry.save({ ...h.rp, revision: h.rp.revision + 1, description: 'Changed synthetic metadata.' }, h.rp.revision);
    const p = await h.until((x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/pool changed/);
    expect(h.typed()).toEqual([]);
  });
});

describe('owner import of a finished first reply', () => {
  async function held(partial = false) {
    const h = await exactLoop({ waves: 1, reply: () => waveReply(1, LABELS.slice(0, 2)) });
    if (!partial) h.world.conv(h.coord).messages.length = 0;
    await h.engine.launchPool(h.id, await input(h, 'adopt'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const heldState = h.until(p => p.status === 'awaiting_user');
      await vi.runAllTimersAsync();
      await heldState;
    } finally {
      vi.useRealTimers();
    }
    const v = await h.engine.view(h.id);
    expect(v.rounds.length).toBe(partial ? 1 : 0);
    expect(v.importPoolRevision).toBe(h.rp.revision);
    expect(h.typed()).toEqual([]);
    const review = { expectedUpdatedAt: v.project.updatedAt, registryRevision: v.importPoolRevision!, reply: waveReply(1) };
    return { h, review };
  }

  it.each([false, true])('recovers once after restart without a coordinator send (partial=%s)', async partial => {
    const { h, review } = await held(partial);
    await h.engine.importReply(h.id, review);
    expect(h.typed()).toEqual([]);
    h.restart();
    await expect(h.engine.importReply(h.id, review)).rejects.toThrow(/first wave/);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(p => p.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    const v = await h.engine.view(h.id);
    expect(v.rounds).toHaveLength(1);
    expect(v.importPoolRevision).toBeUndefined();
    expect(v.project.exactPoolLaunch?.pendingReply).toBeUndefined();
    expect(v.assignments.every(a => a.exact?.submitVerified && a.artifact?.method === 'drive_api')).toBe(true);
    expect(JSON.stringify(v.events)).not.toContain('synthetic topic');
  });

  it.each([false, true])('keeps the approved reply across Drive auth failure, verify, restart and Resume (partial=%s)', async partial => {
    const { h, review } = await held(partial);
    h.drive.failures.set('*', 'auth');
    await h.engine.importReply(h.id, review);
    const p = await h.until(x => x.status === 'awaiting_user');
    expect(p.blockedReason).toContain('Google Drive');
    expect(p.exactPoolLaunch?.pendingReply).toBe(review.reply);
    await expect(h.engine.requestNext(h.id)).rejects.toThrow(/approved reply is saved/);
    expect(h.typed()).toEqual([]);
    h.restart();
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow();
    h.drive.failures.clear();
    const checked = await h.engine.verifyNow(h.id);
    expect(checked.status).toBe('awaiting_user');
    expect(checked.exactPoolLaunch?.pendingReply).toBe(review.reply);
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(x => x.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    expect(h.nextAt).toEqual([]);
  });

  it('recovers request 1 after approval became an adopt turn and Drive failed before dispatch', async () => {
    const { h, review } = await held();
    await h.engine.importReply(h.id, review);
    await h.until(p => p.phase === 'requesting_next');
    h.drive.failures.set('*', 'auth');
    const p = await h.until(x => x.status === 'awaiting_user');
    expect(p.blockedReason).toContain('Nothing was dispatched');
    expect(p.exactPoolLaunch?.pendingReply).toBeUndefined();
    const v = await h.engine.view(h.id);
    expect(v.rounds).toHaveLength(1);
    expect(v.rounds[0]?.exact?.source).toBe('import');
    await expect(h.engine.requestNext(h.id)).rejects.toThrow(/approved reply is saved/);
    h.restart();
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow();
    h.drive.failures.clear();
    expect((await h.engine.verifyNow(h.id)).status).toBe('awaiting_user');
    expect((await h.engine.view(h.id)).assignments).toHaveLength(0);
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(x => x.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    expect(h.nextAt).toEqual([]);
  });

  it('routes individually pasted prompts by saved ID after restart without changing whitespace or nested fences', async () => {
    const { h, review } = await held(true);
    const assignments = h.rp.researchers.map((r, i) => ({
      researcher_id: r.id, prompt: '  ' + promptOf(1, i) + '\n```text\ncode\n```  ',
    }));
    const duplicate = assignments.map(x => ({ ...x }));
    duplicate[1]!.prompt = duplicate[0]!.prompt.trim();
    const submit = (items: typeof assignments) => h.engine.importReply(h.id, {
      ...review, reply: JSON.stringify({ assignments: items }),
    });
    await expect(submit(duplicate)).rejects.toThrow(/same prompt/);
    await expect(submit(assignments.slice(1))).rejects.toThrow();
    expect(h.typed()).toEqual([]);
    await submit([...assignments].reverse());
    h.restart();
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(p => p.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({
      url: r.conversationUrl, text: assignments[i]!.prompt,
    })));
  });

  it('refuses a stale preview, duplicate, incomplete, oversized or truncated inputs without typing', async () => {
    const { h, review } = await held();
    for (const reply of ['', 'x'.repeat(1_000_001), waveReply(1, LABELS.slice(0, 7)),
      waveReply(1, [...LABELS.slice(0,7), LABELS[0]!]), review.reply.replace(promptOf(1, 7), promptOf(1, 0)),
      review.reply.slice(0, review.reply.lastIndexOf('```'))]) {
      await expect(h.engine.importReply(h.id, { ...review, reply })).rejects.toThrow();
    }
    await expect(h.engine.importReply(h.id, { ...review, expectedUpdatedAt: -1 })).rejects.toThrow(/first wave/);
    await expect(h.engine.importReply(h.id, { ...review, registryRevision: -1 })).rejects.toThrow(/changed/);
    expect(h.typed()).toEqual([]);
    expect((await h.engine.view(h.id)).rounds).toEqual([]);
  });

  it('does not dispatch after an approved roster changes during preflight', async () => {
    const { h, review } = await held();
    await h.engine.importReply(h.id, review);
    await h.registry.save({ ...h.rp, revision: h.rp.revision + 1, description: 'Changed fixture.' }, h.rp.revision);
    const p = await h.until(x => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/pool changed/);
    expect(h.typed()).toEqual([]);
  });
});

describe('held first reply recovery', () => {
  async function held() {
    const h = await exactLoop({ waves: 1 });
    const c = h.world.conv(h.coord);
    const original = c.messages.splice(0);
    await h.engine.launchPool(h.id, await input(h, 'adopt'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const wait = h.until(p => p.status === 'awaiting_user');
      await vi.runAllTimersAsync();
      expect((await wait).phase).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
    expect(h.typed()).toEqual([]);
    return { h, c, original };
  }

  it('retries the first read on Resume after restart, and does not authorize Next', async () => {
    const { h, c, original } = await held();
    h.restart();
    c.messages.push(...original);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(p => p.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    expect(h.nextAt).toEqual([]);
    // Resume after a completed first wave must not send "Next".
    await h.engine.resume(h.id);
    for (let i = 0; i < 10; i++) await h.step();
    expect(h.submitted()).toHaveLength(8);
  });

  it('returns to a readable hold if the coordinator is still ambiguous', async () => {
    const { h } = await held();
    const spy = vi.spyOn(h.world, 'inspect');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const resumed = h.engine.resume(h.id);
      await vi.runAllTimersAsync();
      expect((await resumed).status).toBe('awaiting_user');
    } finally {
      vi.useRealTimers();
    }
    expect(spy).toHaveBeenCalled();
    expect(h.typed()).toEqual([]);
    expect((await h.engine.view(h.id)).importPoolRevision).toBe(h.rp.revision);
  });

  it('recovers an approved import from the durable ready checkpoint left by an older worker', async () => {
    const { h } = await held();
    const v = await h.engine.view(h.id);
    await h.engine.importReply(h.id, {
      expectedUpdatedAt: v.project.updatedAt, registryRevision: v.importPoolRevision!, reply: waveReply(1),
    });
    // Simulate the old successful preflight checkpoint before newRound.
    const p = (await h.repo.getProject(h.id))!;
    p.phase = 'ready';
    await h.repo.putProject(p);
    h.restart();
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(p => p.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    expect(h.nextAt).toEqual([]);
  });
});

it('automatically dispatches eight exact prompts from an accessible transcript without ratings, pre, markdown or import (#435)', async () => {
  const h = await exactLoop({ waves: 1 });
  const question = '<section><p>Question</p><div><button aria-label="Copy"></button><button aria-label="Edit message"></button></div></section>';
  const pair = (text: string) => question + '<section><h5 class="sr-only">ChatGPT said:</h5><div>' + text + '</div><div><button aria-label="Copy"></button></div></section>';
  const blocks = h.rp.researchers.map((r, i) => '<h3>' + r.id + '</h3><div data-testid="code-block"><code>' + promptOf(1, i) + '</code></div>').join('');
  document.body.innerHTML = '<main><div>' + pair('Prior') + pair('Previous') + pair(blocks) + '</div><form><textarea name="prompt-textarea"></textarea></form></main>';
  const page = new ChatPage(document);
  const inspect = h.world.inspect.bind(h.world);
  vi.spyOn(h.world, 'inspect').mockImplementation(async id => {
    const actual = await inspect(id);
    if (actual.url !== h.coord) return actual;
    return { ...page.inspect('chatgpt'), url: actual.url, quietMs: actual.quietMs };
  });
  try {
    await h.engine.launchPool(h.id, await input(h, 'adopt'));
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
    await h.until(p => p.status === 'awaiting_user');
    expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
    expect(h.nextAt).toEqual([]);
    const v = await h.engine.view(h.id);
    expect(v.rounds[0]?.exact?.source).toBe('latest');
    expect(v.assignments.every(a => a.exact?.submitVerified && a.artifact?.method === 'drive_api')).toBe(true);
  } finally {
    document.body.replaceChildren();
  }
});

it('resumes eight known pre-click failures from the saved wave, without another coordinator prompt', async () => {
  const h = await exactLoop({ waves: 1 });
  const insert = h.world.insert.bind(h.world);
  const timeout = vi.spyOn(h.world, 'insert').mockRejectedValue(new AgentError('TIMEOUT', 'synthetic editor timeout'));
  await h.engine.launchPool(h.id, await input(h, 'adopt'));
  await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'failed').length === 8);
  expect(timeout).toHaveBeenCalledTimes(8);
  expect((await h.engine.view(h.id)).assignments.every(a => a.error?.includes('Draft verification timed out'))).toBe(true);
  expect(h.submitted()).toEqual([]);
  timeout.mockImplementation(insert);
  await h.engine.pause(h.id);
  h.restart();
  await h.engine.resume(h.id);
  await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8);
  expect(h.submitted()).toEqual(h.rp.researchers.map((r, i) => ({ url: r.conversationUrl, text: promptOf(1, i) })));
});

it('does not rearm an exact turn on Resume when its send record is uncertain', async () => {
  const h = await exactLoop({ waves: 1 });
  const spy = vi.spyOn(h.world, 'insert').mockRejectedValue(new AgentError('TIMEOUT', 'synthetic timeout'));
  await h.engine.launchPool(h.id, await input(h, 'adopt'));
  await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'failed').length === 8);
  await h.engine.pause(h.id);
  const a = (await h.engine.view(h.id)).assignments.find(x => x.order === 1)!;
  a.exact!.send!.state = 'unknown';
  await h.repo.putAssignment(a);
  spy.mockRestore();
  await h.engine.resume(h.id);
  for (let i = 0; i < 10; i++) await h.step();
  expect(h.typed().some(call => call.text === a.prompt)).toBe(false);
  expect(h.submitted().some(call => call.text === a.prompt)).toBe(false);
});

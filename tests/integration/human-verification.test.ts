/**
 * #157 human verification through the agent orchestrator, with synthetic
 * pages and a scripted model:
 * - a challenge pauses the task before any decision or action, its checkpoint
 *   kept, and the owner is alerted once;
 * - nothing is sent to the page while the challenge shows;
 * - once it is gone the task continues from its checkpoint (by itself, or on
 *   Continue when auto-resume is off or the site asked again soon after);
 * - read-only page reads wait too, and the state survives a worker restart.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator, VERIFICATION_REPEAT_WINDOW_MS } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, ChallengeSignal, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const URL0 = 'https://shop.example.test/checkout';
const TURNSTILE: ChallengeSignal = { kind: 'turnstile', evidence: ['turnstile_widget'], blocking: true };

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  actorCalls = 0;
  actor: { name: string; args?: Record<string, unknown> }[] = [];
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Check out the synthetic basket', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Press Continue' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done (synthetic summary).' } };
    this.actorCalls++;
    // Once the script is used up the step is reported done (the completion check may ask once more).
    const next = this.actor.shift() ?? { name: 'step_done', args: { evidence: 'Synthetic page shows the expected result' } };
    return reply(next.name, next.args ?? {});
  }
}

function setup(o: { settings?: SettingsPatch; repo?: MemoryTaskRepository; now?: () => number } = {}) {
  const repo = o.repo ?? new MemoryTaskRepository();
  const model = new ScriptedModel();
  let settings: Settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', ...o.settings });
  const page = { challenge: undefined as ChallengeSignal | undefined, url: URL0, checkFails: false };
  const actions: BrowserAction[] = [];
  const alerts: [string, 'required' | 'cleared'][] = [];
  const snapshot = (): PageSnapshot => ({
    url: page.url,
    title: page.challenge ? 'Just a moment...' : 'Synthetic checkout',
    documentId: 'd1',
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: [el({ ref: 'e1', name: 'Continue' })],
    truncated: 0,
    frames: [],
    headings: [],
    ...(page.challenge && { challenge: page.challenge }),
  });
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: async (a): Promise<ActionResult> => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
      actions.push(a);
      if (a.type === 'extractText') return ok(a, 'not_applicable', { url: page.url, text: 'Synthetic basket: 2 items' });
      if (a.type === 'inspectPage') return ok(a, 'not_applicable', { url: page.url, title: 'Synthetic checkout', text: 'Synthetic basket: 2 items' });
      return ok(a);
    },
    getProvider: async () => model,
    getSettings: async () => settings,
    getTab: async (id) => ({ id, url: page.url, title: 'Synthetic checkout', active: true, agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    checkChallenge: async () => {
      if (page.checkFails) throw new Error('not answering');
      return page.challenge ?? null;
    },
    onVerification: (t, e) => void alerts.push([t.id, e]),
    ...(o.now && { now: o.now }),
  });
  const settle = async (id: string): Promise<TaskRecord> => {
    await orch.idle(id);
    return orch.get(id);
  };
  return {
    orch,
    repo,
    model,
    page,
    actions,
    alerts,
    settle,
    set: (p: SettingsPatch) => {
      settings = mergeSettings(settings, p);
    },
  };
}

const pageChanging = (a: BrowserAction[]) => a.filter((x) => x.type !== 'extractText' && x.type !== 'inspectPage' && x.type !== 'listTabs');

describe('#157 an agent task meets a challenge', () => {
  it('pauses before any decision, sends nothing to the page, alerts once, and continues from its checkpoint once the challenge is gone', async () => {
    const s = setup();
    s.page.challenge = TURNSTILE;
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'clicked' } }];
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    let t = await s.settle(started.id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'verification', origin: 'https://shop.example.test', challenge: 'turnstile', tabId: 1, checks: 0 });
    expect(t.plan?.steps).toHaveLength(1);
    expect(t.currentStepKey).toBe('s1');
    expect(s.model.actorCalls).toBe(0);
    expect(s.actions).toEqual([]);
    expect(s.alerts).toEqual([[t.id, 'required']]);
    expect(t.log.map((l) => l.text).join('\n')).toMatch(/Human verification required on https:\/\/shop\.example\.test \(Cloudflare Turnstile\).*never interacts/s);

    // Still showing: the task keeps waiting, no action, no model call.
    t = await s.orch.checkVerification(t.id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'verification', checks: 1 });
    // The page cannot tell (loading): still waiting, with a note.
    s.page.checkFails = true;
    t = await s.orch.checkVerification(t.id);
    expect(t.pending).toMatchObject({ kind: 'verification', checks: 2, note: expect.stringMatching(/did not answer/) });
    s.page.checkFails = false;
    expect(s.actions).toEqual([]);
    expect(s.model.actorCalls).toBe(0);

    // The owner completed it: the task continues by itself from step s1.
    s.page.challenge = undefined;
    t = await s.orch.checkVerification(t.id);
    expect(t.status).toBe('running');
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
    expect(s.actions.map((a) => a.type)).toEqual(['click']);
    expect(s.alerts.map((a) => a[1])).toEqual(['required', 'cleared']);
    expect(t.verifications).toEqual([expect.objectContaining({ origin: 'https://shop.example.test', challenge: 'turnstile', outcome: 'passed' })]);
    // Planned once: the checkpoint was resumed, not restarted. "Press Continue …" is now a compiled
    // click (#272), so the plan is made in code and the model only continues the unmatched step.
    expect(t.plan?.revision).toBe(1);
    expect(s.model.requests.filter((r) => (r.tools ?? []).some((x) => x.name === 'submit_plan'))).toHaveLength(0);
  });

  it('a challenge that appears after an action stops further actions; Continue is checked, never taken on trust', async () => {
    const s = setup();
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'ok' } }];
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    // The first click leads to a challenge page.
    const exec = s.orch as unknown as { d: { executeAction: (a: BrowserAction) => Promise<ActionResult> } };
    const inner = exec.d.executeAction;
    exec.d.executeAction = async (a) => {
      const r = await inner(a);
      if (a.type === 'click') s.page.challenge = { kind: 'recaptcha', evidence: ['recaptcha_anchor_frame'], blocking: true };
      return r;
    };
    let t = await s.settle(started.id);
    expect(t.pending).toMatchObject({ kind: 'verification', challenge: 'recaptcha' });
    expect(s.actions.map((a) => a.type)).toEqual(['click']);
    const callsAtPause = s.model.actorCalls;

    t = await s.orch.answer(t.id, 'continue');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending?.kind).toBe('verification');
    expect(s.actions).toHaveLength(1);
    expect(s.model.actorCalls).toBe(callsAtPause);

    s.page.challenge = undefined;
    exec.d.executeAction = inner;
    t = await s.orch.answer(t.id, 'continue');
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
  });

  it('auto-resume off: the task waits for Continue after the challenge is gone', async () => {
    const s = setup({ settings: { humanVerification: { autoResume: false } } });
    s.page.challenge = TURNSTILE;
    s.model.actor = [{ name: 'step_done', args: { evidence: 'nothing to do' } }];
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    let t = await s.settle(started.id);
    s.page.challenge = undefined;
    t = await s.orch.checkVerification(t.id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'verification', note: expect.stringMatching(/Press Continue/) });
    t = await s.orch.answer(t.id, 'continue');
    expect((await s.settle(t.id)).status).toBe('completed');
  });

  it('keeps the checkpoint on both automatic and manual checks after the tab leaves the challenge site', async () => {
    const s = setup();
    s.page.challenge = TURNSTILE;
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'clicked' } }];
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    const waiting = await s.settle(started.id);
    expect(waiting.pending).toMatchObject({ kind: 'verification' });
    const actorCalls = s.model.actorCalls;

    s.page.challenge = undefined;
    s.page.url = 'https://unrelated.example.test/';
    expect((await s.orch.checkVerification(started.id)).status).toBe('awaiting_user');
    const stillWaiting = await s.orch.answer(started.id, 'continue');
    expect(stillWaiting.pending).toMatchObject({ kind: 'verification', note: expect.stringMatching(/Return to the site/) });
    expect(s.model.actorCalls).toBe(actorCalls);
    expect(pageChanging(s.actions)).toEqual([]);

    s.page.url = URL0;
    await s.orch.answer(started.id, 'continue');
    expect((await s.settle(started.id)).status).toBe('completed');
    expect(pageChanging(s.actions).filter((a) => a.type === 'click')).toHaveLength(1);
  });

  it('repeat prevention: the same site asking again soon after a verification waits for the owner', async () => {
    let clock = 1_000_000;
    const s = setup({ now: () => clock });
    s.page.challenge = TURNSTILE;
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'ok' } }];
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    let t = await s.settle(started.id);
    s.page.challenge = undefined;
    await s.orch.checkVerification(t.id);
    // After one click the site asks again within the window.
    const exec = s.orch as unknown as { d: { executeAction: (a: BrowserAction) => Promise<ActionResult> } };
    const inner = exec.d.executeAction;
    exec.d.executeAction = async (a) => {
      const r = await inner(a);
      if (a.type === 'click') s.page.challenge = TURNSTILE;
      return r;
    };
    t = await s.settle(t.id);
    expect(t.pending).toMatchObject({ kind: 'verification', repeated: true });
    clock += 60_000;
    expect(clock - 1_000_000).toBeLessThan(VERIFICATION_REPEAT_WINDOW_MS);
    s.page.challenge = undefined;
    exec.d.executeAction = inner;
    t = await s.orch.checkVerification(t.id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'verification', note: expect.stringMatching(/asked again/) });
    expect(s.actions.map((a) => a.type)).toEqual(['click']);
    t = await s.orch.answer(t.id, 'continue');
    expect((await s.settle(t.id)).status).toBe('completed');
    expect(t.verifications?.map((v) => v.outcome)).toEqual(['passed', 'passed']);
  });

  it('stop ends the wait and records it', async () => {
    const s = setup();
    s.page.challenge = TURNSTILE;
    const started = await s.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    const t0 = await s.settle(started.id);
    const t = await s.orch.stop(t0.id);
    expect(t.status).toBe('stopped');
    expect(t.verifications?.[0]?.outcome).toBe('stopped');
    expect(s.alerts.map((a) => a[1])).toEqual(['required', 'cleared']);
    expect(await s.orch.verificationTaskIds()).toEqual([]);
  });
});

describe('#157 read-only page reads and restarts', () => {
  it('a page read on a challenge page waits instead of reading the challenge', async () => {
    const s = setup();
    s.page.challenge = { kind: 'cloudflare_interstitial', evidence: ['challenge_title'], blocking: true };
    const started = await s.orch.start({ instruction: 'Extract the visible text from the current webpage. Do not interact with any elements.', tabId: 1 });
    let t = await s.settle(started.id);
    expect(t.pending).toMatchObject({ kind: 'verification', challenge: 'cloudflare_interstitial' });
    expect(s.actions).toEqual([]);
    expect(s.model.requests).toHaveLength(0);
    s.page.challenge = undefined;
    await s.orch.checkVerification(t.id);
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
    expect(pageChanging(s.actions)).toEqual([]);
    expect(t.summary).toMatch(/Synthetic basket/);
  });

  it('the wait survives a worker restart and resumes from the stored checkpoint', async () => {
    const repo = new MemoryTaskRepository();
    const a = setup({ repo });
    a.page.challenge = TURNSTILE;
    const started = await a.orch.start({ instruction: 'Press Continue on the synthetic checkout', tabId: 1 });
    await a.settle(started.id);

    // A new worker over the same storage.
    const b = setup({ repo });
    b.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'ok' } }];
    expect(await b.orch.recover()).toEqual([]);
    expect(await b.orch.verificationTaskIds()).toEqual([started.id]);
    let t = await b.orch.get(started.id);
    expect(t.pending).toMatchObject({ kind: 'verification' });
    b.page.challenge = TURNSTILE;
    t = await b.orch.checkVerification(started.id);
    expect(t.status).toBe('awaiting_user');
    b.page.challenge = undefined;
    await b.orch.checkVerification(started.id);
    t = await b.settle(started.id);
    expect(t.status).toBe('completed');
    expect(b.actions.map((x) => x.type)).toEqual(['click']);
    // Interpreted and planned once, before the restart.
    expect(b.model.requests.filter((r) => (r.tools ?? []).some((x) => x.name === 'submit_plan' || x.name === 'submit_task'))).toHaveLength(0);
  });
});

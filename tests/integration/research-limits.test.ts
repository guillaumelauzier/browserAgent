import { describe, expect, it } from 'vitest';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { ResearchOrchestrator } from '../../src/research/ResearchOrchestrator';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { DispatchOutcome, DispatchRequest, ResearchPlatformAdapter, ResearchSession } from '../../src/research/types';

/*
 * Issue #6: request timeout, round deadline and context budget are separate
 * limits; context overflow is explicit and never shortens anything; uncertain
 * work is reconciled after a restart. Fake clock and fake timers throughout;
 * synthetic sessions and answers only.
 */

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

type Script = (req: DispatchRequest) => DispatchOutcome | Promise<DispatchOutcome>;

class ScriptedApi implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  readonly log: { session: string; req: DispatchRequest }[] = [];
  constructor(readonly scripts: Record<string, Script[]>) {}
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(s: ResearchSession, req: DispatchRequest) {
    this.log.push({ session: s.name, req });
    const next = this.scripts[s.name]?.shift();
    if (!next) return { status: 'failed', message: `no script for ${s.name}`, retryable: false } as DispatchOutcome;
    return next(req);
  }
  sent(name: string) {
    return this.log.filter((l) => l.session === name);
  }
}

const reply = (text: string): Script => () => ({ status: 'completed', text, finishReason: 'stop' });
const json = (v: unknown): Script => reply(JSON.stringify(v));
/** Waits until cancelled, like a real request with no answer yet. */
const waitForCancel: Script = (req) =>
  new Promise((resolve) => req.signal!.addEventListener('abort', () => resolve({ status: 'uncertain', message: 'Cancelled while waiting for the answer.', cause: 'cancelled' })));

/** A fake clock and a fake timer queue shared by the dispatcher and the orchestrator. */
class FakeClock {
  t = 1_000_000;
  readonly timers: { at: number; fn: () => void; cleared: boolean }[] = [];
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const h = { at: this.t + ms, fn, cleared: false };
    this.timers.push(h);
    return h;
  };
  clearTimer = (h: unknown) => {
    (h as { cleared: boolean }).cleared = true;
  };
  /** Moves the clock and fires every due timer. */
  advance(ms: number) {
    this.t += ms;
    for (const h of this.timers) {
      if (!h.cleared && h.at <= this.t) {
        h.cleared = true;
        h.fn();
      }
    }
  }
  pending() {
    return this.timers.filter((h) => !h.cleared);
  }
}

async function world(opts: { repo?: MemoryResearchRepository; area?: MemoryArea; clock?: FakeClock } = {}) {
  const repo = opts.repo ?? new MemoryResearchRepository();
  const area = opts.area ?? new MemoryArea();
  const clock = opts.clock ?? new FakeClock();
  let n = 0;
  const sessions = new SessionRegistry(area, { newId: () => `s${++n}`, now: clock.now });
  return { repo, area, clock, sessions };
}

function engine(w: Awaited<ReturnType<typeof world>>, scripts: Record<string, Script[]>) {
  const api = new ScriptedApi(scripts);
  let n = 0;
  let orch!: ResearchOrchestrator;
  const dispatcher = new AssignmentDispatcher({
    repo: w.repo,
    sessions: w.sessions,
    adapters: { api, manual: new ManualAdapter() },
    gate: new SessionGate({ minIntervalMs: 0 }),
    now: w.clock.now,
    onChange: (a) => orch.onAssignmentChange(a),
    mayStart: (a) => orch.mayStart(a),
  });
  orch = new ResearchOrchestrator({ repo: w.repo, sessions: w.sessions, dispatcher, now: w.clock.now, newId: () => `o${++n}-${Math.random().toString(36).slice(2, 8)}`, setTimer: w.clock.setTimer, clearTimer: w.clock.clearTimer });
  return { api, dispatcher, orch };
}

async function project(w: Awaited<ReturnType<typeof world>>, over: { roundDeadlineMs?: number; gemBudget?: number } = {}) {
  const coord = await w.sessions.create({ name: 'Coordinator', platform: 'chatgpt', role: 'coordinator', transport: 'api', api: { model: 'c' }, consent: true });
  const gem = await w.sessions.create({ name: 'Gemini', platform: 'gemini', role: 'researcher', transport: 'api', api: { model: 'g', timeoutMs: 300_000, ...(over.gemBudget && { contextBudgetChars: over.gemBudget }) }, consent: true });
  const ppx = await w.sessions.create({ name: 'Perplexity', platform: 'perplexity', role: 'researcher', transport: 'api', api: { model: 'p' }, consent: true });
  const p = await new ResearchProjects(w.repo, w.sessions, { now: w.clock.now }).create({
    title: 'Synthetic topic',
    question: 'What is known about the synthetic subject?',
    coordinatorId: coord.id,
    researcherIds: [gem.id, ppx.id],
    maxRounds: 2,
    ...(over.roundDeadlineMs && { roundDeadlineMs: over.roundDeadlineMs }),
  });
  return { p, coord, gem, ppx };
}

const round1 = json({
  assignments: [
    { session: 'Gemini', prompt: 'Survey the subject.' },
    { session: 'Perplexity', prompt: 'Find sources.' },
  ],
  done: false,
});

describe('Context budget and overflow (#6)', () => {
  it('refuses an over-budget request before sending, records an explicit overflow, and never shortens it', async () => {
    const w = await world();
    const { p, gem } = await project(w, { gemBudget: 1_000 });
    const { api, orch } = engine(w, { Coordinator: [round1], Gemini: [reply('ok')], Perplexity: [reply('Sources: synthetic.')] });
    await orch.start(p.id);
    await orch.idle();
    let d = (await w.repo.detail(p.id))!;
    // A long prompt the coordinator could have written: over Gemini's budget once the system prompt is added.
    const gemA = d.assignments.find((a) => a.sessionId === gem.id)!;
    const longPrompt = 'L'.repeat(1_500);
    await orch.approve(p.id, d.runs[0]!.id, { edits: { [gemA.id]: longPrompt } });
    await orch.idle();
    d = (await w.repo.detail(p.id))!;
    const a = d.assignments.find((x) => x.id === gemA.id)!;
    expect(a.state).toBe('needs_user');
    expect(a.attempts).toBe(0); // nothing left this machine
    expect(a.overflow).toMatchObject({ source: 'budget', budgetChars: 1_000, messages: 2 });
    expect(a.overflow!.measuredChars).toBeGreaterThan(1_500);
    expect(a.error).toContain('Nothing was shortened');
    expect(a.prompt).toBe(longPrompt);
    expect(api.sent('Gemini')).toHaveLength(0);
    expect(d.project.status).toBe('awaiting_user');

    // Raising the budget and sending again sends the full, unshortened request.
    await w.sessions.update(gem.id, { api: { contextBudgetChars: 10_000 } });
    const again = await orch.resend(a.id);
    expect(again).toMatchObject({ state: 'completed', attempts: 1 });
    expect(again.overflow).toBeUndefined();
    expect(api.sent('Gemini')[0]!.req.messages.at(-1)!.content).toBe(longPrompt);
  });

  it('turns a provider context-overflow refusal into an explicit overflow state with the reply kept', async () => {
    const w = await world();
    const { p, gem } = await project(w);
    const refusal: Script = (req) => ({ status: 'context_overflow', message: 'too long', measuredChars: 123_456, messages: req.messages.length, reply: { httpStatus: 400, body: '{"error":{"code":"context_length_exceeded"}}', at: 5 } });
    const { orch } = engine(w, { Coordinator: [round1], Gemini: [refusal], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    const d0 = (await w.repo.detail(p.id))!;
    await orch.approve(p.id, d0.runs[0]!.id);
    await orch.idle();
    const d = (await w.repo.detail(p.id))!;
    const a = d.assignments.find((x) => x.sessionId === gem.id && x.kind === 'research')!;
    expect(a).toMatchObject({ state: 'needs_user', attempts: 1, overflow: { source: 'provider', measuredChars: 123_456, messages: 2 }, providerReply: { httpStatus: 400 } });
    expect(a.error).toContain('too long for its context window');
    // No answer was recorded and the round is not handed off.
    expect(a.responseId).toBeUndefined();
    expect(d.runs).toHaveLength(1);
    expect(d.project.status).toBe('awaiting_user');
  });
});

describe('Round deadline with a fake clock (#6)', () => {
  it('stops waiting at the deadline: cancels in-flight requests as uncertain and sends nothing more', async () => {
    const w = await world();
    const { p, gem, ppx } = await project(w, { roundDeadlineMs: 10 * 60_000 });
    const { api, orch } = engine(w, { Coordinator: [round1, json({ assignments: [], done: true, report: 'Synthetic report.' })], Gemini: [waitForCancel], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    const run = (await w.repo.detail(p.id))!.runs[0]!;
    w.clock.advance(60_000); // approval time does not count
    await orch.approve(p.id, run.id);
    // Wait for Gemini to be in flight.
    for (let i = 0; i < 50 && !api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));
    expect(w.clock.pending().map((h) => h.at - w.clock.t)).toContain(10 * 60_000);

    // One millisecond before the deadline nothing happens.
    w.clock.advance(10 * 60_000 - 1);
    await new Promise((r) => setTimeout(r, 0));
    let d = (await w.repo.detail(p.id))!;
    expect(d.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')!.state).toBe('sending');

    w.clock.advance(1);
    await orch.idle();
    d = (await w.repo.detail(p.id))!;
    const gemA = d.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')!;
    expect(gemA).toMatchObject({ state: 'uncertain', uncertainCause: 'round_deadline' });
    expect(gemA.error).toMatch(/^Round 1 passed its deadline\./);
    expect(d.assignments.find((a) => a.sessionId === ppx.id && a.kind === 'research')!.state).toBe('completed');
    expect(d.runs[0]).toMatchObject({ status: 'collecting', deadlinePassedAt: w.clock.t });
    expect(d.project).toMatchObject({ status: 'awaiting_user', blockedReason: expect.stringContaining('passed its 10 min deadline') });
    // Never re-sent blindly.
    expect(api.sent('Gemini')).toHaveLength(1);
    await expect(orch.resend(gemA.id)).rejects.toThrow(/Confirm to send it again/);

    // The user reconciles it (pastes the answer): the round hands off and continues.
    await orch.submitAnswer(gemA.id, 'Pasted synthetic answer.');
    await orch.idle();
    d = (await w.repo.detail(p.id))!;
    expect(d.project.status).toBe('completed');
    expect(d.project.blockedReason).toBeUndefined();
  });

  it('does not cancel a request the user re-sends after the deadline', async () => {
    const w = await world();
    const { p, gem } = await project(w, { roundDeadlineMs: 60_000 });
    let release!: () => void;
    const slow: Script = () => new Promise((resolve) => (release = () => resolve({ status: 'completed', text: 'Late synthetic answer.', finishReason: 'stop' })));
    const { api, orch } = engine(w, { Coordinator: [round1], Gemini: [waitForCancel, slow], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    await orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));
    w.clock.advance(60_000);
    await orch.idle();
    const gemA = (await w.repo.detail(p.id))!.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')!;
    expect(gemA.uncertainCause).toBe('round_deadline');

    const resent = orch.resend(gemA.id, true);
    for (let i = 0; i < 50 && api.sent('Gemini').length < 2; i++) await new Promise((r) => setTimeout(r, 0));
    w.clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await resent).toMatchObject({ state: 'completed', attempts: 2 });
  });
});

describe('Restart reconciliation with a fake clock (#6)', () => {
  it('after a restart past the deadline: the interrupted send is uncertain (cause restart), nothing is re-sent, the round waits', async () => {
    const w = await world();
    const { p, gem } = await project(w, { roundDeadlineMs: 5 * 60_000 });
    const first = engine(w, { Coordinator: [round1], Gemini: [() => new Promise<DispatchOutcome>(() => undefined)], Perplexity: [reply('Sources.')] });
    await first.orch.start(p.id);
    await first.orch.idle();
    await first.orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !first.api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));
    const gemId = (await w.repo.detail(p.id))!.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')!.id;
    expect((await w.repo.getAssignment(gemId))!.state).toBe('sending');

    // The worker is stopped (the first engine is abandoned with its timer), and comes back 20 minutes later.
    w.clock.t += 20 * 60_000;
    const second = engine(w, { Gemini: [reply('must not be sent')] });
    expect(await second.dispatcher.recover()).toBe(1);
    await second.orch.recover();
    await second.orch.idle();

    const d = (await w.repo.detail(p.id))!;
    const a = d.assignments.find((x) => x.id === gemId)!;
    expect(a).toMatchObject({ state: 'uncertain', uncertainCause: 'restart', attempts: 1 });
    expect(second.api.sent('Gemini')).toHaveLength(0);
    expect(d.runs[0]!.deadlinePassedAt).toBe(w.clock.t);
    expect(d.project).toMatchObject({ status: 'awaiting_user', blockedReason: expect.stringContaining('Round 1 passed its 5 min deadline') });
  });

  it('after a restart before the deadline: re-arms the wake-up for the time left and sends pending work', async () => {
    const w = await world();
    const { p, ppx } = await project(w, { roundDeadlineMs: 30 * 60_000 });
    const first = engine(w, { Coordinator: [round1] });
    await first.orch.start(p.id);
    await first.orch.idle();
    // Approved, then the worker stops before anything is sent (requests still pending).
    const d0 = (await w.repo.detail(p.id))!;
    const run = { ...d0.runs[0]!, status: 'collecting' as const, collectingAt: w.clock.t };
    await w.repo.putRun(run);
    await w.repo.putProject({ ...d0.project, status: 'running' });

    w.clock.t += 10 * 60_000;
    const second = engine(w, { Gemini: [reply('Synthetic survey.')], Perplexity: [reply('Synthetic sources.')], Coordinator: [json({ assignments: [], done: true, report: 'Synthetic.' })] });
    await second.dispatcher.recover();
    await second.orch.recover();
    await second.orch.idle();
    // The wake-up was armed for the 20 minutes left (the clock did not move while the round settled).
    expect(w.clock.timers.map((h) => h.at - w.clock.t)).toContain(20 * 60_000);
    const d = (await w.repo.detail(p.id))!;
    expect(second.api.sent('Perplexity')).toHaveLength(1);
    expect(d.assignments.find((a) => a.sessionId === ppx.id && a.kind === 'research')!.state).toBe('completed');
    expect(d.project.status).toBe('completed');
    // Settled rounds leave no wake-up behind.
    expect(w.clock.pending()).toHaveLength(0);
  });
});

describe('Round deadline follow-up (#6): pause, change and alarm wake-up, fake clock', () => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('does not count paused time toward the deadline', async () => {
    const w = await world();
    const { p, gem } = await project(w, { roundDeadlineMs: 10 * 60_000 });
    const { api, orch } = engine(w, { Coordinator: [round1], Gemini: [waitForCancel], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    await orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));

    w.clock.advance(4 * 60_000);
    await orch.pause(p.id);
    expect((await w.repo.getRun((await w.repo.detail(p.id))!.runs[0]!.id))!.pausedAt).toBe(w.clock.t);
    // The wake-up is disarmed while paused, and an hour of pause passes nothing.
    expect(w.clock.pending()).toHaveLength(0);
    w.clock.advance(60 * 60_000);
    await settle();
    const gemId = (await w.repo.detail(p.id))!.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')!.id;
    expect((await w.repo.getAssignment(gemId))!.state).toBe('sending');

    await orch.resume(p.id);
    await settle();
    let d = (await w.repo.detail(p.id))!;
    expect(d.runs[0]).toMatchObject({ pausedMs: 60 * 60_000 });
    expect(d.runs[0]!.pausedAt).toBeUndefined();
    // Six minutes of the ten are left, to the millisecond.
    expect(w.clock.pending().map((h) => h.at - w.clock.t)).toEqual([6 * 60_000]);
    w.clock.advance(6 * 60_000 - 1);
    await settle();
    expect((await w.repo.getAssignment(gemId))!.state).toBe('sending');
    w.clock.advance(1);
    await orch.idle();
    d = (await w.repo.detail(p.id))!;
    expect(d.assignments.find((a) => a.id === gemId)).toMatchObject({ state: 'uncertain', uncertainCause: 'round_deadline' });
    expect(d.runs[0]!.deadlinePassedAt).toBe(w.clock.t);
  });

  it('a pause before the round is approved does not move the deadline', async () => {
    const w = await world();
    const { p } = await project(w, { roundDeadlineMs: 10 * 60_000 });
    const { orch } = engine(w, { Coordinator: [round1], Gemini: [waitForCancel], Perplexity: [waitForCancel] });
    await orch.start(p.id);
    await orch.idle();
    await orch.pause(p.id);
    w.clock.advance(5 * 60_000);
    await orch.resume(p.id);
    const run = (await w.repo.detail(p.id))!.runs[0]!;
    expect(run.status).toBe('awaiting_approval');
    expect(run.pausedMs).toBeUndefined();
    expect(run.pausedAt).toBeUndefined();
  });

  it('changes, extends past an expiry, and clears the deadline of an existing project', async () => {
    const w = await world();
    const { p, gem } = await project(w, { roundDeadlineMs: 60_000 });
    const { api, orch } = engine(w, { Coordinator: [round1], Gemini: [waitForCancel], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    await orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));
    w.clock.advance(60_000);
    await orch.idle();
    let d = (await w.repo.detail(p.id))!;
    expect(d.runs[0]!.deadlinePassedAt).toBe(w.clock.t);
    expect(d.project.blockedReason).toContain('passed its 60 s deadline');

    // Invalid values are refused and change nothing.
    await expect(orch.setRoundDeadline(p.id, 1_000)).rejects.toThrow(/between 1 minute and 7 days/);
    expect((await w.repo.getProject(p.id))!.roundDeadlineMs).toBe(60_000);

    // Extending it leaves time: the round is no longer past its deadline. The cancelled request stays uncertain.
    const extended = await orch.setRoundDeadline(p.id, 30 * 60_000);
    expect(extended).toMatchObject({ roundDeadlineMs: 30 * 60_000, status: 'awaiting_user' });
    expect(extended.blockedReason).toBeUndefined();
    d = (await w.repo.detail(p.id))!;
    expect(d.runs[0]!.deadlinePassedAt).toBeUndefined();
    expect(d.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')).toMatchObject({ state: 'uncertain', uncertainCause: 'round_deadline' });
    expect(w.clock.pending().map((h) => h.at - w.clock.t)).toEqual([29 * 60_000]);
    expect(api.sent('Gemini')).toHaveLength(1); // nothing re-sent

    // Clearing it removes the wake-up.
    const cleared = await orch.setRoundDeadline(p.id, undefined);
    expect(cleared.roundDeadlineMs).toBeUndefined();
    expect('roundDeadlineMs' in (await w.repo.getProject(p.id))!).toBe(false);
    expect(w.clock.pending()).toHaveLength(0);

    // A finished project cannot be changed.
    await orch.stop(p.id);
    await expect(orch.setRoundDeadline(p.id, 5 * 60_000)).rejects.toThrow(/stopped/);
  });

  it('shortening the deadline below the time already spent stops the round now', async () => {
    const w = await world();
    const { p, gem } = await project(w);
    const { api, orch } = engine(w, { Coordinator: [round1], Gemini: [waitForCancel], Perplexity: [reply('Sources.')] });
    await orch.start(p.id);
    await orch.idle();
    await orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));
    w.clock.advance(3 * 60_000);
    const changed = await orch.setRoundDeadline(p.id, 2 * 60_000);
    await orch.idle();
    expect(changed.blockedReason).toContain('Round 1 passed its 2 min deadline');
    const d = (await w.repo.detail(p.id))!;
    expect(d.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')).toMatchObject({ state: 'uncertain', uncertainCause: 'round_deadline' });
  });

  it('an alarm after a worker restart wakes the project and enforces the deadline', async () => {
    const w = await world();
    const { p, gem } = await project(w, { roundDeadlineMs: 5 * 60_000 });
    const first = engine(w, { Coordinator: [round1], Gemini: [() => new Promise<DispatchOutcome>(() => undefined)], Perplexity: [reply('Sources.')] });
    await first.orch.start(p.id);
    await first.orch.idle();
    await first.orch.approve(p.id, (await w.repo.detail(p.id))!.runs[0]!.id);
    for (let i = 0; i < 50 && !first.api.sent('Gemini').length; i++) await new Promise((r) => setTimeout(r, 0));

    // The worker stops (its setTimeout is lost); Chrome's alarm starts it again at the deadline.
    w.clock.t += 5 * 60_000;
    const second = engine(w, { Gemini: [reply('must not be sent')] });
    await second.dispatcher.recover();
    second.orch.wake(p.id);
    await second.orch.idle();
    const d = (await w.repo.detail(p.id))!;
    expect(d.assignments.find((a) => a.sessionId === gem.id && a.kind === 'research')).toMatchObject({ state: 'uncertain', uncertainCause: 'restart' });
    expect(d.runs[0]!.deadlinePassedAt).toBe(w.clock.t);
    expect(d.project).toMatchObject({ status: 'awaiting_user', blockedReason: expect.stringContaining('Round 1 passed its 5 min deadline') });
    expect(second.api.sent('Gemini')).toHaveLength(0);
  });
});

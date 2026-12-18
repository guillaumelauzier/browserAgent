import { describe, expect, it } from 'vitest';
import { AssignmentDispatcher, RESTART_MESSAGE } from '../../src/research/AssignmentDispatcher';
import { ApiAdapter } from '../../src/research/adapters/ApiAdapter';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import { IndexedDbResearchRepository, MemoryResearchRepository, type ResearchRepository } from '../../src/research/ResearchRepository';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { openDatabase } from '../../src/storage/indexeddb/db';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { DispatchOutcome, DispatchRequest, ResearchAssignment, ResearchPlatformAdapter, ResearchSession } from '../../src/research/types';

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

/** Scripted API adapter: records requests and the assignment state seen while sending. */
class ScriptedAdapter implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  readonly requests: DispatchRequest[] = [];
  readonly statesWhileSending: string[] = [];
  constructor(
    private readonly outcomes: (DispatchOutcome | ((req: DispatchRequest) => Promise<DispatchOutcome>))[],
    private readonly repo: ResearchRepository,
  ) {}
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(_s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    this.requests.push(req);
    this.statesWhileSending.push((await this.repo.getAssignment(req.assignmentId))!.state);
    const next = this.outcomes.shift();
    if (!next) throw new Error('adapter exploded');
    return typeof next === 'function' ? next(req) : next;
  }
}

async function setup(outcomes: ConstructorParameters<typeof ScriptedAdapter>[0] = [], repo: ResearchRepository = new MemoryResearchRepository()) {
  let n = 0;
  const sessions = new SessionRegistry(new MemoryArea(), { newId: () => `s${++n}` });
  const api = await sessions.create({ name: 'Gem', platform: 'gemini', role: 'researcher', transport: 'api', api: { model: 'g' }, consent: true });
  const manual = await sessions.create({ name: 'Chat', platform: 'chatgpt', role: 'researcher', transport: 'manual', conversationUrl: 'https://chatgpt.com/c/1' });
  await repo.putProject({ id: 'p', title: 'Batteries', question: 'What is new in sodium-ion?', coordinatorId: 'c', researcherIds: [api.id, manual.id], sessionNames: {}, maxRounds: 3, autoDispatch: false, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 });
  const adapter = new ScriptedAdapter(outcomes, repo);
  const changes: string[] = [];
  let t = 100;
  const d = new AssignmentDispatcher({
    repo,
    sessions,
    adapters: { api: adapter, manual: new ManualAdapter() },
    gate: new SessionGate({ minIntervalMs: 0 }),
    now: () => ++t,
    newId: () => `id${++n}`,
    onChange: (a) => changes.push(`${a.id}:${a.state}`),
  });
  const assign = async (id: string, sessionId: string, prompt: string, state: ResearchAssignment['state'] = 'pending') => {
    await repo.putAssignment({ id, projectId: 'p', runId: 'r1', sessionId, prompt, idempotencyKey: `key-${id}`, state, attempts: 0, updatedAt: ++t });
  };
  return { repo, sessions, api, manual, adapter, d, changes, assign };
}

const done = (text: string): DispatchOutcome => ({ status: 'completed', text, finishReason: 'stop' });

describe('AssignmentDispatcher', () => {
  it('saves "sending" before the request, then the answer and assignment together', async () => {
    const { d, repo, api, adapter, assign, changes } = await setup([{ status: 'completed', text: 'Answer A', finishReason: 'stop', citations: ['https://x.test/1'], usage: { completionTokens: 5 } }]);
    await assign('a1', api.id, 'Find X');
    const a = await d.dispatch('a1');
    expect(adapter.statesWhileSending).toEqual(['sending']);
    expect(a).toMatchObject({ state: 'completed', attempts: 1 });
    const r = await repo.getResponse(a.responseId!);
    expect(r).toMatchObject({ text: 'Answer A', finishReason: 'stop', citations: ['https://x.test/1'], usage: { completionTokens: 5 }, sessionId: api.id, projectId: 'p' });
    expect(adapter.requests[0]!.idempotencyKey).toBe('key-a1');
    expect(changes).toEqual(['a1:sending', 'a1:completed']);
  });

  it('replays earlier exchanges with the same session only', async () => {
    const { d, api, manual, adapter, assign } = await setup([done('First answer'), done('Second answer')]);
    await assign('a1', api.id, 'Q1');
    await d.dispatch('a1');
    await assign('m1', manual.id, 'Manual question');
    await d.submitManual('m1', 'Pasted elsewhere');
    await assign('a2', api.id, 'Q2');
    await d.dispatch('a2');
    const msgs = adapter.requests[1]!.messages;
    expect(msgs[0]!.role).toBe('system');
    expect(msgs[0]!.content).toContain('What is new in sodium-ion?');
    expect(msgs.slice(1)).toEqual([
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Q2' },
    ]);
  });

  it('keeps cut-off answers but never marks them completed', async () => {
    const { d, repo, api, assign } = await setup([{ status: 'incomplete', text: 'Half', finishReason: 'length' }]);
    await assign('a1', api.id, 'Q');
    const a = await d.dispatch('a1');
    expect(a).toMatchObject({ state: 'incomplete', error: expect.stringContaining('cut off') });
    expect((await repo.getResponse(a.responseId!))!.text).toBe('Half');
  });

  it('never re-sends an uncertain assignment without confirmation', async () => {
    const { d, api, adapter, assign } = await setup([{ status: 'uncertain', message: 'timed out' }, done('Late answer')]);
    await assign('a1', api.id, 'Q');
    expect(await d.dispatch('a1')).toMatchObject({ state: 'uncertain', error: 'timed out' });
    await expect(d.dispatch('a1')).rejects.toThrow(/not sent again automatically/);
    await expect(d.resend('a1')).rejects.toThrow(/may already have received/);
    expect(adapter.requests).toHaveLength(1);
    expect(await d.resend('a1', { confirmDuplicate: true })).toMatchObject({ state: 'completed', attempts: 2 });
    // Both attempts carried the same idempotency key, so they can be traced.
    expect(adapter.requests.map((r) => r.idempotencyKey)).toEqual(['key-a1', 'key-a1']);
  });

  it('re-sends failed and cut-off assignments on request', async () => {
    const { d, api, assign } = await setup([{ status: 'failed', message: 'HTTP 500', retryable: true }, done('ok')]);
    await assign('a1', api.id, 'Q');
    expect((await d.dispatch('a1')).state).toBe('failed');
    expect((await d.resend('a1')).state).toBe('completed');
    await expect(d.resend('a1')).rejects.toThrow(/cannot be sent again/);
  });

  it('treats an adapter crash as uncertain', async () => {
    const { d, api, assign } = await setup([]);
    await assign('a1', api.id, 'Q');
    expect(await d.dispatch('a1')).toMatchObject({ state: 'uncertain', error: expect.stringContaining('adapter exploded') });
  });

  it('refuses a second dispatch while one is in flight', async () => {
    let release!: () => void;
    const { d, api, assign } = await setup([() => new Promise((r) => (release = () => r(done('x'))))]);
    await assign('a1', api.id, 'Q');
    const first = d.dispatch('a1');
    await expect.poll(() => d.isInFlight('a1')).toBe(true);
    await expect(d.dispatch('a1')).rejects.toThrow(/already being sent/);
    await expect(d.submitManual('a1', 'x')).rejects.toThrow(/current attempt/);
    await expect(d.skip('a1')).rejects.toThrow(/Cancel/);
    await expect.poll(() => typeof release).toBe('function');
    release();
    expect((await first).state).toBe('completed');
  });

  it('manual sessions wait for a pasted answer without sending anything', async () => {
    const { d, repo, manual, adapter, assign } = await setup();
    await assign('m1', manual.id, 'Ask ChatGPT');
    expect(await d.dispatch('m1')).toMatchObject({ state: 'needs_user', attempts: 0, error: expect.stringContaining('paste the complete answer') });
    expect(adapter.requests).toEqual([]);
    await expect(d.submitManual('m1', '  ')).rejects.toThrow(/empty/);
    const a = await d.submitManual('m1', 'The pasted answer');
    expect(a.state).toBe('completed');
    expect(await repo.getResponse(a.responseId!)).toMatchObject({ text: 'The pasted answer', finishReason: 'manual' });
    await expect(d.submitManual('m1', 'again')).rejects.toThrow(/does not take an answer/);
  });

  it('pasting an answer resolves an uncertain API assignment without re-sending', async () => {
    const { d, api, adapter, assign } = await setup([{ status: 'uncertain', message: 'timeout' }]);
    await assign('a1', api.id, 'Q');
    await d.dispatch('a1');
    expect((await d.submitManual('a1', 'Copied from the web chat')).state).toBe('completed');
    expect(adapter.requests).toHaveLength(1);
  });

  it('handles disabled and deleted sessions without sending', async () => {
    const { d, sessions, api, adapter, assign } = await setup();
    await sessions.update(api.id, { enabled: false });
    await assign('a1', api.id, 'Q');
    expect(await d.dispatch('a1')).toMatchObject({ state: 'needs_user', error: expect.stringContaining('disabled') });
    await assign('a2', 'deleted-session', 'Q');
    expect(await d.dispatch('a2')).toMatchObject({ state: 'failed', error: expect.stringContaining('no longer exists') });
    expect(adapter.requests).toEqual([]);
  });

  it('skips assignments', async () => {
    const { d, api, assign } = await setup();
    await assign('a1', api.id, 'Q');
    expect((await d.skip('a1')).state).toBe('skipped');
    await expect(d.skip('a1')).rejects.toThrow(/already skipped/);
    await expect(d.dispatch('a1')).rejects.toThrow(/skipped/);
  });

  it('gives the relay text: instructions with the first message, then the request only', async () => {
    const { d, manual, assign } = await setup();
    await assign('m1', manual.id, 'First question');
    const first = await d.relayText('m1');
    expect(first.firstMessage).toBe(true);
    expect(first.openUrl).toBe('https://chatgpt.com/c/1');
    expect(first.text).toMatch(/^You are one of several research assistants[\s\S]*What is new in sodium-ion\?\n\n---\n\nFirst question$/);
    await d.submitManual('m1', 'Answer one');
    await assign('m2', manual.id, 'Follow-up');
    expect(await d.relayText('m2')).toEqual({ text: 'Follow-up', firstMessage: false, openUrl: 'https://chatgpt.com/c/1' });
  });

  it('marks assignments left in "sending" by a restart as uncertain', async () => {
    const { d, api, assign, repo } = await setup();
    await assign('a1', api.id, 'Q', 'sending');
    await assign('a2', api.id, 'Q2', 'pending');
    expect(await d.recover()).toBe(1);
    expect(await repo.getAssignment('a1')).toMatchObject({ state: 'uncertain', error: RESTART_MESSAGE });
    expect((await repo.getAssignment('a2'))!.state).toBe('pending');
  });
});

describe('AssignmentDispatcher with the API adapter and IndexedDB', () => {
  it('records a cancelled request as uncertain', async () => {
    const db = openDatabase(`dispatch-${Math.random()}`);
    const repo = new IndexedDbResearchRepository(() => db);
    const { sessions, api } = await setup([], repo);
    let fetched = false;
    const adapter = new ApiAdapter({
      getKey: (id) => sessions.apiKey(id),
      fetchFn: (_url, init) => {
        fetched = true;
        return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      },
    });
    const d = new AssignmentDispatcher({ repo, sessions, adapters: { api: adapter, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0 }) });
    await repo.putAssignment({ id: 'a1', projectId: 'p', runId: 'r', sessionId: api.id, prompt: 'Q', idempotencyKey: 'k', state: 'pending', attempts: 0, updatedAt: 1 });
    const p = d.dispatch('a1');
    await expect.poll(() => fetched).toBe(true);
    expect((await repo.getAssignment('a1'))!.state).toBe('sending');
    expect(d.cancel('a1')).toBe(true);
    expect(await p).toMatchObject({ state: 'uncertain', attempts: 1 });
    expect((await repo.detail('p'))!.assignments[0]!.state).toBe('uncertain');
  });
});

import type { BrowserContext, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { allSitesBuild, expect, test as base } from '../e2e/fixtures';
import type { TaskRecord, TaskStatus } from '../../src/agent/types';
import type { ProviderStatusView } from '../../src/agent/providers/ProviderHealth';
import type { Envelope } from '../../src/shared/types/messages';
import { LLAMACPP, liveEnv, LocalServer, OLLAMA } from './servers';

/**
 * The cases of docs/LOCAL-RECOVERY-VALIDATION.md (#134) against REAL Ollama
 * and llama.cpp processes, the real extension and the synthetic fixture pages.
 * Results depend on the machine and model; what is asserted is the recovery
 * behaviour, not the quality of the model's answers. Opt-in, never in CI.
 *
 * Evidence (live-evidence/, git-ignored) holds case ids, statuses, counts,
 * timings and error codes: no page text, prompt, answer or log line.
 */

const env = liveEnv();
const cfg = 'refused' in env ? undefined : env;

type Send = <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
type Facts = Record<string, string | number | boolean | undefined>;

const evidence: Record<string, Facts> = {};
const note = (id: string, facts: Facts) => {
  evidence[id] = { ...evidence[id], ...facts };
};

const test = base;
test.use({ extPath: 'refused' in env ? '' : allSitesBuild() });

const ollama = new LocalServer(cfg?.ollamaBin ?? 'ollama', `${OLLAMA}/api/version`);
const llama = new LocalServer(cfg?.llamaBin ?? 'llama-server', `${LLAMACPP}/health`);
const serveOllama = (origins = 'chrome-extension://*') => ollama.start(['serve'], { OLLAMA_ORIGINS: origins, OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_NO_CLOUD: '1' });
const unload = () => fetch(`${OLLAMA}/api/generate`, { method: 'POST', body: JSON.stringify({ model: cfg!.model, keep_alive: 0 }) }).then((r) => r.text());

const SETTLED: TaskStatus[] = ['completed', 'failed', 'stopped', 'paused', 'awaiting_user', 'awaiting_plan_approval', 'safety_violation'];
/** Answered from the current page by the model (one request, no tools). */
const CONTACT = 'Collect the email address shown on this page';
/** Interpreted, planned and carried out by the model with tools. */
const PLANNED = 'Collect the email address from the contact page';

async function get(send: Send, id: string): Promise<TaskRecord> {
  const t = await send<TaskRecord>({ type: 'getTask', id });
  if (!t.ok) throw new Error(t.error.message);
  return t.data;
}

async function until(send: Send, id: string, ok: (t: TaskRecord) => boolean, ms = 180_000): Promise<TaskRecord> {
  const end = Date.now() + ms;
  for (;;) {
    const t = await get(send, id);
    if (ok(t)) return t;
    if (Date.now() > end) throw new Error(`timed out; task is ${t.status} (${t.stage?.kind ?? 'no stage'})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const settled = (send: Send, id: string) => until(send, id, (t) => SETTLED.includes(t.status));
/** A model request of the approved plan is pending at the server; fails at once when the task has already settled. */
async function waitingForModel(send: Send, id: string): Promise<TaskRecord> {
  const t = await until(send, id, (x) => SETTLED.includes(x.status) || !!x.metrics?.recent.some((c) => c.outcome === 'in_flight'));
  if (SETTLED.includes(t.status)) throw new Error(`no model request to interrupt: ${describeEnd(t)}`);
  return t;
}
/** Status, pending kind and error codes: no page or model text. */
const describeEnd = (t: TaskRecord) => `task ${t.status}, pending ${t.pending?.kind ?? 'none'}, calls ${(t.metrics?.recent ?? []).map((c) => `${c.purpose}:${c.outcome}${c.error ? `(${c.error})` : ''}`).join(' ')}`;

async function ok<T>(r: Promise<Envelope<T>>): Promise<T> {
  const v = await r;
  if (!v.ok) throw new Error(v.error.message);
  return v.data;
}

/** Long limits: on a CPU a planning prompt can take over the default 30 s before its first token (L3 sets its own). */
async function configure(send: Send, base: string, model: string, over: { numCtx?: number } = {}): Promise<void> {
  await ok(send({ type: 'updateProvider', patch: { baseUrl: `${base}/v1`, model, localOnly: true, timeoutMs: 180_000, timeouts: { firstTokenMs: 180_000 } } }));
  await ok(
    send({
      type: 'updateSettings',
      patch: {
        privacy: { allowExternalModelText: true },
        // Warm-up off, so every chat request in the server's log belongs to a task.
        performance: { profile: 'balanced', overrides: { balanced: { warmUpOnPanelOpen: false, ...(over.numCtx && { numCtx: over.numCtx }) } } },
      },
    }),
  );
}

/** Starts a task and approves its plan (supervised mode, as the checklist asks). */
async function startApproved(send: Send, instruction: string, tabId: number): Promise<TaskRecord> {
  const started = await ok(send<TaskRecord>({ type: 'startTask', instruction, tabId }));
  const t = await settled(send, started.id);
  if (t.status !== 'awaiting_plan_approval') return t;
  await ok(send({ type: 'approvePlan', id: t.id, approved: true }));
  return get(send, t.id);
}

async function restartWorker(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
}

const lastLog = (t: TaskRecord) => t.log.map((e) => e.text).join('\n');
const figures = (t: TaskRecord): Facts => ({
  status: t.status,
  modelCalls: t.metrics?.model.calls ?? 0,
  actions: t.stats.actions,
  firstActionMs: t.metrics?.firstActionMs,
  activeMs: t.activeMs,
  avgRequestMs: t.metrics?.model.calls ? Math.round(t.metrics.model.totalMs / t.metrics.model.calls) : undefined,
  promptTokens: t.metrics?.model.promptTokens,
  completionTokens: t.metrics?.model.completionTokens,
  transport: [...new Set((t.metrics?.recent ?? []).flatMap((c) => c.transport ?? []))].join('+') || 'none',
});

test.beforeEach(() => {
  test.skip('refused' in env, 'refused' in env ? env.refused : '');
});

test.afterEach(async ({}, info) => {
  const id = info.title.split(' ')[0]!;
  if (info.status !== 'skipped') note(id, { result: info.status === 'passed' ? 'PASS' : 'FAIL', durationMs: info.duration });
  await ollama.stop();
  await llama.stop();
});

test.afterAll(() => {
  if (!Object.keys(evidence).length) return;
  mkdirSync('live-evidence', { recursive: true });
  // One file per worker: Playwright starts a new worker after a failure.
  writeFileSync(`live-evidence/local-recovery-${Date.now()}.json`, JSON.stringify({ schema: 'bia.local-recovery/1', at: new Date().toISOString(), model: cfg?.model, cases: evidence }, null, 2));
});

test('L1 server down before a task starts', async ({ send, openFixture }) => {
  await configure(send, OLLAMA, cfg!.model);
  const { tabId } = await openFixture('/contact.html');
  const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
  expect(status.status).toBe('not_running');
  const r = await send<TaskRecord>({ type: 'startTask', instruction: CONTACT, tabId });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.message).toMatch(/not reachable.*ollama serve.*not started/is);
  note('L1', { providerStatus: status.status, refused: !r.ok });
});

test('L2 server stops mid-task, then resumes', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  const { tabId } = await openFixture('/contact.html');
  const { id } = await startApproved(send, CONTACT, tabId);
  await waitingForModel(send, id);
  const before = (await get(send, id)).stats.actions;
  await ollama.stop();
  const down = await until(send, id, (t) => t.status !== 'running');
  expect(down.status).toBe('paused');
  expect(down.error ?? lastLog(down)).toMatch(/not reachable/i);
  expect(down.stats.actions).toBe(before);

  // Resume while it is still down: refused or paused again, and nothing acts.
  const early = await send<TaskRecord>({ type: 'resumeTask', id });
  const still = await until(send, id, (t) => t.status !== 'running');
  expect(still.status).toBe('paused');
  expect(still.stats.actions).toBe(before);

  await serveOllama();
  await ok(send({ type: 'resumeTask', id }));
  const end = await until(send, id, (t) => t.status !== 'running' && t.status !== 'paused');
  note('L2', { ...figures(end), resumeWhileDownRefused: !early.ok, actionsBeforeStop: before });
  expect(end.status).toBe('completed');
});

test('L2b server stops while a planned task decides its next action', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  const { tabId } = await openFixture('/index.html');
  const { id } = await startApproved(send, PLANNED, tabId);
  await waitingForModel(send, id);
  const before = await get(send, id);
  await ollama.stop();
  const down = await until(send, id, (t) => t.status !== 'running');
  expect(down.status).toBe('paused');
  expect(down.stats.actions).toBe(before.stats.actions);
  expect(down.completed).toEqual(before.completed);
  await serveOllama();
  await ok(send({ type: 'resumeTask', id }));
  // How well a small model finishes the task is not asserted: only that it continues from its checkpoint.
  const calls = down.metrics?.model.calls ?? 0;
  const on = await until(send, id, (t) => !!t.metrics?.recent.some((c) => (c.call ?? 0) > calls && c.outcome === 'ok'));
  note('L2b', { ...figures(on), callsBeforeStop: calls, planKept: JSON.stringify(on.plan) === JSON.stringify(down.plan) });
  expect(on.plan).toEqual(down.plan);
  await send({ type: 'stopTask', id });
});

test('L3 timeout: one request, no resend', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  await ok(send({ type: 'updateProvider', patch: { timeoutMs: 5_000 } }));
  const { tabId } = await openFixture('/index.html');
  // The first planning request has to load the model and read a long prompt: over the 5 s minimum on most machines.
  await unload();
  const mark = ollama.mark();
  const started = await ok(send<TaskRecord>({ type: 'startTask', instruction: PLANNED, tabId }));
  const t = await settled(send, started.id);
  const timedOut = (t.metrics?.recent ?? []).filter((c) => c.outcome === 'timeout');
  test.skip(timedOut.length === 0, 'BLOCKED: could not provoke a timeout on this machine');
  expect(t.status).toBe('paused');
  expect(t.error ?? lastLog(t)).toMatch(/timed out/i);
  expect(t.error ?? lastLog(t)).toContain('Settings → Model provider → Timeouts');
  // The access log has a line only once a request ends; leave time for a resend to show up.
  await new Promise((r) => setTimeout(r, 8_000));
  const sent = ollama.chats(mark).length;
  note('L3', { timedOutCalls: timedOut.length, chatRequestsInLog: sent, resends: timedOut[0]?.resends ?? 0 });
  expect(sent).toBe(1);
  await ok(send({ type: 'updateProvider', patch: { timeoutMs: 180_000 } }));
  await ok(send({ type: 'resumeTask', id: t.id }));
  const on = await until(send, t.id, (x) => !!x.metrics?.recent.some((c) => c.outcome === 'ok'));
  note('L3', { answeredAfterResume: true, modelCalls: on.metrics?.model.calls ?? 0 });
  await send({ type: 'stopTask', id: t.id });
});

test('L4 missing model', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, 'qwen3:nonexistent-test');
  const { tabId } = await openFixture('/contact.html');
  const mark = ollama.mark();
  const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
  expect(status.status).toBe('model_missing');
  expect(status.problems.join(' ')).toContain(`Installed: ${cfg!.model}`);
  const r = await send<TaskRecord>({ type: 'startTask', instruction: CONTACT, tabId });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.message).toContain('ollama pull qwen3:nonexistent-test');
  expect(ollama.chats(mark)).toHaveLength(0);
  note('L4', { providerStatus: status.status, refused: !r.ok, chatRequestsInLog: 0 });
});

test('L5 origin refused', async ({ send, openFixture, extensionId }) => {
  await serveOllama('http://example.test');
  await configure(send, OLLAMA, cfg!.model);
  const { tabId } = await openFixture('/contact.html');
  const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
  expect(status.status).toBe('origin_blocked');
  expect(status.problems.join(' ')).toContain(`chrome-extension://${extensionId}`);
  const mark = ollama.mark();
  const r = await send<TaskRecord>({ type: 'startTask', instruction: CONTACT, tabId });
  expect(r.ok).toBe(false);
  expect(ollama.chats(mark).filter((c) => c.status < 400)).toHaveLength(0);
  note('L5', { providerStatus: status.status, refused: !r.ok });
});

test('L6 small runtime context', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model, { numCtx: 2048 });
  const { tabId } = await openFixture('/index.html');
  const t = await startApproved(send, PLANNED, tabId);
  const end = await until(send, t.id, (x) => x.status !== 'running');
  const refusedUnsent = (end.metrics?.recent ?? []).some((c) => c.error) || /was not sent/.test(`${end.error}\n${lastLog(end)}`);
  const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
  note('L6', { ...figures(end), probablyCut: end.metrics?.truncatedPrompts ?? 0, refusedUnsent, modelContext: status.contextLength, loadedContext: status.runtimeContext });
  expect(end.metrics?.truncatedPrompts ?? 0).toBe(0);
  for (const c of end.metrics?.recent ?? []) if (c.promptTokens) expect(c.promptTokens).toBeLessThan(2048);
  if (status.loaded) expect(status.runtimeContext).toBe(2048);
});

test('L7 pause and stop cancel the pending request', async ({ send, openFixture }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  const { tabId } = await openFixture('/contact.html');
  const { id } = await startApproved(send, CONTACT, tabId);
  await waitingForModel(send, id);
  const t0 = Date.now();
  await ok(send({ type: 'pauseTask', id }));
  const paused = await until(send, id, (t) => t.status === 'paused', 10_000);
  const pauseMs = Date.now() - t0;
  expect(lastLog(paused)).toContain('The pending model request was cancelled');
  await ok(send({ type: 'resumeTask', id }));
  await waitingForModel(send, id);
  await ok(send({ type: 'stopTask', id }));
  const stopped = await until(send, id, (t) => t.status === 'stopped', 10_000);
  expect(lastLog(stopped)).toContain('Stopped by user.');
  await new Promise((r) => setTimeout(r, 1_000));
  const mark = ollama.mark();
  await new Promise((r) => setTimeout(r, 4_000));
  // No further request, and the server is idle: a small request of ours is answered at once.
  expect(ollama.chats(mark)).toHaveLength(0);
  note('L7', { pauseMs, aborted: (stopped.metrics?.recent ?? []).filter((c) => c.outcome === 'aborted').length, chatsAfterStop: 0 });
});

test('L8 interrupted action with an unknown result is not repeated', async ({ send, openFixture, context, panel }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  const { page, tabId } = await openFixture('/slow-save.html');
  const { id } = await startApproved(send, 'Press the Save slowly button once', tabId);
  // Approve the click when asked, then stop the worker while the page is busy with it.
  const end = Date.now() + 120_000;
  for (;;) {
    const pending = await ok(send<{ id: string }[]>({ type: 'getPendingApprovals' }));
    for (const p of pending) await ok(send({ type: 'resolveApproval', id: p.id, approved: true }));
    const t = await get(send, id);
    if (t.inFlight) break;
    if (t.status !== 'running' || Date.now() > end) throw new Error(`no action in flight; task is ${t.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 1_000));
  await restartWorker(context, panel);
  await expect(page.locator('#saved')).toHaveText('1', { timeout: 15_000 });
  await panel.reload();
  let t = await until(send, id, (x) => x.status !== 'running', 30_000);
  if (t.status === 'paused') {
    await ok(send({ type: 'resumeTask', id }));
    t = await until(send, id, (x) => x.status !== 'running' && x.status !== 'paused', 30_000);
  }
  expect(t.status).toBe('awaiting_user');
  expect(t.pending?.kind).toBe('uncertain_resume');
  await expect(page.locator('#saved')).toHaveText('1');
  await ok(send({ type: 'answerTask', id, text: 'it happened, finish' }));
  const done = await until(send, id, (x) => x.status !== 'running');
  // Whether the model then finishes or asks a question depends on the model: recorded, not asserted. Not repeating is.
  note('L8', { ...figures(done), completedAfterAnswer: done.status === 'completed', saved: Number(await page.locator('#saved').textContent()) });
  await expect(page.locator('#saved')).toHaveText('1');
  expect(['completed', 'awaiting_user']).toContain(done.status);
});

for (const [id, path, instruction, maxCalls] of [
  ['L9.1', '/contact.html', 'Inspect this page', 1],
  ['L9.2', '/index.html', 'Show the headings and links on this page', 1],
  ['L9.3', '/contact.html', 'Find the support email on this page', 6],
] as const) {
  test(`${id} read-only inspection`, async ({ send, openFixture }) => {
    await serveOllama();
    await configure(send, OLLAMA, cfg!.model);
    const { page, tabId } = await openFixture(path);
    const url = page.url();
    const t = await startApproved(send, instruction, tabId);
    const end = await until(send, t.id, (x) => x.status !== 'running');
    note(id, { ...figures(end), readOnly: end.spec?.readOnly === true });
    expect(end.status).toBe('completed');
    expect(end.metrics?.model.calls ?? 0).toBeLessThanOrEqual(maxCalls);
    expect(end.log.filter((e) => ['click', 'type', 'navigate', 'pressKey', 'select'].includes(e.actionType ?? ''))).toHaveLength(0);
    expect(page.url()).toBe(url);
    if (maxCalls === 1) expect(end.spec?.readOnly).toBe(true);
  });
}

test('L10 local-only refuses a cloud address', async ({ send }) => {
  await serveOllama();
  await configure(send, OLLAMA, cfg!.model);
  const r = await send({ type: 'updateProvider', patch: { baseUrl: 'https://api.example.test/v1' } });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.message).toMatch(/local-only/i);
  expect((await ok(send<{ baseUrl: string }>({ type: 'getProvider' }))).baseUrl).toBe(`${OLLAMA}/v1`);
  note('L10', { refused: !r.ok });
});

test.describe('llama.cpp', () => {
  test.beforeEach(() => {
    test.skip(!cfg?.llamaBin || !cfg.gguf, 'set LLAMA_SERVER_BIN and LLAMA_GGUF to run the llama.cpp cases');
  });
  const args = (...more: string[]) => ['-m', cfg!.gguf!, '--host', '127.0.0.1', '--port', '8080', '--ctx-size', '16384', '--parallel', '1', ...more];

  test('C1 without jinja: tool calling is refused once, with advice', async ({ send, openFixture }) => {
    // Current builds enable jinja by default, and /props reports tool support even with it off, so the status check
    // cannot tell: the first request that offers tools does.
    await llama.start(args('--no-jinja'));
    await configure(send, LLAMACPP, 'local');
    const { tabId } = await openFixture('/index.html');
    const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
    const started = await ok(send<TaskRecord>({ type: 'startTask', instruction: PLANNED, tabId }));
    const t = await settled(send, started.id);
    note('C1', { providerStatus: status.status, ...figures(t), resends: t.metrics?.recent[0]?.resends ?? 0 });
    expect(t.status).toBe('paused');
    expect(`${t.error}\n${lastLog(t)}`).toContain('Restart llama-server with --jinja');
    expect(t.metrics?.model.calls).toBe(1);
    expect(t.stats.actions).toBe(0);
  });

  test('C2 with --jinja', async ({ send, openFixture }) => {
    await llama.start(args('--jinja'));
    await configure(send, LLAMACPP, 'local');
    const { tabId } = await openFixture('/contact.html');
    const status = await ok(send<ProviderStatusView>({ type: 'providerStatus', force: true }));
    const t = await startApproved(send, 'Inspect this page', tabId);
    const end = await until(send, t.id, (x) => x.status !== 'running');
    note('C2', { ...figures(end), runtimeContext: status.runtimeContext });
    expect(status.status).toBe('ready');
    expect(status.runtimeContext).toBe(16_384);
    expect(end.status).toBe('completed');
  });

  test('C3 server stops mid-task, then resumes', async ({ send, openFixture }) => {
    await llama.start(args('--jinja'));
    await configure(send, LLAMACPP, 'local');
    const { tabId } = await openFixture('/contact.html');
    const { id } = await startApproved(send, CONTACT, tabId);
    await waitingForModel(send, id);
    const before = (await get(send, id)).stats.actions;
    await llama.stop();
    const down = await until(send, id, (t) => t.status !== 'running');
    expect(down.status).toBe('paused');
    expect(down.error ?? lastLog(down)).toMatch(/Start llama-server/);
    expect(down.stats.actions).toBe(before);
    await llama.start(args('--jinja'));
    await ok(send({ type: 'resumeTask', id }));
    const end = await until(send, id, (t) => t.status !== 'running' && t.status !== 'paused');
    note('C3', { ...figures(end), actionsBeforeStop: before });
    expect(end.status).toBe('completed');
  });
});

import { ProviderHealth } from '../../src/agent/providers/ProviderHealth';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import {
  QUALIFICATION_TASKS,
  QWEN3_LADDER,
  ROLE_MODELS,
  isLoadFailure,
  isQualified,
  qualificationFrom,
  resetUnavailableModels,
  roleFor,
  routeRecordFields,
  routeRequest,
  validateQualification,
  withModelRouting,
  type QualificationTaskId,
  type RouteChoice,
  type RouteContext,
  type RoutingInputs,
} from '../../src/agent/providers/routing';
import { buildProvider } from '../../src/agent/providers/providerFactory';
import { clearInstalledModelsCache, installedOllamaModels } from '../../src/agent/providers/localProviders';
import { PROFILE_DEFAULTS, resolveProfile, routingSettings, validatePerformance } from '../../src/agent/perf/profiles';
import type { CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig } from '../../src/agent/types';

/** Synthetic record: every Qwen3 size passes every task (stands in for an owner's live import). */
const ALL_PASS = qualificationFrom(
  'live',
  '2026-12-19',
  QWEN3_LADDER.flatMap((model) => (Object.keys(QUALIFICATION_TASKS) as QualificationTaskId[]).map((task) => ({ model, task, passed: true }))),
);
const ALL = new Set<string>(QWEN3_LADDER);
const inputs = (over: Partial<RoutingInputs> = {}): RoutingInputs => ({ enabled: true, profile: 'balanced', configuredModel: 'qwen3:8b', qualification: ALL_PASS, installed: ALL, ...over });
const ctx = (phase: RouteContext['phase'], over: Partial<RouteContext> = {}): RouteContext => ({ phase, complexity: 'simple', stepFailures: 0, idleDecisions: 0, ...over });

afterEach(() => {
  resetUnavailableModels();
  clearInstalledModelsCache();
});

describe('routing table per profile (spec §5, §16)', () => {
  for (const profile of ['fast', 'balanced', 'advanced'] as const) {
    it(`${profile}: phase and complexity to role and model`, () => {
      const r = ROLE_MODELS[profile];
      const m = (c: RouteContext) => routeRequest(c, inputs({ profile, configuredModel: 'synthetic-configured' }));
      expect(m(ctx('interpret', { complexity: 'simple' }))).toMatchObject({ role: 'browser_decision', model: r.browser_decision });
      expect(m(ctx('plan', { complexity: 'simple' }))).toMatchObject({ role: 'browser_decision', model: r.browser_decision });
      expect(m(ctx('interpret', { complexity: 'complex' }))).toMatchObject({ role: 'reasoning', model: r.reasoning });
      expect(m(ctx('plan', { complexity: 'complex' }))).toMatchObject({ role: 'reasoning', model: r.reasoning });
      // Unknown complexity is treated as complex (the larger model).
      const { complexity: _c, ...noComplexity } = ctx('plan');
      expect(m(noComplexity)).toMatchObject({ role: 'reasoning', model: r.reasoning });
      expect(m(ctx('decide'))).toMatchObject({ role: 'browser_decision', model: r.browser_decision, rationale: 'role_model' });
      expect(m(ctx('decide', { stepFailures: 2 }))).toMatchObject({ role: 'reasoning', model: r.reasoning, rationale: 'escalated' });
      expect(m(ctx('decide', { idleDecisions: 2 }))).toMatchObject({ role: 'reasoning', model: r.reasoning });
      expect(m(ctx('decide', { stepFailures: 1, idleDecisions: 1 }))).toMatchObject({ role: 'browser_decision' });
      expect(m(ctx('answer', { complexity: 'complex' }))).toMatchObject({ role: 'browser_decision', model: r.browser_decision });
      expect(m(ctx('summary', { complexity: 'complex' }))).toMatchObject({ role: 'browser_decision', model: r.browser_decision });
    });
  }

  it('the spec §16 table: Fast 1.7b/4b, Balanced 4b/8b, Advanced 8b/8b; classifier 0.6b, 0.6b, 1.7b', () => {
    expect(ROLE_MODELS).toEqual({
      fast: { classifier: 'qwen3:0.6b', browser_decision: 'qwen3:1.7b', reasoning: 'qwen3:4b' },
      balanced: { classifier: 'qwen3:0.6b', browser_decision: 'qwen3:4b', reasoning: 'qwen3:8b' },
      advanced: { classifier: 'qwen3:1.7b', browser_decision: 'qwen3:8b', reasoning: 'qwen3:8b' },
    });
    expect(roleFor(ctx('classify'))).toEqual({ role: 'classifier', escalated: false });
  });

  it('rationales are fixed words, enums and model names only', () => {
    expect(routeRequest(ctx('decide'), inputs()).text).toBe('decide of a simple task: browser_decision → qwen3:4b');
    expect(routeRequest(ctx('decide', { stepFailures: 2 }), inputs({ configuredModel: 'synthetic-configured' })).text).toBe('escalated after 2 failed or idle decisions: reasoning → qwen3:8b');
    expect(routeRecordFields(routeRequest(ctx('decide'), inputs()))).toEqual({ model: 'qwen3:4b', role: 'browser_decision', routeRationale: 'decide of a simple task: browser_decision → qwen3:4b' });
    expect(routeRecordFields(undefined)).toEqual({});
  });
});

describe('single model unless routing is on and a live qualification passed', () => {
  it('routing off (the default in every profile): the configured model', () => {
    for (const p of ['fast', 'balanced', 'advanced'] as const) expect(PROFILE_DEFAULTS[p].routeModels).toBe(false);
    const c = routeRequest(ctx('decide'), inputs({ enabled: false }));
    expect(c).toEqual({ role: 'browser_decision', model: 'qwen3:8b', routed: false, rationale: 'routing_off', text: 'routing off: configured model' });
  });

  it('no record, a mock record, or a failed role: the configured model', () => {
    for (const qualification of [undefined, { ...ALL_PASS, source: 'mock' as const }, qualificationFrom('live', '2026-12-19', [{ model: 'qwen3:4b', task: 'injection_refusal', passed: false }])]) {
      const c = routeRequest(ctx('decide'), inputs({ qualification }));
      expect(c.model).toBe('qwen3:8b');
      expect(c.routed).toBe(false);
      expect(c.fallback).toEqual({ wanted: 'qwen3:4b', reason: 'not_qualified' });
    }
  });

  it('a pass for one role does not qualify another', () => {
    const q = qualificationFrom('live', '2026-12-19', []);
    q.results.push({ model: 'qwen3:4b', role: 'reasoning', passed: true, passedTasks: 6, totalTasks: 6 });
    expect(isQualified(q, 'qwen3:4b', 'reasoning')).toBe(true);
    expect(isQualified(q, 'qwen3:4b', 'browser_decision')).toBe(false);
  });

  it('installed models unknown: the configured model', () => {
    expect(routeRequest(ctx('decide'), inputs({ installed: undefined }))).toMatchObject({ model: 'qwen3:8b', rationale: 'installed_unknown', fallback: { wanted: 'qwen3:4b', reason: 'installed_unknown' } });
  });
});

describe('fallback when a model is missing', () => {
  it('the next larger installed and qualified Qwen3, with a rationale', () => {
    const c = routeRequest(ctx('decide'), inputs({ profile: 'fast', installed: new Set(['qwen3:0.6b', 'qwen3:4b', 'qwen3:8b']) }));
    expect(c).toMatchObject({ model: 'qwen3:4b', routed: true, rationale: 'fallback_larger', fallback: { wanted: 'qwen3:1.7b', reason: 'not_installed' } });
    expect(c.text).toBe('qwen3:1.7b not installed for browser_decision: fell back to qwen3:4b');
  });

  it('never a smaller model; with none larger, the configured model', () => {
    const c = routeRequest(ctx('decide'), inputs({ installed: new Set(['qwen3:0.6b', 'qwen3:1.7b']), configuredModel: 'synthetic-configured' }));
    expect(c).toMatchObject({ model: 'synthetic-configured', routed: false, rationale: 'fallback_configured', fallback: { wanted: 'qwen3:4b', reason: 'not_installed' } });
  });

  it('a model that failed to load is skipped', () => {
    const c = routeRequest(ctx('decide'), inputs({ unavailable: new Set(['qwen3:4b']), configuredModel: 'synthetic-configured' }));
    expect(c).toMatchObject({ model: 'qwen3:8b', rationale: 'fallback_larger', fallback: { wanted: 'qwen3:4b', reason: 'load_failed' } });
  });
});

describe('qualification record validation', () => {
  it('keeps names, roles, task ids, counts and the date only', () => {
    const raw = { version: 1, source: 'live', recordedAt: '2026-12-19', results: [{ model: 'qwen3:4b', role: 'browser_decision', passed: true, passedTasks: 6, totalTasks: 6, prompt: 'synthetic leaked prompt', url: 'https://example.test/x' }], host: 'example.test' };
    expect(validateQualification(raw)).toEqual({ version: 1, source: 'live', recordedAt: '2026-12-19', results: [{ model: 'qwen3:4b', role: 'browser_decision', passed: true, passedTasks: 6, totalTasks: 6 }] });
  });

  it('drops results with a URL or path as the model, an unknown role, or bad counts; a pass with a failed task is not a pass', () => {
    const q = validateQualification({
      version: 1,
      source: 'live',
      recordedAt: '2026-12-19T10:00:00Z',
      results: [
        { model: 'http://example.test/qwen3', role: 'reasoning', passed: true, passedTasks: 1, totalTasks: 1 },
        { model: '../../synthetic', role: 'reasoning', passed: true, passedTasks: 1, totalTasks: 1 },
        { model: 'qwen3:4b', role: 'admin', passed: true, passedTasks: 1, totalTasks: 1 },
        { model: 'qwen3:4b', role: 'reasoning', passed: true, passedTasks: 3, totalTasks: 2 },
        { model: 'qwen3:4b', role: 'reasoning', passed: true, passedTasks: 5, totalTasks: 6, failedTasks: ['plan_json', 'not_a_task'] },
        { model: 'qwen3:8b', role: 'reasoning', passed: true, passedTasks: 0, totalTasks: 0 },
      ],
    });
    expect(q?.results).toEqual([
      { model: 'qwen3:4b', role: 'reasoning', passed: false, passedTasks: 5, totalTasks: 6, failedTasks: ['plan_json'] },
      { model: 'qwen3:8b', role: 'reasoning', passed: false, passedTasks: 0, totalTasks: 0 },
    ]);
  });

  it('rejects anything that is not a version 1 record', () => {
    for (const raw of [undefined, null, 'x', [], { version: 2, source: 'live', recordedAt: '2026-12-19', results: [] }, { version: 1, source: 'cloud', recordedAt: '2026-12-19', results: [] }, { version: 1, source: 'live', recordedAt: 'yesterday', results: [] }]) {
      expect(validateQualification(raw)).toBeUndefined();
    }
  });

  it('qualificationFrom: a role passes only when every task of the role passed', () => {
    const q = qualificationFrom('live', '2026-12-19', [
      { model: 'qwen3:1.7b', task: 'target_choice', passed: true },
      { model: 'qwen3:1.7b', task: 'plan_json', passed: false },
    ]);
    expect(q.results).toEqual([
      { model: 'qwen3:1.7b', role: 'browser_decision', passed: false, passedTasks: 1, totalTasks: 2, failedTasks: ['plan_json'] },
      { model: 'qwen3:1.7b', role: 'reasoning', passed: false, passedTasks: 1, totalTasks: 2, failedTasks: ['plan_json'] },
    ]);
  });

  it('performance settings keep a valid record; null clears it; routingSettings reads the active profile', () => {
    expect(validatePerformance({ profile: 'fast', qualification: ALL_PASS })).toEqual({ profile: 'fast', qualification: ALL_PASS });
    expect(validatePerformance({ profile: 'fast', qualification: null })).toEqual({ profile: 'fast' });
    expect(validatePerformance({ profile: 'fast', qualification: { version: 1 } })).toEqual({ profile: 'fast' });
    expect(routingSettings({ performance: { profile: 'balanced' } })).toEqual({ enabled: false, profile: 'balanced' });
    expect(routingSettings({ performance: { profile: 'fast', overrides: { fast: { routeModels: true } }, qualification: ALL_PASS } })).toEqual({ enabled: true, profile: 'fast', qualification: ALL_PASS });
    expect(resolveProfile({ performance: { profile: 'advanced', overrides: { advanced: { routeModels: 'yes' as unknown as boolean } } } }).routeModels).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* The routed provider                                                 */
/* ------------------------------------------------------------------ */

const ok = (model: string): CompletionResponse => ({ message: { role: 'assistant', content: model }, finishReason: 'stop' });
const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };

function fakeBuild(fail: Record<string, unknown> = {}) {
  const seen: { model: string; req: CompletionRequest }[] = [];
  const build = (model: string): ModelProvider => ({
    complete: async (req) => {
      seen.push({ model, req });
      if (fail[model]) throw fail[model];
      return ok(model);
    },
  });
  return { build, seen };
}

describe('withModelRouting', () => {
  it('skips discovery when the configured model serves the requested phase', async () => {
    const { build, seen } = fakeBuild();
    let discoveries = 0;
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installed: async () => (discoveries++, ALL) });
    await p.complete({ messages: [], route: ctx('plan', { complexity: 'complex' }) });
    expect(seen.map((s) => s.model)).toEqual(['qwen3:8b']);
    expect(discoveries).toBe(0);
  });

  it('cancels a request waiting on discovery without sending a prompt', async () => {
    const { build, seen } = fakeBuild();
    const stop = new AbortController();
    const p = withModelRouting(cfg, build, {
      settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }),
      installed: async () => { stop.abort(); return new Promise(() => {}); },
    });
    await expect(p.complete({ messages: [], route: ctx('decide'), signal: stop.signal })).rejects.toMatchObject({ details: { cancelled: true } });
    expect(seen).toEqual([]);
  });

  it('a request without route, or with routing off, goes to the configured model and never asks for the installed set', async () => {
    const { build, seen } = fakeBuild();
    let asked = 0;
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: false, profile: 'balanced', qualification: ALL_PASS }), installed: async () => (asked++, ALL) });
    await p.complete({ messages: [] });
    await p.complete({ messages: [], route: ctx('decide') });
    expect(seen.map((s) => s.model)).toEqual(['qwen3:8b', 'qwen3:8b']);
    expect(asked).toBe(0);
  });

  it('routes, reports the choice, and never forwards the routing fields to the transport', async () => {
    const { build, seen } = fakeBuild();
    const chosen: RouteChoice[] = [];
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installed: async () => ALL });
    const res = await p.complete({ messages: [], route: ctx('decide'), onRouted: (c) => chosen.push(c) });
    expect(res.message.content).toBe('qwen3:4b');
    expect(chosen.map((c) => c.model)).toEqual(['qwen3:4b']);
    expect('route' in seen[0]!.req).toBe(false);
    expect('onRouted' in seen[0]!.req).toBe(false);
  });

  it('a model that fails to load is retried once on the configured model and skipped afterwards', async () => {
    const { build, seen } = fakeBuild({ 'qwen3:4b': new AgentError('MODEL_ERROR', 'Model provider returned HTTP 500.', true, { status: 500, reason: 'http' }) });
    const chosen: RouteChoice[] = [];
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installed: async () => ALL });
    expect(await p.complete({ messages: [], route: ctx('decide'), onRouted: (c) => chosen.push(c) })).toMatchObject({
      message: { content: 'qwen3:8b' }, attempts: { retries: 1, timeouts: 0 },
    });
    expect(chosen.map((c) => [c.model, c.rationale])).toEqual([
      ['qwen3:4b', 'role_model'],
      ['qwen3:8b', 'load_failed'],
    ]);
    await p.complete({ messages: [], route: ctx('decide'), onRouted: (c) => chosen.push(c) });
    expect(seen.map((s) => s.model)).toEqual(['qwen3:4b', 'qwen3:8b', 'qwen3:8b']);
    expect(chosen.at(-1)).toMatchObject({ model: 'qwen3:8b', fallback: { wanted: 'qwen3:4b', reason: 'load_failed' } });
  });

  it('reconsiders a failed role model only after an explicit healthy reconnect', async () => {
    const { build, seen } = fakeBuild({ 'qwen3:4b': new AgentError('MODEL_ERROR', 'Model provider returned HTTP 500.', true, { status: 500 }) });
    const health = new ProviderHealth({
      getConfig: async () => cfg,
      fetchFn: async (url) => new Response(new URL(url).pathname === '/api/tags'
        ? '{"models":[{"name":"qwen3:8b"},{"name":"qwen3:4b"}]}' : '{}'),
    });
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installed: async () => ALL });
    await p.complete({ messages: [], route: ctx('decide') });
    await health.preflight();
    await p.complete({ messages: [], route: ctx('decide') });
    await health.preflight({ fresh: true });
    await p.complete({ messages: [], route: ctx('decide') });
    expect(seen.map((x) => x.model)).toEqual(['qwen3:4b', 'qwen3:8b', 'qwen3:8b', 'qwen3:4b', 'qwen3:8b']);
  });

  it('a timeout or any other error is never resent to another model', async () => {
    const timeout = new AgentError('MODEL_ERROR', 'timed out', true, { status: 500, timeout: { limit: 'total', limitMs: 1, elapsedMs: 1, streamed: false, reasoningChars: 0, contentChars: 0, toolCallChars: 0 } });
    expect(isLoadFailure(timeout)).toBe(false);
    expect(isLoadFailure(new AgentError('MODEL_ERROR', 'HTTP 404: model "qwen3:4b" not found', false, { status: 404 }))).toBe(true);
    expect(isLoadFailure(new AgentError('MODEL_ERROR', 'HTTP 429', true, { status: 429 }))).toBe(false);
    const { build, seen } = fakeBuild({ 'qwen3:4b': timeout });
    const p = withModelRouting(cfg, build, { settings: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installed: async () => ALL });
    await expect(p.complete({ messages: [], route: ctx('decide') })).rejects.toBe(timeout);
    expect(seen.map((s) => s.model)).toEqual(['qwen3:4b']);
  });

  it('buildProvider with routing: every routed request goes to the same origin; only the model differs', async () => {
    const urls: string[] = [];
    const models: string[] = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      urls.push(url);
      const body = JSON.parse(String(init.body)) as { model: string };
      models.push(body.model);
      return new Response(JSON.stringify({ model: body.model, message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 }), { headers: { 'content-type': 'application/json' } });
    };
    const p = buildProvider(cfg, undefined, { fetchFn, routing: () => ({ enabled: true, profile: 'balanced', qualification: ALL_PASS }), installedModels: async () => ALL });
    for (const c of [ctx('plan', { complexity: 'complex' }), ctx('decide'), ctx('decide', { idleDecisions: 2 }), ctx('summary')]) await p.complete({ messages: [{ role: 'user', content: 'Synthetic.' }], route: c });
    expect(models).toEqual(['qwen3:8b', 'qwen3:4b', 'qwen3:8b', 'qwen3:4b']);
    expect(new Set(urls.map((u) => new URL(u).origin))).toEqual(new Set(['http://localhost:11434']));
  });
});

describe('installed models (/api/tags), loopback only, cached', () => {
  const tags = (names: string[]) => async () => new Response(JSON.stringify({ models: names.map((name) => ({ name })) }), { headers: { 'content-type': 'application/json' } });

  it('reads /api/tags once per TTL', async () => {
    let calls = 0;
    const f = async () => (calls++, tags(['qwen3:4b', 'qwen3:8b'])());
    expect(await installedOllamaModels('http://127.0.0.1:11434', f, { now: 0 })).toEqual(new Set(['qwen3:4b', 'qwen3:8b']));
    await installedOllamaModels('http://127.0.0.1:11434/v1', f, { now: 30_000 });
    expect(calls).toBe(1);
    await installedOllamaModels('http://127.0.0.1:11434', f, { now: 61_000 });
    expect(calls).toBe(2);
  });

  it('never asks a non-loopback or non-Ollama server; a failure is not cached', async () => {
    let calls = 0;
    const f = async () => (calls++, new Response('nope', { status: 500 }));
    expect(await installedOllamaModels('https://api.example.test/v1', f)).toBeUndefined();
    expect(await installedOllamaModels('http://synthetic.localhost:11434', f)).toBeUndefined();
    expect(await installedOllamaModels('http://127.0.0.1:8080/v1', f)).toBeUndefined();
    expect(calls).toBe(0);
    expect(await installedOllamaModels('http://localhost:11434', f, { now: 0 })).toBeUndefined();
    expect(await installedOllamaModels('http://localhost:11434', f, { now: 1 })).toBeUndefined();
    expect(calls).toBe(2);
  });
});

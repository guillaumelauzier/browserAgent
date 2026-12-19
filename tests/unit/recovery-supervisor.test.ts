import { describe, expect, it } from 'vitest';
import { classifyActionResult, classifyProviderError } from '../../src/agent/recovery/failureTaxonomy';
import { DEFAULT_RECOVERY_LIMITS, RecoverySupervisor, providerEscalation, sameEffect, type RecoveryLedger } from '../../src/agent/recovery/RecoverySupervisor';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { requestToolCall } from '../../src/agent/llm';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError } from '../../src/shared/types/results';
import { el, fail, ok } from '../agent/helpers';

const click: BrowserAction = { type: 'click', target: { ref: 'e7' } };
const typeText: BrowserAction = { type: 'type', target: { ref: 'e2' }, text: 'hello', pressEnter: true };
const nav: BrowserAction = { type: 'navigate', url: 'https://site.test/' };
const step = (o: Partial<{ attempt: number; consecutiveFailures: number; stepReplans: number }> = {}) => ({ stepKey: 's1', attempt: 1, consecutiveFailures: 1, stepReplans: 0, summary: 'Click "Pay"', now: 5, ...o });

describe('failure taxonomy (M8)', () => {
  it('classifies refusals before execution as having no effect', () => {
    for (const [code, cls] of [
      ['TARGET_NOT_FOUND', 'targeting'],
      ['AMBIGUOUS_TARGET', 'targeting'],
      ['STALE_REF', 'targeting'],
      ['PERMISSION_REQUIRED', 'permission'],
      ['POLICY_BLOCKED', 'policy'],
      ['TAB_NOT_OWNED', 'policy'],
      ['APPROVAL_REJECTED', 'user_decision'],
      ['APPROVAL_STALE', 'stale_approval'],
      ['TAB_NOT_FOUND', 'tab_gone'],
      ['RESTRICTED_PAGE', 'restricted_page'],
      ['BUDGET_EXCEEDED', 'budget'],
    ] as const) {
      const c = classifyActionResult(fail(click, code))!;
      expect([code, c.class, c.effect]).toEqual([code, cls, 'none']);
    }
    expect(classifyActionResult(ok(click))).toBeNull();
  });

  it('marks a timeout or lost page of a non-idempotent action as an uncertain effect that is not safe to retry', () => {
    for (const code of ['TIMEOUT', 'CONTENT_SCRIPT_UNAVAILABLE', 'INTERNAL', 'NAVIGATION_FAILED']) {
      for (const a of [click, typeText]) {
        const c = classifyActionResult(fail(a, code, true))!;
        expect(c).toMatchObject({ class: 'uncertain_effect', effect: 'possible', retrySafe: false });
      }
    }
  });

  it('treats the same failures of idempotent actions as transient', () => {
    expect(classifyActionResult(fail(nav, 'TIMEOUT', true))).toMatchObject({ class: 'transient', tier: 'deterministic', retrySafe: true });
    expect(classifyActionResult(fail(nav, 'NAVIGATION_FAILED'))).toMatchObject({ class: 'navigation', retrySafe: true });
    expect(classifyActionResult(fail({ type: 'type', target: { ref: 'e2' }, text: 'x' }, 'TIMEOUT', true))).toMatchObject({ class: 'transient' });
  });

  it('classifies provider failures from typed details, never from a model', () => {
    const e = (details: Record<string, unknown>, msg = 'x', code: 'MODEL_ERROR' | 'PROVIDER_NOT_CONFIGURED' = 'MODEL_ERROR') => classifyProviderError(new AgentError(code, msg, true, details)).class;
    expect(e({ reason: 'offline' })).toBe('provider_offline');
    expect(e({ reason: 'timeout' })).toBe('provider_timeout');
    expect(e({ reason: 'cancelled', cancelled: true })).toBe('provider_cancelled');
    expect(e({ reason: 'http', status: 401 })).toBe('provider_auth');
    expect(e({ reason: 'http', status: 404 })).toBe('provider_missing_model');
    expect(e({ reason: 'http', status: 429 })).toBe('provider_rate_limited');
    expect(e({ reason: 'http', status: 400 }, 'HTTP 400. the request exceeds the available context size, try increasing it')).toBe('provider_context_overflow');
    expect(e({ reason: 'http', status: 400 }, "This model's maximum context length is 8192 tokens")).toBe('provider_context_overflow');
    expect(e({ reason: 'http', status: 503 })).toBe('provider_unavailable');
    expect(e({ reason: 'invalid_json' })).toBe('provider_invalid_output');
    expect(e({ reason: 'invalid_output' })).toBe('provider_invalid_output');
    expect(e({}, 'x', 'PROVIDER_NOT_CONFIGURED')).toBe('provider_not_configured');
    expect(classifyProviderError(new Error('boom')).class).toBe('internal');
    // Model requests never touch the page.
    expect(classifyProviderError(new AgentError('MODEL_ERROR', 'x', true, { reason: 'timeout' })).effect).toBe('none');
  });
});

describe('RecoverySupervisor (M8)', () => {
  const sup = new RecoverySupervisor();

  it('tier 1: retries only idempotent actions, a bounded number of times', () => {
    const l: RecoveryLedger = { replans: 0 };
    expect(sup.afterResult(fail(nav, 'TIMEOUT', true), step({ attempt: 1 }), l).decision).toMatchObject({ kind: 'retry', delayMs: 400 });
    expect(sup.afterResult(fail(nav, 'TIMEOUT', true), step({ attempt: 2 }), l).decision).toMatchObject({ kind: 'retry' });
    expect(sup.afterResult(fail(nav, 'TIMEOUT', true), step({ attempt: 3 }), l).decision).toMatchObject({ kind: 'reselect' });
    expect(sup.afterResult(fail(click, 'TIMEOUT', true), step(), l).decision).not.toMatchObject({ kind: 'retry' });
    expect(sup.afterResult(fail(click, 'TARGET_OCCLUDED', true), step(), l).decision).toMatchObject({ kind: 'reselect' });
  });

  it('records an action with an unknown outcome and tells the model not to repeat it', () => {
    const l: RecoveryLedger = { replans: 0 };
    const r = { ...fail(click, 'TIMEOUT', true), target: el({ ref: 'e7', role: 'button', name: 'Pay now' }) };
    const out = sup.afterResult(r, step(), l);
    expect(out.classification?.class).toBe('uncertain_effect');
    expect(out.decision).toMatchObject({ kind: 'reselect', note: expect.stringMatching(/UNKNOWN.*do NOT repeat/) });
    expect(l.uncertain).toMatchObject({ stepKey: 's1', code: 'TIMEOUT', target: { role: 'button', name: 'Pay now' }, summary: 'Click "Pay"' });
  });

  it('rejects an unsafe recovery: the same action again after an uncertain attempt goes to the user', () => {
    const l: RecoveryLedger = { replans: 0 };
    sup.afterResult({ ...fail(click, 'TIMEOUT', true), target: el({ ref: 'e7', role: 'button', name: 'Pay now' }) }, step(), l);
    // Same ref.
    expect(sup.vet(click, l)).toMatchObject({ kind: 'ask_user', question: expect.stringContaining('may already have happened') });
    // A new snapshot gave the button another ref: still recognised by role and name.
    const lookup = (ref: string) => (ref === 'e19' ? { role: 'button', name: 'Pay  NOW' } : undefined);
    expect(sup.vet({ type: 'click', target: { ref: 'e19' } }, l, lookup)).toMatchObject({ kind: 'ask_user' });
    expect(sup.vet({ type: 'click', target: { role: 'button', name: 'pay now' } }, l)).toMatchObject({ kind: 'ask_user' });
    // Different element, observing, or a different kind of action: allowed.
    expect(sup.vet({ type: 'click', target: { ref: 'e20' } }, l, () => ({ role: 'link', name: 'Receipt' }))).toBeNull();
    expect(sup.vet({ type: 'extractText' }, l)).toBeNull();
    expect(sup.vet({ type: 'type', target: { ref: 'e7' }, text: 'x' }, l)).toBeNull();
    // Nothing uncertain: nothing to reject.
    expect(sup.vet(click, { replans: 0 })).toBeNull();
  });

  it('compares typed text and keys, not only the target', () => {
    expect(sameEffect(typeText, undefined, { ...typeText, text: 'other' })).toBe(false);
    expect(sameEffect(typeText, undefined, { ...typeText, tabId: 4, timeoutMs: 100 } as BrowserAction)).toBe(true);
    expect(sameEffect({ type: 'pressKey', key: 'Enter' } as BrowserAction, undefined, { type: 'pressKey', key: 'Enter' } as BrowserAction)).toBe(true);
  });

  it('tier 2: bounds replanning per step and per task, then escalates', () => {
    const l: RecoveryLedger = { replans: 0 };
    let stepReplans = 0;
    for (let i = 0; i < DEFAULT_RECOVERY_LIMITS.maxReplansPerStep; i++) {
      const o = sup.afterResult(fail(click, 'TARGET_NOT_FOUND'), step({ stepReplans }), l);
      expect(o.decision?.kind).toBe('reselect');
      expect(o.countedReplan).toBe(true);
      stepReplans++;
    }
    expect(sup.afterResult(fail(click, 'TARGET_NOT_FOUND'), step({ stepReplans }), l).decision).toMatchObject({ kind: 'ask_user', question: expect.stringContaining('different approaches') });

    const tight = new RecoverySupervisor({ ...DEFAULT_RECOVERY_LIMITS, maxReplansPerTask: 2 });
    const t: RecoveryLedger = { replans: 2 };
    expect(tight.afterResult(fail(click, 'STALE_REF'), step(), t).decision).toMatchObject({ kind: 'ask_user', question: expect.stringContaining('limit for one task') });
    // Without a ledger (stateless callers) nothing is counted.
    expect(sup.afterResult(fail(click, 'STALE_REF'), step({ stepReplans: 99 })).decision).toMatchObject({ kind: 'reselect' });
  });

  it('tier 3: permission, user rejection, budget and repeated failure go to the user', () => {
    const l: RecoveryLedger = { replans: 0 };
    expect(sup.afterResult(fail(click, 'PERMISSION_REQUIRED', false, { url: 'https://a.test' }), step(), l).decision).toMatchObject({ kind: 'ask_user', question: expect.stringMatching(/access to a\.test\./) });
    expect(sup.afterResult(fail(click, 'APPROVAL_REJECTED'), step(), l).decision).toMatchObject({ kind: 'ask_user' });
    expect(sup.afterResult(fail(click, 'BUDGET_EXCEEDED'), step(), l).decision).toMatchObject({ kind: 'ask_user' });
    expect(sup.afterResult(fail(nav, 'TIMEOUT', true), step({ consecutiveFailures: 4 }), l).decision).toMatchObject({ kind: 'ask_user' });
    expect(l.replans).toBe(0);
  });
});

describe('provider escalation (M8)', () => {
  it('explains local server failures with specific advice, and always pauses', () => {
    const ollama = { kind: 'ollama' as const, baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' };
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'Cannot reach the model provider: fetch failed', true, { reason: 'offline' }), ollama).message).toMatch(/Ollama is not reachable at http:\/\/localhost:11434\/v1.*ollama serve.*paused/);
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'HTTP 404', false, { reason: 'http', status: 404 }), ollama).message).toContain('ollama pull qwen2.5:7b');
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'timed out', true, { reason: 'timeout' }), ollama).message).toMatch(/Ollama did not answer in time.*Timeouts/);
    const first = { limit: 'first_token' as const, limitMs: 30_000, elapsedMs: 30_000, streamed: true, reasoningChars: 0, contentChars: 0, toolCallChars: 0 };
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'No answer', true, { reason: 'timeout', timeout: first }), ollama).message).toMatch(/Nothing arrived within 30 s.*loading or reading the prompt.*ollama ps/);
    const long = { ...first, limit: 'total' as const, limitMs: 60_000, elapsedMs: 60_000, firstTokenMs: 2_000, reasoningChars: 9_000 };
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'timed out', true, { reason: 'timeout', timeout: long }), ollama).message).toMatch(/still arriving \(9,000 characters of reasoning, 0 of answer\)/);
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'timed out', true, { reason: 'timeout', timeout: { ...first, limit: 'total' as const, streamed: false } }), ollama).message).toMatch(/not streamed/);
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'bad', true, { reason: 'invalid_output' }), { kind: 'llamacpp' as const, model: 'm' }).message).toMatch(/not proof that the model lacks tool calling.*Test tool calling/);
    expect(providerEscalation(new AgentError('MODEL_ERROR', 'HTTP 401', false, { reason: 'http', status: 401 })).message).toMatch(/API key.*paused/);
  });
});

describe('provider error reasons (M8)', () => {
  const cfg = (timeoutMs = 50) => ({ baseUrl: 'http://localhost:11434/v1', model: 'm', supportsVision: false, timeoutMs });

  it('does not resend a timed-out request to a local server', async () => {
    let calls = 0;
    const hang = (_u: string, init: RequestInit) => {
      calls++;
      return new Promise<Response>((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    const local = new OpenAICompatibleProvider(cfg(), undefined, hang, 2, false);
    await expect(local.complete({ messages: [] })).rejects.toMatchObject({ details: { reason: 'timeout' } });
    expect(calls).toBe(1);
  });

  it('tags offline, HTTP and invalid output errors', async () => {
    const offline = new OpenAICompatibleProvider(cfg(), undefined, async () => Promise.reject(new TypeError('Failed to fetch')), 0);
    await expect(offline.complete({ messages: [] })).rejects.toMatchObject({ details: { reason: 'offline' } });
    const notFound = new OpenAICompatibleProvider(cfg(), undefined, async () => new Response('{"error":"model \\"m\\" not found"}', { status: 404 }), 0);
    await expect(notFound.complete({ messages: [] })).rejects.toMatchObject({ details: { reason: 'http', status: 404 } });
    const junk = new OpenAICompatibleProvider(cfg(), undefined, async () => new Response('not json', { status: 200 }), 0);
    await expect(junk.complete({ messages: [] })).rejects.toMatchObject({ details: { reason: 'invalid_json' } });
    const chatty = { complete: async () => ({ finishReason: 'stop' as const, message: { role: 'assistant' as const, content: 'I would click it.' } }) };
    await expect(requestToolCall({ provider: chatty, messages: [], tools: [{ name: 't', description: 'd', parameters: {} }], parse: () => 1, maxCorrections: 0 })).rejects.toMatchObject({ details: { reason: 'invalid_output', finishReason: 'stop' } });
  });
});

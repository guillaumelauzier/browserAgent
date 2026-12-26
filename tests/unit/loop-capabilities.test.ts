import { describe, expect, it } from 'vitest';
import { capability, dispatchHold, observeInspection, observePublication, resetBlocked, setCapability } from '../../src/research/loop/capabilities';
import type { LoopProject } from '../../src/research/loop/types';

const project = (): LoopProject => ({
  id: 'p1',
  config: { projectName: 'X', coordinatorUrl: 'https://chatgpt.com/c/x', agents: { perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: true } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 60_000 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
  status: 'running',
  phase: 'researching',
  sessionChecks: {},
  tabs: {},
  corrections: 0,
  autoContinue: true,
  createdAt: 0,
  updatedAt: 0,
});
const ok = { composer: { found: true, length: 0 } };

describe('capabilities', () => {
  it('start unknown and only change on new evidence', () => {
    const p = project();
    expect(capability(p, 'gemini', 'drive_publish').state).toBe('unknown');
    expect(setCapability(p, 'gemini', 'ui', 'available', 'seen', 1)).toBe(true);
    expect(setCapability(p, 'gemini', 'ui', 'available', 'seen', 2)).toBe(false);
    expect(capability(p, 'gemini', 'ui')).toEqual({ state: 'available', evidence: 'seen', at: 1 });
  });

  it('read sign-in, usage limits and missing controls from the page', () => {
    const p = project();
    observeInspection(p, 'gemini', { ...ok, blocker: { kind: 'login', message: 'Signed out' } }, 10);
    expect(capability(p, 'gemini', 'session_access').state).toBe('blocked');
    observeInspection(p, 'gemini', { ...ok, blocker: { kind: 'rate_limit', message: 'Limit reached' } }, 20, 1_000);
    expect(capability(p, 'gemini', 'session_access').state).toBe('available');
    expect(capability(p, 'gemini', 'quota')).toMatchObject({ state: 'blocked', until: 1_020 });
    // The cooldown is not extended while the notice stays up.
    observeInspection(p, 'gemini', { ...ok, blocker: { kind: 'rate_limit', message: 'Limit reached' } }, 500, 1_000);
    expect(capability(p, 'gemini', 'quota').until).toBe(1_020);
    // The notice is gone but the cooldown has not passed: still blocked.
    observeInspection(p, 'gemini', ok, 600);
    expect(capability(p, 'gemini', 'quota').state).toBe('blocked');
    observeInspection(p, 'gemini', ok, 1_100);
    expect(capability(p, 'gemini', 'quota').state).toBe('available');
    observeInspection(p, 'gemini', { composer: { found: false, length: 0 } }, 1_200);
    expect(capability(p, 'gemini', 'ui').state).toBe('blocked');
  });

  it('does not retain an old draft-specific quota capability or remove real cooldown evidence', () => {
    const p = project();
    const message = 'Your query is 1,133 characters over the limit. Shorten it to submit.';
    setCapability(p, 'perplexity', 'quota', 'blocked', 'Usage limit notice: ' + message, 1, 1000);
    expect(dispatchHold(p, 'perplexity', 'research', 10)).toBeUndefined();
    observeInspection(p, 'perplexity', { ...ok, blocker: { kind: 'rate_limit', message } }, 20);
    expect(capability(p, 'perplexity', 'quota').state).toBe('unknown');
    observeInspection(p, 'perplexity', { ...ok, blocker: { kind: 'rate_limit', message: 'Usage limit reached' } }, 30, 1000);
    observeInspection(p, 'perplexity', { ...ok, blocker: { kind: 'error', message } }, 40);
    expect(capability(p, 'perplexity', 'quota')).toMatchObject({ state: 'blocked', until: 1030 });
    expect(dispatchHold(p, 'perplexity', 'research', 50)).toMatch(/usage limit/);
  });

  it('learn Drive publishing from verification, never from claims alone', () => {
    const p = project();
    observePublication(p, 'perplexity', { kind: 'not_found', reported: true, message: 'missing' }, 1);
    expect(capability(p, 'perplexity', 'drive_publish')).toMatchObject({ state: 'partial', evidence: expect.stringMatching(/^Reported a document that was not found/) });
    observePublication(p, 'perplexity', { kind: 'verified', fileName: 'DFS-001' }, 2);
    expect(capability(p, 'perplexity', 'drive_publish').state).toBe('available');
    observePublication(p, 'gemini', { kind: 'agent_failed' }, 3);
    observePublication(p, 'gemini', { kind: 'not_found', reported: false, message: 'missing' }, 4);
    // A later absence does not soften an explicit failure.
    expect(capability(p, 'gemini', 'drive_publish').state).toBe('blocked');
  });

  it('hold new messages while blocked, research only for Drive, and until the quota cooldown passes', () => {
    const p = project();
    expect(dispatchHold(p, 'gemini', 'research', 0)).toBeUndefined();
    observePublication(p, 'gemini', { kind: 'agent_failed' }, 1);
    expect(dispatchHold(p, 'gemini', 'research', 2)).toMatch(/cannot publish to Google Drive/);
    expect(dispatchHold(p, 'gemini', 'publication_followup', 2)).toBeUndefined();
    expect(dispatchHold(p, 'perplexity', 'research', 2)).toBeUndefined();
    setCapability(p, 'coordinator', 'quota', 'blocked', 'Limit', 1, 100);
    expect(dispatchHold(p, 'coordinator', 'next', 50)).toMatch(/usage limit/);
    expect(dispatchHold(p, 'coordinator', 'next', 150)).toBeUndefined();
    setCapability(p, 'coordinator', 'session_access', 'blocked', 'Sign-in page', 1);
    expect(dispatchHold(p, 'coordinator', 'next', 150)).toMatch(/Sign in/);
  });

  it('owner reset clears blocked states (one session or all) and keeps the evidence', () => {
    const p = project();
    observePublication(p, 'gemini', { kind: 'agent_failed' }, 1);
    setCapability(p, 'perplexity', 'ui', 'blocked', 'No box', 1);
    setCapability(p, 'perplexity', 'drive_publish', 'available', 'ok', 1);
    expect(resetBlocked(p, 5, 'gemini')).toBe(true);
    expect(capability(p, 'gemini', 'drive_publish')).toMatchObject({ state: 'unknown', evidence: expect.stringMatching(/^Owner resumed after: The agent reported/) });
    expect(capability(p, 'perplexity', 'ui').state).toBe('blocked');
    resetBlocked(p, 6);
    expect(capability(p, 'perplexity', 'ui').state).toBe('unknown');
    expect(capability(p, 'perplexity', 'drive_publish').state).toBe('available');
    expect(resetBlocked(p, 7)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { MAX_ATTEMPT_LOG, acknowledge, conversationKey, intentProblem, mayTypeWithoutConfirmation, promptFingerprint, recordAttempt, sealIntent } from '../../src/research/loop/dispatch';
import type { ChatTurn, DispatchAttempt } from '../../src/research/loop/types';

const PPLX = 'https://www.perplexity.ai/search/research-thread-abc123';
const OTHER = 'https://www.perplexity.ai/search/another-thread-xyz789';

const turn = (over: Partial<ChatTurn> = {}): ChatTurn => ({ id: 't1', projectId: 'p1', session: 'perplexity', kind: 'research', text: 'Research X · ref bia-0123456789ab', url: PPLX, state: 'pending', attempts: 0, createdAt: 1, updatedAt: 1, ...over });
const withLog = (...outcomes: DispatchAttempt['outcome'][]) => ({ attemptLog: outcomes.map((outcome, i) => ({ at: i, outcome })) });

describe('promptFingerprint', () => {
  it('is stable and sensitive to any change, including whitespace', () => {
    const a = promptFingerprint('Hello world');
    expect(a).toBe(promptFingerprint('Hello world'));
    expect(a).toMatch(/^v1:11:[0-9a-f]{16}$/);
    for (const other of ['Hello world ', 'hello world', 'Hello  world', 'Hello worle', '']) expect(promptFingerprint(other)).not.toBe(a);
  });
});

describe('conversationKey', () => {
  it('identifies the conversation, not the exact URL', () => {
    expect(conversationKey(PPLX)).toBe(conversationKey(`${PPLX}?q=1#x`));
    expect(conversationKey(PPLX)).not.toBe(conversationKey(OTHER));
    expect(conversationKey('https://evil.invalid/search/abc')).toBeUndefined();
    expect(conversationKey(undefined)).toBeUndefined();
  });
});

describe('intentProblem', () => {
  it('accepts a sealed, unchanged turn for its own conversation', () => {
    expect(intentProblem(sealIntent(turn()), PPLX)).toBeUndefined();
    // Legacy turns without a fingerprint are checked for the conversation only.
    expect(intentProblem(turn(), PPLX)).toBeUndefined();
  });

  it('refuses changed text and a changed or missing conversation', () => {
    const t = sealIntent(turn());
    expect(intentProblem({ ...t, text: `${t.text}!` }, PPLX)).toMatch(/changed after it was recorded/);
    expect(intentProblem(t, OTHER)).toMatch(/conversation changed/);
    expect(intentProblem(t, undefined)).toMatch(/conversation changed/);
    expect(intentProblem({ ...t, conversationKey: 'perplexity:search:zzz' }, PPLX)).toMatch(/conversation changed/);
  });
});

describe('mayTypeWithoutConfirmation', () => {
  it('allows a fresh turn and one whose attempts never reached Send', () => {
    expect(mayTypeWithoutConfirmation({})).toBe(true);
    expect(mayTypeWithoutConfirmation(withLog('not_sent', 'not_sent', 'refused_intent'))).toBe(true);
  });

  it.each([['sent'], ['unclear'], ['interrupted'], ['found_in_history'], ['not_found_after_restart']] as const)('refuses after %s', (o) => {
    expect(mayTypeWithoutConfirmation(withLog('not_sent', o))).toBe(false);
  });

  it('refuses once acknowledged, and lets a person decide afterwards', () => {
    expect(mayTypeWithoutConfirmation({ ack: { at: 1, via: 'send_verified' } })).toBe(false);
    expect(mayTypeWithoutConfirmation(withLog('unclear', 'user_not_sent'))).toBe(true);
    expect(mayTypeWithoutConfirmation(withLog('interrupted', 'not_found_after_restart', 'user_resend'))).toBe(true);
    // A new sign after the decision counts again.
    expect(mayTypeWithoutConfirmation(withLog('unclear', 'user_resend', 'unclear'))).toBe(false);
  });
});

describe('acknowledge and recordAttempt', () => {
  it('keeps the first acknowledgment and caps the log', () => {
    const t = turn();
    acknowledge(t, 'send_verified', 5);
    acknowledge(t, 'user_confirmed', 9);
    expect(t.ack).toEqual({ at: 5, via: 'send_verified' });
    for (let i = 0; i < MAX_ATTEMPT_LOG + 5; i++) recordAttempt(t, 'not_sent', i, 'x'.repeat(400));
    expect(t.attemptLog).toHaveLength(MAX_ATTEMPT_LOG);
    expect(t.attemptLog![0]!.at).toBe(5);
    expect(t.attemptLog![0]!.note).toHaveLength(300);
  });
});

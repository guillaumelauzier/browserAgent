/**
 * Adapter classification of the Milestone 03 latest-response signals
 * (#33, #34): a provider confirmation and a stopped reply need the owner and
 * are never complete; optional follow-up suggestions leave a finished reply
 * finished. Synthetic observations only.
 */
import { describe, expect, it } from 'vitest';
import { decideSubmit } from '../../src/research/orchestration/adapters/common';
import { chatgptAdapter } from '../../src/research/orchestration/adapters/chatgpt';
import { geminiAdapter, mayPerformAutomatically } from '../../src/research/orchestration/adapters/gemini';
import { perplexityAdapter } from '../../src/research/orchestration/adapters/perplexity';
import { replyHold } from '../../src/research/loop/sessionAttention';
import { inspection, sealedTurn } from '../adapterFixtures';
import { chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const baseline = { userCount: 1, assistantCount: 1 };
const confirmation = { text: 'Shall I create the Google Doc "SYN-001-Report" in the folder "Synthetic"? (yes/no)', options: ['yes', 'no'] };

const cases = [
  { name: 'Perplexity', adapter: perplexityAdapter, url: perplexityUrl('px-sig') },
  { name: 'Gemini', adapter: geminiAdapter, url: geminiUrl('gm-sig') },
  { name: 'ChatGPT', adapter: chatgptAdapter, url: chatgptUrl('cg-sig') },
] as const;

/** A new reply, stable for longer than the quiet window. */
const finished = (url: string, over = {}) => inspection(url, { userCount: 2, assistantCount: 2, lastAssistantText: 'A finished synthetic reply.', quietMs: 10_000, ...over });
const watch = (now = 100_000) => ({ baseline, now, poll: { hash: 'waiting', since: 0, length: 0 } });

describe('latest-response signals in classification (Milestone 03)', () => {
  for (const { name, adapter, url } of cases) {
    const expected = { url };

    it(`${name}: a confirmation request needs the owner, never complete, and nothing is typed`, () => {
      const ins = finished(url, { confirmation });
      const c = adapter.classify(ins, expected, watch());
      expect(c.state).toBe('confirmation_requested');
      expect(c.reply).toBeUndefined();
      expect(c.confirmation).toEqual(confirmation);
      expect(c.evidence).toMatch(/asks for confirmation.*answers offered: yes \/ no/);
      expect(c.manualFallback).toMatch(/^The provider asks for confirmation; review it in the .*conversation and answer it yourself/);
      // Not while still streaming.
      expect(adapter.classify({ ...ins, generating: true }, expected, watch()).state).toBe('generating');
      // Without a watch (before typing): the next prompt waits for the owner.
      const idle = adapter.classify(inspection(url, { confirmation }), expected);
      expect(idle.state).toBe('confirmation_requested');
      expect(decideSubmit(sealedTurn(url), inspection(url, { confirmation }), expected, idle).action).toBe('manual');
    });

    it(`${name}: a stopped reply is interrupted, never read as final`, () => {
      const c = adapter.classify(finished(url, { interrupted: 'You stopped this response' }), expected, watch());
      expect(c.state).toBe('interrupted');
      expect(c.reply).toBeUndefined();
      expect(c.manualFallback).toMatch(/stopped before it finished/);
      // An older stopped reply (no new reply since the baseline) does not stop the next prompt.
      expect(adapter.classify(inspection(url, { interrupted: 'You stopped this response' }), expected).state).toBe('ready');
    });

    it(`${name}: suggestions leave a finished reply complete, noted as not acted on`, () => {
      const c = adapter.classify(finished(url, { suggestions: ['Follow-up one', 'Follow-up two', 'Follow-up three'] }), expected, watch());
      expect(c.state).toBe('complete');
      expect(c.reply).toBe('A finished synthetic reply.');
      expect(c.suggestions).toBe(3);
      expect(c.evidence).toMatch(/3 optional follow-up suggestions \(not acted on\)/);
      const one = adapter.classify(finished(url, { suggestions: ['Only one'] }), expected, watch());
      expect(one.evidence).toMatch(/1 optional follow-up suggestion \(not acted on\)/);
    });

    it(`${name}: model and mode labels never change the state`, () => {
      const c = adapter.classify(finished(url, { modelLabel: 'Some other model', modeLabel: 'Search' }), expected, watch());
      expect(c.state).toBe('complete');
    });
  }

  it('a sign-in still wins over a confirmation', () => {
    const url = perplexityUrl('px-sig');
    const c = perplexityAdapter.classify(finished(url, { confirmation, blocker: { kind: 'login', message: 'Signed out.' } }), { url }, watch());
    expect(c.state).toBe('login_required');
  });

  it('provider confirmations and suggestion clicks are never automatic for Gemini', () => {
    expect(mayPerformAutomatically('confirm_provider_operation')).toBe(false);
    expect(mayPerformAutomatically('click_suggestion')).toBe(false);
  });
});

describe('replyHold: the hold-for-owner seam', () => {
  const ctx = { label: 'Perplexity', session: 'perplexity' as const, researcherId: 'pplx-1' };

  it('holds a confirmation and a stopped reply; proceeds on suggestions or while generating', () => {
    expect(replyHold({ generating: false, confirmation }, ctx)).toMatchObject({ action: 'hold', attention: { kind: 'provider_confirmation' } });
    expect(replyHold({ generating: false, interrupted: 'Response stopped' }, ctx)).toMatchObject({ action: 'hold', attention: { kind: 'interrupted' } });
    expect(replyHold({ generating: true, confirmation }, ctx)).toEqual({ action: 'proceed' });
    expect(replyHold({ generating: false }, ctx)).toEqual({ action: 'proceed' });
  });

  it('bounds the provider text it repeats', () => {
    const hold = replyHold({ generating: false, confirmation: { text: 'x'.repeat(2_000), options: [] } }, ctx);
    expect(hold.action === 'hold' && hold.attention.message.length).toBeLessThan(700);
  });
});

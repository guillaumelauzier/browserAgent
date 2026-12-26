import { describe, expect, it } from 'vitest';
import { decideSubmit, detectQuota, parseCooldownMs } from '../../src/research/orchestration/adapters/common';
import { perplexityAdapter } from '../../src/research/orchestration/adapters/perplexity';
import { detectDriveCapability, extractReceipt } from '../../src/research/orchestration/adapters/researcher';
import { MARKER, inspection, sealedTurn } from '../adapterFixtures';
import { chatgptUrl, perplexityUrl } from '../orchestrationFixtures';

const URL = perplexityUrl('px-1');
const expected = { url: URL };
const classify = perplexityAdapter.classify;
const baseline = { userCount: 1, assistantCount: 1 };

describe('Perplexity adapter (#33)', () => {
  it('is ready in the bound thread with an empty composer, and types', () => {
    const ins = inspection(URL);
    const c = classify(ins, expected);
    expect(c.state).toBe('ready');
    expect(decideSubmit(sealedTurn(URL), ins, expected, c)).toEqual({ action: 'type' });
  });

  it('refuses another thread, another provider and a non-conversation page', () => {
    expect(classify(inspection(perplexityUrl('px-2')), expected).state).toBe('wrong_conversation');
    expect(classify(inspection('https://www.perplexity.ai/'), expected).state).toBe('wrong_conversation');
    expect(classify(inspection(URL), { url: chatgptUrl('c') }).state).toBe('wrong_conversation');
    const c = classify(inspection(perplexityUrl('px-2')), expected);
    expect(c.manualFallback).toMatch(/configured Perplexity conversation/);
    expect(decideSubmit(sealedTurn(URL), inspection(perplexityUrl('px-2')), expected, c).action).toBe('refuse');
  });

  it('reports streaming, research progress and completion only once the reply is stable', () => {
    const watch = { baseline, now: 1_000 };
    expect(classify(inspection(URL, { generating: true }), expected, watch).state).toBe('generating');
    expect(classify(inspection(URL, { research: { state: 'running', text: 'Searching 12 sources' } }), expected, watch).state).toBe('research_in_progress');
    expect(classify(inspection(URL), expected, watch).state).toBe('awaiting_reply');
    const reply = inspection(URL, { assistantCount: 2, lastAssistantText: '# Report\n\nFindings.' });
    const first = classify(reply, expected, watch);
    expect(first.state).toBe('generating');
    // Same text but not quiet long enough yet.
    expect(classify(reply, expected, { baseline, poll: first.poll!, now: 2_000 }).state).toBe('generating');
    const done = classify(reply, expected, { baseline, poll: first.poll!, now: 6_000 });
    expect(done).toMatchObject({ state: 'complete', reply: '# Report\n\nFindings.' });
    // The text changed: the clock restarts.
    const changed = classify(inspection(URL, { assistantCount: 2, lastAssistantText: '# Report\n\nMore.' }), expected, { baseline, poll: first.poll!, now: 6_000 });
    expect(changed.state).toBe('generating');
    expect(changed.poll!.since).toBe(6_000);
  });

  it('treats a missing composer (selector drift) as unknown with a manual relay', () => {
    const c = classify(inspection(URL, { composer: { found: false, length: 0 } }), expected);
    expect(c.state).toBe('unknown');
    expect(c.manualFallback).toMatch(/by hand/);
    expect(decideSubmit(sealedTurn(URL), inspection(URL, { composer: { found: false, length: 0 } }), expected, c).action).toBe('manual');
  });

  it('stops on sign-in and CAPTCHA and never offers to bypass them', () => {
    const login = classify(inspection('https://www.perplexity.ai/', { blocker: { kind: 'login', message: 'Signed out' } }), expected);
    expect(login.state).toBe('login_required');
    expect(login.manualFallback).toMatch(/Sign in to Perplexity yourself/);
    const captcha = classify(inspection(URL, { blocker: { kind: 'captcha', message: 'Verify you are human' } }), expected);
    expect(captcha.state).toBe('captcha');
    expect(captcha.manualFallback).toMatch(/never solves/);
  });

  it('pauses on quota with and without a stated cooldown, never switching accounts', () => {
    const withTime = classify(inspection(URL, { blocker: { kind: 'rate_limit', message: "You've reached your Pro search limit. Try again in 3 hours 30 minutes." } }), expected);
    expect(withTime).toMatchObject({ state: 'quota_limited', retryAfterMs: 3.5 * 3_600_000 });
    expect(withTime.manualFallback).toMatch(/does not switch accounts/);
    const noTime = classify(inspection(URL, { blocker: { kind: 'error', message: "You've used all your Pro searches for today." } }), expected);
    expect(noTime.state).toBe('quota_limited');
    expect(noTime.retryAfterMs).toBeUndefined();
    const d = decideSubmit(sealedTurn(URL), inspection(URL), expected, withTime);
    expect(d).toEqual({ action: 'wait', reason: withTime.evidence, retryAfterMs: 3.5 * 3_600_000 });
    // A short reply that is itself the notice counts; a long research report mentioning quotas does not.
    const watch = { baseline, now: 0 };
    expect(classify(inspection(URL, { assistantCount: 2, lastAssistantText: 'You are out of Research queries. Upgrade to Pro for more.' }), expected, watch).state).toBe('quota_limited');
    expect(classify(inspection(URL, { assistantCount: 2, lastAssistantText: `Quota systems ${'x'.repeat(600)}` }), expected, watch).state).toBe('generating');
  });

  it('never cools a conversation down for the exact draft character-overflow warning, even from an older content script', () => {
    const message = 'Your query is 1,133 characters over the limit. Shorten it to submit.';
    for (const kind of ['rate_limit', 'error'] as const) {
      const ins = inspection(URL, { blocker: { kind, message } });
      expect(detectQuota(ins)).toBeUndefined();
      expect(classify(ins, expected).state).toBe('error');
      expect(decideSubmit(sealedTurn(URL), ins, expected, classify(ins, expected)).action).toBe('manual');
    }
    const combined = inspection(URL, { blocker: { kind: 'rate_limit', message: message + ' Usage limit reached. Try again in 5 minutes.' } });
    expect(detectQuota(combined)?.retryAfterMs).toBe(300_000);
  });

  it('keeps generic errors apart from quota', () => {
    const c = classify(inspection(URL, { blocker: { kind: 'error', message: 'Something went wrong. Please try again later.' } }), expected);
    expect(c.state).toBe('error');
  });

  it('parses cooldowns conservatively', () => {
    expect(parseCooldownMs('Try again in 45 minutes')).toBe(45 * 60_000);
    expect(parseCooldownMs('resets after 2h')).toBe(2 * 3_600_000);
    expect(parseCooldownMs('try again in about 1 day')).toBe(86_400_000);
    expect(parseCooldownMs('try again in 900 days')).toBe(7 * 86_400_000);
    expect(parseCooldownMs('try again later')).toBeUndefined();
  });

  it('reconciles an uncertain send instead of retyping it', () => {
    const unclear = sealedTurn(URL, undefined, { attemptLog: [{ at: 1, outcome: 'unclear' }] });
    const ready = inspection(URL);
    const c = classify(ready, expected);
    expect(decideSubmit(unclear, ready, expected, c)).toMatchObject({ action: 'reconcile', found: false });
    expect(decideSubmit(unclear, inspection(URL, { markers: [MARKER] }), expected, c)).toMatchObject({ action: 'reconcile', found: true });
    // After the owner says it was not sent, typing is allowed again.
    const cleared = sealedTurn(URL, undefined, { attemptLog: [{ at: 1, outcome: 'unclear' }, { at: 2, outcome: 'user_not_sent' }] });
    expect(decideSubmit(cleared, ready, expected, c)).toEqual({ action: 'type' });
  });

  it('refuses a changed prompt, another configured thread and an owner draft in the composer', () => {
    const ready = inspection(URL);
    const c = classify(ready, expected);
    expect(decideSubmit({ ...sealedTurn(URL), text: 'tampered' }, ready, expected, c).action).toBe('refuse');
    expect(decideSubmit(sealedTurn(perplexityUrl('px-9')), ready, expected, c).action).toBe('refuse');
    expect(decideSubmit(sealedTurn(URL), inspection(URL, { composer: { found: true, length: 12 } }), expected, c).action).toBe('manual');
  });

  describe('Drive receipts', () => {
    const receipt = (assignmentId: string, agentId: string, waveId = 'W-001') =>
      '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id: agentId, wave_id: waveId, status: 'published', document_title: 'W-001-A2 Report', drive_url: 'https://docs.google.com/document/d/fixtureDoc0000002/edit', evidence_ids: ['EV-2'] }) + '\n```';

    it('extracts the receipt for the dispatched assignment only', () => {
      const reply = `# Report\n\n${receipt('W-001-A1', 'px-other')}\n\n${receipt('W-001-A2', 'px-a')}`;
      const r = extractReceipt(reply, { assignmentId: 'W-001-A2', agentId: 'px-a', waveId: 'W-001' });
      expect(r).toMatchObject({ kind: 'receipt', report: { assignmentId: 'W-001-A2', fileId: 'fixtureDoc0000002', status: 'published', evidenceIds: ['EV-2'] } });
      expect(extractReceipt(reply, { assignmentId: 'W-001-A9', agentId: 'px-a' }).kind).toBe('none');
    });

    it('rejects a receipt naming another researcher or wave', () => {
      expect(extractReceipt(receipt('W-001-A2', 'px-b'), { assignmentId: 'W-001-A2', agentId: 'px-a' }).kind).toBe('rejected');
      expect(extractReceipt(receipt('W-001-A2', 'px-a', 'W-002'), { assignmentId: 'W-001-A2', agentId: 'px-a', waveId: 'W-001' }).kind).toBe('rejected');
      expect(extractReceipt('', { assignmentId: 'W-001-A2', agentId: 'px-a' }).kind).toBe('none');
    });

    it('learns Drive capability from evidence only', () => {
      expect(detectDriveCapability('perplexity', undefined, { kind: 'reply', text: '# Report\n\nDone.' }, 1)).toBeUndefined();
      expect(detectDriveCapability('perplexity', undefined, { kind: 'reply', text: "I can't access your Google Drive from here." }, 1)).toMatchObject({ state: 'blocked' });
      expect(detectDriveCapability('perplexity', undefined, { kind: 'verified', fileName: 'W-001-A2 Report' }, 2)).toMatchObject({ state: 'available' });
    });
  });
});

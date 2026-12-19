import { describe, expect, it } from 'vitest';
import { ASSIGNMENT_PROTOCOL, nextMessage, type EnvelopeContext } from '../../src/research/orchestration/assignmentProtocol';
import { captureConversationUrl, chatgptAdapter, detectContextExhaustion, extractAssignments, MAX_COORDINATOR_REPLY_CHARS, readCoordinatorReply } from '../../src/research/orchestration/adapters/chatgpt';
import { decideSubmit } from '../../src/research/orchestration/adapters/common';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import { inspection, sealedTurn } from '../adapterFixtures';
import { FOLDER_ID, T0, chatgptUrl, fixtureProject } from '../orchestrationFixtures';

const URL = chatgptUrl('coord-1');
const expected = { url: URL };
const NONCE = 'n-fixture0000001';
const classify = chatgptAdapter.classify;
const baseline = { userCount: 1, assistantCount: 1 };

function ctx(over: Partial<EnvelopeContext> = {}): EnvelopeContext {
  return { roster: snapshotRoster(fixtureProject({ perplexity: 2, gemini: 1 }), 'W-001', T0), expectedNonce: NONCE, authorizedFolderIds: [FOLDER_ID], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0, ...over };
}

function envelope(c: EnvelopeContext, over: Record<string, unknown> = {}) {
  const assignments = c.roster.agents.map((a, i) => ({ assignment_id: `W-001-A${i + 1}`, agent_id: a.agentId, prompt: `## Task ${i + 1}\n\n1. **Find** sources\n2. Compare \`x\``, evidence_ids: [`EV-${i + 1}`] }));
  return 'Here is the wave.\n```json\n' + JSON.stringify({ type: 'research_assignments', protocol: ASSIGNMENT_PROTOCOL, project_id: c.roster.projectId, wave_id: 'W-001', wave: 1, nonce: NONCE, assignments, completion: false, ...over }) + '\n```';
}

/** The page after "Next" with this round's nonce, with a stable finished reply. */
function finished(reply: string, lastUser = nextMessage(NONCE).replace(/\s+/g, ' ')) {
  const ins = inspection(URL, { userCount: 2, assistantCount: 2, lastUserText: lastUser, lastAssistantText: reply });
  const first = classify(ins, expected, { baseline, now: 0 });
  return { ins, c: classify(ins, expected, { baseline, poll: first.poll!, now: 5_000 }) };
}

describe('ChatGPT coordinator adapter (#32)', () => {
  describe('conversation URL capture', () => {
    it('captures the first conversation address once', () => {
      expect(captureConversationUrl(undefined, 'https://chatgpt.com/')).toEqual({ kind: 'pending' });
      expect(captureConversationUrl(undefined, `${URL}#frag`)).toEqual({ kind: 'captured', url: URL });
      expect(captureConversationUrl(URL, URL)).toEqual({ kind: 'unchanged', url: URL });
    });

    it('never overwrites the captured address with another conversation', () => {
      const r = captureConversationUrl(URL, chatgptUrl('coord-2'));
      expect(r.kind).toBe('conflict');
      expect(captureConversationUrl(URL, 'https://chatgpt.com/g/g-fixture-gpt/c/fixture-coord-1').kind).toBe('conflict');
      expect(captureConversationUrl(undefined, 'https://www.perplexity.ai/search/fixture-px').kind).toBe('pending');
    });
  });

  it('is ready in the captured conversation and refuses others', () => {
    expect(classify(inspection(URL), expected).state).toBe('ready');
    expect(classify(inspection(chatgptUrl('coord-2')), expected).state).toBe('wrong_conversation');
    const c = classify(inspection(chatgptUrl('coord-2')), expected);
    expect(decideSubmit(sealedTurn(URL, nextMessage(NONCE)), inspection(chatgptUrl('coord-2')), expected, c).action).toBe('refuse');
  });

  it('waits for streaming and completes on a stable reply', () => {
    expect(classify(inspection(URL, { generating: true, assistantCount: 2, lastAssistantText: 'partial' }), expected, { baseline, now: 0 }).state).toBe('generating');
    const { c } = finished(envelope(ctx()));
    expect(c.state).toBe('complete');
  });

  it('extracts N researcher-specific prompts with Markdown preserved', () => {
    const cx = ctx();
    const { ins, c } = finished(envelope(cx));
    const r = readCoordinatorReply(ins, expected, c, cx);
    expect(r.kind).toBe('wave');
    if (r.kind !== 'wave') return;
    expect(r.envelope.assignments.map((a) => a.agentId)).toEqual(cx.roster.agents.map((a) => a.agentId));
    expect(r.envelope.assignments[0]!.prompt).toBe('## Task 1\n\n1. **Find** sources\n2. Compare `x`');
  });

  it('rejects a stale nonce, a reply to another message and an unfinished reply', () => {
    const cx = ctx();
    const stale = finished(envelope(cx, { nonce: 'n-fixtureOLD00001'.toLowerCase() }));
    expect(readCoordinatorReply(stale.ins, expected, stale.c, cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/nonce/) });
    const otherNext = finished(envelope(cx), 'Next [bia nonce n-fixture0000000]');
    expect(readCoordinatorReply(otherNext.ins, expected, otherNext.c, cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/stale/) });
    const streaming = inspection(URL, { generating: true, userCount: 2, assistantCount: 2, lastUserText: nextMessage(NONCE), lastAssistantText: envelope(cx) });
    expect(readCoordinatorReply(streaming, expected, classify(streaming, expected, { baseline, now: 0 }), cx).kind).toBe('invalid');
    const { ins, c } = finished(envelope(cx));
    expect(readCoordinatorReply({ ...ins, url: chatgptUrl('coord-2') }, expected, c, cx).kind).toBe('invalid');
    expect(extractAssignments(envelope(cx), { ...cx, expectedNonce: 'BAD' }).kind).toBe('invalid');
  });

  it('rejects malformed, ambiguous, missing and unknown-target output', () => {
    const cx = ctx();
    expect(extractAssignments('No JSON here, sorry.', cx).kind).toBe('invalid');
    expect(extractAssignments('```json\n{"type":"research_assignments", oops\n```', cx).kind).toBe('invalid');
    expect(extractAssignments(`${envelope(cx)}\n${envelope(cx)}`, cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/2 envelopes/) });
    const [first] = cx.roster.agents;
    expect(extractAssignments(envelope(cx, { assignments: [{ assignment_id: 'A1', agent_id: first!.agentId, prompt: 'only one' }] }), cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/Required researcher/) });
    expect(extractAssignments(envelope(cx, { assignments: [{ assignment_id: 'A1', agent_id: 'px-nobody', prompt: 'x' }] }), cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/not in this wave's roster/) });
  });

  it('rejects oversized output before parsing', () => {
    const cx = ctx();
    const huge = envelope(cx) + ' '.repeat(MAX_COORDINATOR_REPLY_CHARS);
    expect(extractAssignments(huge, cx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/longer than/) });
    expect(extractAssignments(envelope(cx), cx, 100)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/longer than 100/) });
  });

  it('detects context exhaustion for rollover (#31), and not inside long replies', () => {
    const banner = inspection(URL, { blocker: { kind: 'error', message: 'This conversation is too long. Please start a new chat to continue.' } });
    expect(detectContextExhaustion(banner).exhausted).toBe(true);
    const c = classify(banner, expected);
    expect(c.state).toBe('context_exhausted');
    expect(c.manualFallback).toMatch(/rollover/);
    expect(detectContextExhaustion(inspection(URL, { lastAssistantText: `A report on maximum context length ${'x'.repeat(1_000)}` })).exhausted).toBe(false);
    expect(detectContextExhaustion(inspection(URL)).exhausted).toBe(false);
  });

  it('stops for sign-in, CAPTCHA, quota and selector drift with manual fallbacks', () => {
    expect(classify(inspection('https://chatgpt.com/', { blocker: { kind: 'login', message: 'Log in' } }), expected).state).toBe('login_required');
    expect(classify(inspection(URL, { blocker: { kind: 'captcha', message: 'Just a moment' } }), expected).state).toBe('captcha');
    expect(classify(inspection(URL, { blocker: { kind: 'rate_limit', message: "You've hit your limit. Try again in 2 hours." } }), expected)).toMatchObject({ state: 'quota_limited', retryAfterMs: 7_200_000 });
    const drift = classify(inspection(URL, { composer: { found: false, length: 0 } }), expected);
    expect(drift.state).toBe('unknown');
    expect(drift.manualFallback).toMatch(/Relay by hand/);
  });

  it('reconciles an unclear "Next" instead of resending it', () => {
    const turn = sealedTurn(URL, nextMessage(NONCE), { marker: undefined, attemptLog: [{ at: 1, outcome: 'unclear' }] });
    const ins = inspection(URL);
    expect(decideSubmit(turn, ins, expected, classify(ins, expected))).toMatchObject({ action: 'reconcile', found: false, reason: expect.stringMatching(/Ask the owner/) });
  });
});

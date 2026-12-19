import { describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { decideSubmit } from '../../src/research/orchestration/adapters/common';
import { checkGeminiAccount, geminiAccountIndex, geminiAdapter, mayPerformAutomatically, GEMINI_SENSITIVE_ACTIONS } from '../../src/research/orchestration/adapters/gemini';
import { detectDriveCapability, extractReceipt } from '../../src/research/orchestration/adapters/researcher';
import { MARKER, inspection, sealedTurn } from '../adapterFixtures';
import { geminiUrl, perplexityUrl } from '../orchestrationFixtures';

const URL = geminiUrl('gm-1', 1);
const expected = { url: URL, accountIndex: 1 };
const classify = geminiAdapter.classify;
const baseline = { userCount: 1, assistantCount: 1 };

describe('Gemini adapter (#34)', () => {
  it('reads the account index from the address', () => {
    expect(geminiAccountIndex(geminiUrl('x', 2))).toBe(2);
    expect(geminiAccountIndex(geminiUrl('x'))).toBe(0);
    expect(geminiAccountIndex(perplexityUrl('x'))).toBeUndefined();
    expect(geminiAccountIndex('not a url')).toBeUndefined();
  });

  it('is ready on the bound account and conversation', () => {
    const ins = inspection(URL);
    const c = classify(ins, expected);
    expect(c.state).toBe('ready');
    expect(decideSubmit(sealedTurn(URL), ins, expected, c)).toEqual({ action: 'type' });
  });

  it('detects an account mismatch on the page and in the configuration, and never switches', () => {
    const other = classify(inspection(geminiUrl('gm-1', 0)), expected);
    expect(other.state).toBe('account_mismatch');
    expect(other.evidence).toMatch(/account 0, not account 1/);
    expect(other.manualFallback).toMatch(/never switches accounts/);
    expect(decideSubmit(sealedTurn(URL), inspection(geminiUrl('gm-1', 0)), expected, other).action).toBe('manual');
    expect(classify(inspection(URL), { url: URL, accountIndex: 3 }).state).toBe('account_mismatch');
    expect(checkGeminiAccount(URL, { url: URL })).toBeUndefined();
    // Same account, different conversation.
    expect(classify(inspection(geminiUrl('gm-2', 1)), expected).state).toBe('wrong_conversation');
  });

  it('holds a deep-research plan for the owner and never auto-approves it', () => {
    const plan = inspection(URL, { research: { state: 'plan', text: 'Research plan: 1. Survey sources 2. Compare' } });
    const c = classify(plan, expected, { baseline, now: 0 });
    expect(c.state).toBe('plan_awaiting_approval');
    expect(c.manualFallback).toMatch(/click "Start research" yourself/);
    expect(c.manualFallback).toMatch(/never approves/);
    expect(decideSubmit(sealedTurn(URL), plan, expected, c).action).toBe('manual');
    expect(mayPerformAutomatically('approve_research_plan')).toBe(false);
    expect(GEMINI_SENSITIVE_ACTIONS.every((a) => !mayPerformAutomatically(a))).toBe(true);
  });

  it('follows deep research from running to a stable finished report', () => {
    const running = classify(inspection(URL, { research: { state: 'running', text: 'Researching 40 websites' } }), expected, { baseline, now: 0 });
    expect(running.state).toBe('research_in_progress');
    expect(decideSubmit(sealedTurn(URL), inspection(URL), expected, running).action).toBe('wait');
    const done = inspection(URL, { assistantCount: 2, lastAssistantText: '# Deep research report', research: { state: 'done', text: 'Research complete' } });
    const first = classify(done, expected, { baseline, now: 10_000 });
    expect(first.state).toBe('generating');
    expect(classify(done, expected, { baseline, poll: first.poll!, now: 15_000 })).toMatchObject({ state: 'complete', reply: '# Deep research report' });
  });

  it('reports streaming, sign-in, CAPTCHA, quota and selector drift', () => {
    expect(classify(inspection(URL, { generating: true }), expected).state).toBe('generating');
    expect(classify(inspection('https://accounts.google.com/ServiceLogin', { blocker: { kind: 'login', message: 'Sign in' } }), expected).state).toBe('login_required');
    expect(classify(inspection(URL, { blocker: { kind: 'captcha', message: 'unusual traffic' } }), expected).state).toBe('captcha');
    const q = classify(inspection(URL, { blocker: { kind: 'rate_limit', message: "You've reached your limit for Deep Research. Try again in 20 hours." } }), expected);
    expect(q).toMatchObject({ state: 'quota_limited', retryAfterMs: 20 * 3_600_000 });
    const noTime = classify(inspection(URL, { blocker: { kind: 'rate_limit', message: 'Usage limit reached' } }), expected);
    expect(noTime.state).toBe('quota_limited');
    expect(noTime).not.toHaveProperty('retryAfterMs');
    expect(classify(inspection(URL, { composer: { found: false, length: 0 } }), expected).state).toBe('unknown');
  });

  it('reconciles an uncertain send by its marker', () => {
    const t = sealedTurn(URL, undefined, { attemptLog: [{ at: 1, outcome: 'sent' }] });
    const ins = inspection(URL, { markers: [MARKER] });
    expect(decideSubmit(t, ins, expected, classify(ins, expected))).toMatchObject({ action: 'reconcile', found: true });
    expect(decideSubmit({ ...t, attemptLog: [{ at: 1, outcome: 'interrupted' }] }, inspection(URL), expected, classify(inspection(URL), expected))).toMatchObject({ action: 'reconcile', found: false });
  });

  it('detects Drive capability separately: unknown until evidence', () => {
    expect(detectDriveCapability('gemini', undefined, { kind: 'reply', text: 'Here is the report.' }, 1)).toBeUndefined();
    expect(detectDriveCapability('gemini', undefined, { kind: 'reply', text: 'The Google Workspace extension is disabled, so I cannot save it.' }, 1)).toMatchObject({ state: 'blocked' });
    expect(detectDriveCapability('gemini', undefined, { kind: 'verified', fileName: 'W-001-A3' }, 2)).toMatchObject({ state: 'available' });
    expect(detectDriveCapability('gemini', { state: 'unknown', evidence: '', at: 0 }, { kind: 'not_found', message: 'W-001-A3 missing' }, 3)).toMatchObject({ state: 'partial' });
    expect(detectDriveCapability('gemini', { state: 'blocked', evidence: '', at: 0 }, { kind: 'not_found', message: 'W-001-A3 missing' }, 3)).toMatchObject({ state: 'blocked' });
  });

  it('extracts the receipt for the right assignment', () => {
    const reply = 'Done.\n```json\n' + JSON.stringify({ type: 'publication_report', assignment_id: 'W-001-A3', agent_id: 'gm-a', status: 'published', file_id: 'fixtureDoc0000003' }) + '\n```';
    expect(extractReceipt(reply, { assignmentId: 'W-001-A3', agentId: 'gm-a' })).toMatchObject({ kind: 'receipt', report: { fileId: 'fixtureDoc0000003' } });
    expect(extractReceipt(reply, { assignmentId: 'W-001-A4', agentId: 'gm-a' }).kind).toBe('none');
  });
});

describe('ChatPage deep-research status (content side)', () => {
  const base = `
    <user-query>topic</user-query>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send message">Send</button>`;

  it('reports a plan waiting for approval without clicking it', () => {
    document.body.innerHTML = `${base}<model-response><deep-research-confirmation-widget>Research plan: survey<button>Start research</button></deep-research-confirmation-widget></model-response>`;
    let clicked = false;
    document.querySelector('deep-research-confirmation-widget button')!.addEventListener('click', () => (clicked = true));
    const ins = new ChatPage(document).inspect('gemini');
    expect(ins.research).toMatchObject({ state: 'plan', text: expect.stringContaining('Research plan') });
    expect(clicked).toBe(false);
  });

  it('falls back to a "Start research" button when the plan markup changed', () => {
    document.body.innerHTML = `${base}<model-response><div>Plan<button>Start research</button></div></model-response>`;
    expect(new ChatPage(document).inspect('gemini').research?.state).toBe('plan');
  });

  it('reports running and finished research, and nothing on ordinary pages', () => {
    document.body.innerHTML = `${base}<div data-test-id="research-in-progress">Researching 12 websites</div>`;
    expect(new ChatPage(document).inspect('gemini').research).toEqual({ state: 'running', text: 'Researching 12 websites' });
    document.body.innerHTML = `${base}<model-response>Report</model-response><div data-test-id="research-complete">Completed</div>`;
    expect(new ChatPage(document).inspect('gemini').research?.state).toBe('done');
    document.body.innerHTML = `${base}<model-response>Hi</model-response>`;
    expect(new ChatPage(document).inspect('gemini').research).toBeUndefined();
    document.body.innerHTML = `<div data-testid="research-progress">Searching</div><textarea id="ask-input"></textarea>`;
    expect(new ChatPage(document).inspect('perplexity').research?.state).toBe('running');
  });
});

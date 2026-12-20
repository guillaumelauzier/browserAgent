/**
 * Gemini researcher-session classification over the synthetic Gemini UI
 * (#34, Milestone 03): ChatPage reads tests/fixtures/geminiUi.ts pages and
 * the Gemini adapter classifies them. Synthetic, approximating the public
 * UI; not live-verified.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import type { ChatInspection } from '../../src/shared/types/messages';
import { decideSubmit } from '../../src/research/orchestration/adapters/common';
import { geminiAdapter, geminiLabelEvidence, mayPerformAutomatically, type GeminiExpectation } from '../../src/research/orchestration/adapters/gemini';
import { sealedTurn } from '../adapterFixtures';
import { GEMINI_CONVERSATION_URL as URL, geminiPage, geminiSignedOutPage, longReply, type GeminiPageOptions } from '../fixtures/geminiUi';

const expected: GeminiExpectation = { url: URL, accountIndex: 1 };
const baseline = { userCount: 1, assistantCount: 1 };

let page: ChatPage;
/** The page as the content side reports it, on the bound conversation's address. */
function read(o: GeminiPageOptions | string, over: Partial<ChatInspection> = {}): ChatInspection {
  document.body.innerHTML = typeof o === 'string' ? o : geminiPage(o);
  return { ...page.inspect('gemini'), url: URL, quietMs: 10_000, ...over };
}
const twoTurns = (last: GeminiPageOptions['turns'] extends (infer T)[] | undefined ? Partial<T> : never, o: GeminiPageOptions = {}): GeminiPageOptions => ({
  model: '2.5 Pro',
  ...o,
  turns: [{ user: 'earlier synthetic question', reply: ['Earlier answer.'] }, { user: 'Next', reply: ['A finished synthetic answer.'], ...last }],
});
/** Two polls 5 s apart: the second one decides completion. */
function settle(ins: ChatInspection, exp: GeminiExpectation = expected) {
  const first = geminiAdapter.classify(ins, exp, { baseline, now: 10_000 });
  return geminiAdapter.classify(ins, exp, { baseline, now: 15_000, ...(first.poll && { poll: first.poll }) });
}

describe('Gemini researcher session over the synthetic UI (Milestone 03)', () => {
  beforeEach(() => {
    page = new ChatPage(document);
  });

  it('is ready on an idle conversation and may be typed into', () => {
    const ins = read({ model: '2.5 Pro', turns: [{ user: 'q', reply: ['a'] }] });
    const c = geminiAdapter.classify(ins, expected);
    expect(c.state).toBe('ready');
    expect(decideSubmit(sealedTurn(URL), ins, expected, c)).toEqual({ action: 'type' });
  });

  it('completes a finished reply with the model as evidence; suggestions are noted, never acted on', () => {
    const c = settle(read(twoTurns({ suggestions: ['Go deeper on option B', 'Make a table'] })));
    expect(c.state).toBe('complete');
    expect(c.reply).toBe('A finished synthetic answer.');
    expect(c.suggestions).toBe(2);
    expect(c.evidence).toMatch(/2 optional follow-up suggestions \(not acted on\)/);
    expect(c.evidence).toMatch(/Model shown: "2\.5 Pro"\./);
    expect(mayPerformAutomatically('click_suggestion')).toBe(false);
    expect(mayPerformAutomatically('confirm_provider_operation')).toBe(false);
  });

  it('warns about model or tool drift against the configured labels and still completes', () => {
    const ins = read(twoTurns({}, { model: '2.5 Flash', tool: 'Canvas' }));
    const c = settle(ins, { ...expected, model: '2.5 Pro', mode: 'Deep Research' });
    expect(c.state).toBe('complete');
    expect(c.evidence).toMatch(/Warning: Gemini: the model shown is "2\.5 Flash", not "2\.5 Pro" \(configured for this session\)/);
    expect(c.evidence).toMatch(/the mode shown is "Canvas", not "Deep Research"/);
    expect(c.evidence).toMatch(/never changes the model picker/);
    // Same labels (case and icon ligatures aside): no warning.
    expect(geminiLabelEvidence({ modelLabel: '2.5 pro keyboard_arrow_down' }, { model: '2.5 Pro' })).toBe('Model shown: "2.5 pro".');
    // No label on the page: nothing to compare, no warning.
    expect(geminiLabelEvidence({}, { model: '2.5 Pro' })).toBe('');
  });

  it('does not read a reply that is still streaming', () => {
    const c = settle(read(twoTurns({}, { generating: true })));
    expect(c.state).toBe('generating');
    expect(c.reply).toBeUndefined();
  });

  it('a stopped response is interrupted, never complete', () => {
    const c = settle(read(twoTurns({ reply: ['Half a synthetic'], stopped: true })));
    expect(c.state).toBe('interrupted');
    expect(c.reply).toBeUndefined();
    expect(c.manualFallback).toMatch(/never picks one of Gemini's other drafts/);
  });

  it('drafts and the thinking panel never leak into the reply', () => {
    const c = settle(read(twoTurns({ drafts: ['Draft two text'], thinking: 'Private reasoning text' })));
    expect(c).toMatchObject({ state: 'complete', reply: 'A finished synthetic answer.' });
  });

  it('an error toast is an error; a usage-limit toast is a quota with its wait', () => {
    expect(settle(read(twoTurns({}, { toast: 'Something went wrong. Please try again.' }))).state).toBe('error');
    const q = settle(read(twoTurns({}, { toast: "You've reached your Deep Research limit. Try again in 3 hours." })));
    expect(q.state).toBe('quota_limited');
    expect(q.retryAfterMs).toBe(3 * 3_600_000);
  });

  it('a short reply that is itself an error notice is an error', () => {
    expect(settle(read(twoTurns({ reply: ['Something went wrong. (13)'] }))).state).toBe('error');
    // A long research reply that discusses errors is research.
    expect(settle(read(twoTurns({ reply: ['Something went wrong in 2019 for the synthetic project.', ...longReply(20)] }))).state).toBe('complete');
  });

  it('a signed-out page needs the owner', () => {
    const c = geminiAdapter.classify(read(geminiSignedOutPage()), expected);
    expect(c.state).toBe('login_required');
    expect(c.manualFallback).toMatch(/Sign in to Gemini yourself/);
  });

  it('a deep-research plan waits for the owner', () => {
    const c = geminiAdapter.classify(read({ tool: 'Deep Research', turns: [{ user: 'q', reply: ['a'] }, { user: 'Next', plan: 'Synthetic plan' }] }), expected, { baseline, now: 0 });
    expect(c.state).toBe('plan_awaiting_approval');
  });

  it('a Drive confirmation dialog needs the owner and nothing is typed', () => {
    const dialog = `<div role="dialog" class="cdk-overlay-pane"><mat-dialog-container role="dialog"><p>Create a new file in Google Drive?</p><button>Cancel</button><button>Create</button></mat-dialog-container></div>`;
    const ins = read(geminiPage(twoTurns({})) + dialog);
    const c = settle(ins);
    expect(c.state).toBe('confirmation_requested');
    expect(c.confirmation?.options).toEqual(['Cancel', 'Create']);
    expect(decideSubmit(sealedTurn(URL), ins, expected, c).action).toBe('manual');
  });
});

/**
 * Automatic coordinator replacement (#31): pure helpers and the card's view
 * of it. Synthetic only.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { autoApprovalProblem, autoSummary, checkNewChatPage, definitelyNotSent, isNewChatPage, manualStepProblem, newChatUrlFor } from '../../src/research/loop/autoRollover';
import type { LoopRolloverView } from '../../src/research/loop/coordinatorRollover';
import type { AutoRolloverRecord } from '../../src/research/orchestration/rollover';
import { RolloverView } from '../../src/ui/components/loop/CoordinatorRolloverCard';
import { T0, chatgptUrl, perplexityUrl } from '../orchestrationFixtures';

const page = (over: Partial<Parameters<typeof checkNewChatPage>[0]> = {}) => ({ url: 'https://chatgpt.com/', composer: { found: true, length: 0 }, generating: false, userCount: 0, assistantCount: 0, ...over });
const auto = (over: Partial<AutoRolloverRecord> = {}): AutoRolloverRecord => ({ approval: { at: T0, loopId: 'loop-1', rolloverId: 'r-1' }, step: 'approved', newChatUrl: 'https://chatgpt.com/', sendAttempts: 0, ...over });

describe('automatic rollover helpers (#31)', () => {
  it('opens the new chat of the same ChatGPT origin, never for another provider', () => {
    expect(newChatUrlFor(chatgptUrl('x'))).toBe('https://chatgpt.com/');
    expect(newChatUrlFor('https://chat.openai.com/c/fixture-abcdef')).toBe('https://chat.openai.com/');
    expect(newChatUrlFor('https://chatgpt.com/g/g-p-fixture123/c/fixture-abcdef')).toBe('https://chatgpt.com/');
    expect(newChatUrlFor(perplexityUrl('x'))).toBeUndefined();
    expect(newChatUrlFor('https://chatgpt.com/')).toBeUndefined();
    expect(newChatUrlFor('not a url')).toBeUndefined();
  });

  it('recognises only the opened new-chat page', () => {
    expect(isNewChatPage('https://chatgpt.com/', 'https://chatgpt.com/')).toBe(true);
    expect(isNewChatPage('https://chatgpt.com/?model=x', 'https://chatgpt.com/')).toBe(true);
    expect(isNewChatPage(chatgptUrl('x'), 'https://chatgpt.com/')).toBe(false);
    expect(isNewChatPage('https://chat.openai.com/', 'https://chatgpt.com/')).toBe(false);
    expect(isNewChatPage('https://chatgpt.com/auth/login', 'https://chatgpt.com/')).toBe(false);
  });

  it('checks the session before typing: signed in, no blocker, an empty new chat, no draft', () => {
    const url = 'https://chatgpt.com/';
    expect(checkNewChatPage(page(), url)).toEqual({ ok: true });
    const bad: [Parameters<typeof checkNewChatPage>[0], RegExp][] = [
      [page({ blocker: { kind: 'login', message: 'Log in' } }), /not signed in/],
      [page({ blocker: { kind: 'captcha', message: 'Verify' } }), /human-verification/],
      [page({ blocker: { kind: 'rate_limit', message: 'Too many requests' } }), /notice/],
      [page({ url: 'https://auth.example.test/login' }), /another site/],
      [page({ url: chatgptUrl('x') }), /existing conversation/],
      [page({ url: 'https://chatgpt.com/gpts' }), /not the ChatGPT new-chat page/],
      [page({ composer: { found: false, length: 0 } }), /message box was not found/],
      [page({ userCount: 1 }), /not empty/],
      [page({ generating: true }), /not empty/],
      [page({ composer: { found: true, length: 12 } }), /draft/],
    ];
    for (const [ins, why] of bad) {
      const r = checkNewChatPage(ins, url);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(why);
    }
    // The extension's own partial text from a definitively unsent first attempt may be replaced.
    expect(checkNewChatPage(page({ composer: { found: true, length: 12 } }), url, true)).toEqual({ ok: true });
  });

  it('only a failure before the click counts as definitively not sent', () => {
    for (const code of ['INVALID_STATE', 'TARGET_NOT_FOUND', 'TARGET_NOT_INTERACTABLE'] as const) expect(definitelyNotSent({ code })).toBe(true);
    for (const code of ['TIMEOUT', 'TAB_NOT_FOUND', 'NAVIGATION_FAILED'] as const) expect(definitelyNotSent({ code })).toBe(false);
  });

  it('binds the approval to the rollover shown and never reuses it', () => {
    expect(autoApprovalProblem(undefined, {})).toBeUndefined();
    expect(autoApprovalProblem(undefined, { rolloverId: 'r-1' })).toMatch(/has ended/);
    const cur = { id: 'r-1', state: 'requested' as const };
    expect(autoApprovalProblem(cur, { rolloverId: 'r-1' })).toBeUndefined();
    expect(autoApprovalProblem(cur, {})).toMatch(/changed since you looked/);
    expect(autoApprovalProblem(cur, { rolloverId: 'r-2' })).toMatch(/changed since you looked/);
    expect(autoApprovalProblem({ ...cur, auto: auto() }, { rolloverId: 'r-1' })).toMatch(/already approved once/);
    expect(autoApprovalProblem({ ...cur, state: 'handoff_prepared' }, { rolloverId: 'r-1' })).toMatch(/past its first step/);
  });

  it('refuses manual steps only while the extension acts on the page', () => {
    for (const step of ['approved', 'opening', 'opened', 'checked', 'sending', 'sent'] as const) expect(manualStepProblem({ auto: auto({ step }) })).toMatch(/running/);
    for (const step of ['unclear', 'captured', 'held', 'done'] as const) expect(manualStepProblem({ auto: auto({ step }) })).toBeUndefined();
    expect(manualStepProblem({})).toBeUndefined();
  });

  it('summarises without a URL, a tab or the prompt', () => {
    const s = autoSummary(auto({ step: 'captured', tabId: 901, master: 'MASTER PROMPT', fingerprint: 'v1:x', newChatUrl: 'https://chatgpt.com/' }));
    expect(s).toEqual({ step: 'captured', label: 'waiting for the confirmation', approvedAt: T0, sendAttempts: 0 });
  });
});

describe('rollover card: automatic replacement (#31)', () => {
  const noop = () => undefined;
  const render = (view: LoopRolloverView, withAuto = true) =>
    renderToStaticMarkup(<RolloverView view={view} busy={false} url="" reply="" onUrl={noop} onReply={noop} onStart={noop} onCapture={noop} onConfirm={noop} onCancel={noop} {...(withAuto && { onAuto: noop })} />);
  const summary = { id: 'rollover:prj-ro:1:x', trigger: 'context_exhausted' as const, oldGeneration: 1, pending: 2, verifyAttempts: 0, createdAt: T0, updatedAt: T0 };

  it('offers "Replace automatically" only where it is available, next to the manual start', () => {
    const idle = render({ loopId: 'l', generation: 1, autoAvailable: true, proposal: { at: T0, evidence: 'ChatGPT reports the conversation is full' } });
    expect(idle).toContain('Replace automatically');
    expect(idle).toContain('Start coordinator rollover');
    expect(idle).toContain('replace it automatically (one approval)');
    expect(render({ loopId: 'l', generation: 1 })).not.toContain('Replace automatically');
    expect(render({ loopId: 'l', generation: 1, autoAvailable: true }, false)).not.toContain('Replace automatically');
    // A manual rollover not yet past its first step can still be handed over, once.
    expect(render({ loopId: 'l', generation: 1, autoAvailable: true, current: { ...summary, state: 'requested' } })).toContain('Replace automatically');
  });

  it('hides the manual inputs while the extension acts, and shows them again when it holds', () => {
    const running = render({ loopId: 'l', generation: 1, autoAvailable: true, current: { ...summary, state: 'requested', auto: { step: 'sent', label: 'waiting for the new chat address', approvedAt: T0, sendAttempts: 1 } } });
    expect(running).toContain('waiting for the new chat address');
    expect(running).toContain('background ChatGPT tab');
    expect(running).not.toContain('New coordinator conversation link');
    expect(running).not.toContain('Replace automatically');
    expect(running).toContain('Cancel rollover');
    const held = render({ loopId: 'l', generation: 1, autoAvailable: true, current: { ...summary, state: 'requested', auto: { step: 'unclear', label: 'on hold: the send could not be confirmed', approvedAt: T0, sendAttempts: 1, stopped: 'It is never typed again automatically.' } } });
    expect(held).toContain('never typed again');
    expect(held).toContain('New coordinator conversation link');
    expect(held).not.toContain('Replace automatically');
  });
});

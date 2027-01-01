import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { composerText } from '../../src/browser/content-side/chat/composerText';
import { extractExactPrompts } from '../../src/research/loop/exactExtract';
import { chatgptAdapter } from '../../src/research/orchestration/adapters/chatgpt';
import { decideSubmit } from '../../src/research/orchestration/adapters/common';
import { geminiAdapter } from '../../src/research/orchestration/adapters/gemini';
import { perplexityAdapter } from '../../src/research/orchestration/adapters/perplexity';
import { extractReceipt } from '../../src/research/orchestration/adapters/researcher';
import { sealedTurn } from '../adapterFixtures';
import { chatgptUrl, geminiUrl, perplexityUrl } from '../orchestrationFixtures';

// Independent synthetic pages, using the DOM boundary rather than a hand-built inspection.
const providers = [
  { name: 'chatgpt', adapter: chatgptAdapter, url: chatgptUrl('synthetic-contract'), user: '<div data-message-author-role="user"></div>', reply: '<div data-message-author-role="assistant"></div>', stop: 'Stop streaming' },
  { name: 'perplexity', adapter: perplexityAdapter, url: perplexityUrl('synthetic-contract'), user: '<div data-testid="user-query"></div>', reply: '<div data-testid="answer"></div>', stop: 'Stop generating response' },
  { name: 'gemini', adapter: geminiAdapter, url: geminiUrl('synthetic-contract'), user: '<user-query></user-query>', reply: '<model-response></model-response>', stop: 'Stop response' },
] as const;
const PROMPT = 'Fixture request · ref bia-0123456789ab\n\n    Keep the indentation and this trailing space. \nUnicode: café and 研究';
const RECEIPT = { type: 'delivery_receipt', assignment_id: 'W-001-A1', agent_id: 'synthetic-researcher', wave_id: 'W-001', status: 'published', document_title: 'Synthetic report', drive_url: 'https://docs.google.com/document/d/syntheticDoc000001/edit' };

function mount(provider: typeof providers[number]) {
  document.title = 'Synthetic conversation';
  const carrier = provider.name === 'gemini' ? ' data-test-id="composer"' :
    provider.name === 'perplexity' ? ' data-testid="follow-up-composer"' : '';
  document.body.innerHTML = `<section id="history">${provider.user}${provider.reply}</section>
    <form${carrier}><div id="editor-v2" role="textbox" contenteditable="true"></div><button type="button" id="dispatch-v2">Send</button></form>`;
  const history = document.querySelector('#history')!;
  const editor = document.querySelector('#editor-v2')!;
  const page = new ChatPage(document, { submitConfirmMs: 250 });
  const append = (role: 'user' | 'reply', text: string) => {
    history.insertAdjacentHTML('beforeend', provider[role]);
    history.lastElementChild!.textContent = text;
    return history.lastElementChild!;
  };
  history.firstElementChild!.textContent = 'Previous question';
  history.lastElementChild!.textContent = 'Previous answer';
  const observe = () => ({ ...page.inspect(provider.name), url: provider.url });
  return { page, observe, append, editor, send: document.querySelector('#dispatch-v2')!, history };
}

afterEach(() => vi.useRealTimers());

describe.each(providers)('$name browser adapter contract', (p) => {
  it('transmits an exact prompt through semantic controls, then reconciles its persisted send from the page', async () => {
    const s = mount(p);
    const expected = { url: p.url };
    const before = s.observe();
    const turn = sealedTurn(p.url, PROMPT);
    expect(decideSubmit(turn, before, expected, p.adapter.classify(before, expected)).action).toBe('type');
    const posts: string[] = [];
    s.send.addEventListener('click', () => {
      const text = composerText(s.editor);
      posts.push(text);
      s.append('user', text);
      s.editor.textContent = '';
    });
    expect(await s.page.insert(p.name, PROMPT)).toMatchObject({ verified: true, length: PROMPT.length });
    expect(s.editor.textContent).toBe(PROMPT);
    expect((await s.page.submit(p.name, PROMPT)).sent).toBe('verified');
    const after = s.observe();
    const interrupted = sealedTurn(p.url, PROMPT, { attemptLog: [{ at: 1, outcome: 'unclear' }] });
    expect(decideSubmit(interrupted, after, expected, p.adapter.classify(after, expected))).toMatchObject({ action: 'reconcile', found: true });
    await expect(s.page.submit(p.name, PROMPT)).rejects.toThrow(/exact prompt/);
    expect(posts).toEqual([PROMPT]);
  });

  it('refuses a whitespace-only change to the prepared composer', async () => {
    const s = mount(p);
    const clicks = vi.fn();
    s.send.addEventListener('click', clicks);
    s.editor.textContent = PROMPT.replace('    Keep', 'Keep');
    await expect(s.page.submit(p.name, PROMPT)).rejects.toThrow(/exact prompt/);
    expect(clicks).not.toHaveBeenCalled();
  });

  it('does not accept an emptied composer as proof and does not retry while the provider response is delayed', async () => {
    vi.useFakeTimers();
    const s = mount(p);
    const clicked = vi.fn(() => { s.editor.textContent = ''; });
    s.send.addEventListener('click', clicked);
    const insertion = s.page.insert(p.name, PROMPT);
    await vi.advanceTimersByTimeAsync(100);
    await insertion;
    const sending = s.page.submit(p.name, PROMPT);
    await vi.advanceTimersByTimeAsync(300);
    expect(await sending).toMatchObject({ sent: 'unclear', userCount: 1 });
    const state = s.observe();
    const turn = sealedTurn(p.url, PROMPT, { attemptLog: [{ at: 1, outcome: 'unclear' }] });
    expect(decideSubmit(turn, state, { url: p.url }, p.adapter.classify(state, { url: p.url }))).toMatchObject({ action: 'reconcile', found: false });
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('waits through delayed history and streaming, then extracts only the completed response', async () => {
    vi.useFakeTimers();
    const s = mount(p);
    const baseline = { userCount: 1, assistantCount: 1 };
    const classify = (poll?: ReturnType<typeof p.adapter.classify>['poll']) =>
      p.adapter.classify(s.observe(), { url: p.url }, { baseline, now: Date.now(), quietMs: 1_000, ...(poll && { poll }) });
    const newer = s.append('user', PROMPT);
    const delayedHistory = s.append('reply', 'An older answer loaded late');
    s.history.insertBefore(delayedHistory, newer);
    expect(classify().state).toBe('awaiting_reply');
    const response = s.append('reply', 'Partial response');
    document.body.insertAdjacentHTML('beforeend', `<button id="stream-v2" aria-label="${p.stop}">■</button>`);
    expect(classify().state).toBe('generating');
    document.querySelector('#stream-v2')!.remove();
    response.textContent = '';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    if (p.name === 'chatgpt') {
      response.insertAdjacentHTML('beforeend', '<h3>Gemini 1</h3>');
      code.textContent = PROMPT;
    } else code.textContent = JSON.stringify(RECEIPT);
    pre.append(code);
    response.append(pre);
    await vi.advanceTimersByTimeAsync(0);
    const settling = classify();
    expect(settling.state).toBe('generating');
    await vi.advanceTimersByTimeAsync(1_050);
    const complete = classify(settling.poll);
    expect(complete.state).toBe('complete');
    if (p.name === 'chatgpt') {
      const prompts = extractExactPrompts({ text: complete.reply!, blocks: s.observe().codeBlocks! }, [{ id: 'synthetic-gemini', label: 'Gemini 1', provider: 'gemini', ordinal: 1, usable: true }]);
      expect(prompts.prompts).toEqual([expect.objectContaining({ text: PROMPT, researcherId: 'synthetic-gemini' })]);
    } else expect(extractReceipt(complete.reply!, { assignmentId: RECEIPT.assignment_id, agentId: RECEIPT.agent_id, waveId: RECEIPT.wave_id })).toMatchObject({ kind: 'receipt' });
  });

  it('halts content-side typing and sending when human verification appears after inspection', async () => {
    const s = mount(p);
    expect(s.observe().blocker).toBeUndefined();
    const clicks = vi.fn();
    s.send.addEventListener('click', clicks);
    s.editor.textContent = PROMPT;
    document.body.insertAdjacentHTML('beforeend', '<div class="g-recaptcha">Synthetic human verification</div>');
    expect(p.adapter.classify(s.observe(), { url: p.url }).state).toBe('captcha');
    await expect(s.page.insert(p.name, 'Replacement')).rejects.toThrow(/Human verification/);
    await expect(s.page.submit(p.name, PROMPT)).rejects.toThrow(/Human verification/);
    expect(s.editor.textContent).toBe(PROMPT);
    expect(clicks).not.toHaveBeenCalled();
  });

  it('keeps passive markers passive and refuses writes once a provider error appears', async () => {
    const s = mount(p);
    document.body.insertAdjacentHTML('beforeend', '<div class="cf-turnstile" hidden></div><input type="hidden" name="cf-turnstile-response">');
    expect(s.observe().blocker).toBeUndefined();
    document.body.insertAdjacentHTML('beforeend', '<div role="alert">A network error occurred.</div>');
    const err = p.adapter.classify(s.observe(), { url: p.url });
    expect(err.state).toBe('error');
    await expect(s.page.insert(p.name, PROMPT)).rejects.toThrow(/network error/);
    expect(s.editor.textContent).toBe('');
  });
});

it('ignores full-profile inline compose and send controls and keeps editor line breaks', async () => {
  const s = mount(providers[0]);
  s.history.firstElementChild!.innerHTML = '<div id="prompt-textarea" contenteditable="true">Owner inline edit</div><button data-testid="send-button">Send</button>';
  const decoy = vi.fn();
  s.history.querySelector('button')!.addEventListener('click', decoy);
  s.editor.innerHTML = '  First<div><br></div><div>    Last&nbsp;</div>';
  const send = vi.fn(() => s.append('user', composerText(s.editor)));
  s.send.addEventListener('click', send);
  expect(composerText(s.editor)).toBe('  First\n\n    Last\u00a0');
  const prompt = '  First\n\n    Last ';
  // Verify the exact prefilled draft without touching the inline editor.
  expect((await s.page.insert('chatgpt', prompt)).verified).toBe(true);
  expect(composerText(s.editor)).toBe('  First\n\n    Last\u00a0');
  expect((await s.page.submit('chatgpt', prompt)).sent).toBe('verified');
  expect(send).toHaveBeenCalledTimes(1);
  expect(decoy).not.toHaveBeenCalled();
  expect(document.querySelector('#prompt-textarea')!.textContent).toBe('Owner inline edit');
});

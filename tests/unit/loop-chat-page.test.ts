import { beforeEach, describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';

/** Minimal stand-ins for the three sites' markup (the selectors in profiles.ts). */
const FIXTURES = {
  chatgpt: `
    <main>
      <div data-message-author-role="user"><div>[Research task X · ref bia-aaaaaaaaaaaa] old prompt</div></div>
      <div data-message-author-role="assistant"><div class="markdown">Old answer</div></div>
    </main>
    <form><div id="prompt-textarea" contenteditable="true" role="textbox"></div>
    <button data-testid="send-button" aria-label="Send prompt">↑</button></form>`,
  perplexity: `
    <div><div data-testid="user-query">first question</div><div id="markdown-content-0">first answer</div></div>
    <textarea id="ask-input" placeholder="Ask a follow-up"></textarea>
    <button data-testid="submit-button" aria-label="Submit">→</button>`,
  gemini: `
    <user-query>hello</user-query><model-response>Hi there</model-response>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button class="send-button" aria-label="Send message">Send</button>`,
} as const;

type Platform = keyof typeof FIXTURES;

/** Wires the fixture's Send button like the real app: posts the message, clears the box, streams a reply. */
function mount(platform: Platform, opts: { ignoreClick?: boolean } = {}) {
  document.body.innerHTML = FIXTURES[platform];
  const send = document.querySelector('button')!;
  send.addEventListener('click', () => {
    if (opts.ignoreClick) return;
    const box = document.querySelector<HTMLElement>('#prompt-textarea, #ask-input, .ql-editor')!;
    const text = box instanceof HTMLTextAreaElement ? box.value : box.innerText ?? box.textContent ?? '';
    const user = document.createElement(platform === 'gemini' ? 'user-query' : 'div');
    if (platform === 'chatgpt') user.setAttribute('data-message-author-role', 'user');
    if (platform === 'perplexity') user.setAttribute('data-testid', 'user-query');
    user.textContent = text;
    document.querySelector('main, div, user-query')!.parentElement!.appendChild(user);
    if (box instanceof HTMLTextAreaElement) box.value = '';
    else box.textContent = '';
  });
  return send;
}

describe('ChatPage (content side, 7.3)', () => {
  let page: ChatPage;
  beforeEach(() => {
    page = new ChatPage(document, { submitConfirmMs: 300 });
  });

  for (const platform of Object.keys(FIXTURES) as Platform[]) {
    it(`${platform}: inspects messages and the composer`, () => {
      mount(platform);
      const ins = page.inspect(platform);
      expect(ins.composer.found).toBe(true);
      expect(ins.canSend).toBe(true);
      expect(ins.generating).toBe(false);
      expect(ins.userCount).toBe(1);
      expect(ins.assistantCount).toBe(1);
      expect(ins.blocker).toBeUndefined();
    });

    it(`${platform}: inserts the complete prompt, verifies it, then submits (6, 7)`, async () => {
      mount(platform);
      const prompt = `[Research task DFS-001 · ref bia-0123456789ab]\n\nLine one of a long prompt.\nLine two with "quotes" and <tags>.`;
      const typed = await page.insert(platform, prompt);
      expect(typed.verified).toBe(true);
      expect(typed.length).toBe(typed.expected);
      const sent = await page.submit(platform, prompt);
      expect(sent.sent).toBe('verified');
      const ins = page.inspect(platform);
      expect(ins.userCount).toBe(2);
      expect(ins.markers).toContain('bia-0123456789ab');
      expect(ins.composer.length).toBe(0);
    });
  }

  it('refuses to click Send when the box does not hold the exact prompt', async () => {
    mount('chatgpt');
    await page.insert('chatgpt', 'the prompt');
    document.querySelector('#prompt-textarea')!.textContent = 'the prompt, edited';
    await expect(page.submit('chatgpt', 'the prompt')).rejects.toThrow(/exact prompt/);
    expect(page.inspect('chatgpt').userCount).toBe(1);
  });

  it('reports an unclear submission when the page shows no sign of the message', async () => {
    mount('gemini', { ignoreClick: true });
    await page.insert('gemini', 'Next');
    expect((await page.submit('gemini', 'Next')).sent).toBe('unclear');
  });

  it('reports a running reply through the Stop button', () => {
    mount('chatgpt');
    document.querySelector('form')!.insertAdjacentHTML('beforeend', '<button data-testid="stop-button" aria-label="Stop streaming">■</button>');
    expect(page.inspect('chatgpt').generating).toBe(true);
  });

  it('detects sign-in pages, CAPTCHAs and error banners and never treats them as ready', () => {
    document.body.innerHTML = '<button data-testid="login-button">Log in</button>';
    expect(page.inspect('chatgpt').blocker?.kind).toBe('login');
    document.body.innerHTML = '<iframe src="https://challenges.cloudflare.com/turnstile"></iframe><textarea id="ask-input"></textarea>';
    expect(page.inspect('perplexity').blocker?.kind).toBe('captcha');
    mount('gemini');
    document.body.insertAdjacentHTML('beforeend', '<div role="alert">You have reached your limit. Try again later.</div>');
    expect(page.inspect('gemini').blocker).toEqual({ kind: 'rate_limit', message: 'You have reached your limit. Try again later.' });
  });

  it('returns the last reply in full, without truncation', () => {
    mount('chatgpt');
    const long = 'x'.repeat(250_000);
    document.querySelector('main')!.insertAdjacentHTML('beforeend', `<div data-message-author-role="assistant">${long}</div>`);
    const ins = page.inspect('chatgpt');
    expect(ins.assistantCount).toBe(2);
    expect(ins.lastAssistantText.length).toBe(250_000);
  });
});

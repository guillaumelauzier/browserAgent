import { describe, expect, it, vi } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { composerText } from '../../src/browser/content-side/chat/composerText';

const EDITOR = {
  gemini: '<input-area-v2><rich-textarea><div class="ql-editor" role="textbox" contenteditable="true"></div></rich-textarea><button aria-label="Send message">Send</button></input-area-v2>',
  perplexity: '<form data-testid="follow-up-composer"><textarea aria-label="Ask a follow-up"></textarea><button type="button" aria-label="Submit">Send</button></form>',
};
const user = (provider: keyof typeof EDITOR, text: string) => provider === 'gemini'
  ? `<user-query><div class="query-text">${text}</div><button aria-label="Edit">Edit</button></user-query>`
  : `<div data-testid="user-query">${text}</div>`;
const assistant = (provider: keyof typeof EDITOR, text: string) => provider === 'gemini'
  ? `<model-response>${text}</model-response>` : `<div data-testid="answer">${text}</div>`;
const aliases = { gemini: 'https://gemini.google.com/u/2/app/fixture012345', perplexity: 'https://www.perplexity.ai/search/fixture012345' };

describe.each(['gemini', 'perplexity'] as const)('%s persistent researcher page', (provider) => {
  it('uses the editor and its own Send despite first-run search and dialog controls', async () => {
    document.title = 'Synthetic research';
    document.body.innerHTML = `<nav><textarea aria-label="Ask a follow-up"></textarea><button>Send</button></nav>
      <dialog open><textarea aria-label="Ask Gemini"></textarea><button>Send</button></dialog>${EDITOR[provider]}`;
    const page = new ChatPage(document, { submitConfirmMs: 40 });
    const text = 'Synthetic prompt  \n\n    indented café  ';
    const clicks = vi.fn();
    const wrong = vi.fn();
    document.querySelectorAll('nav button,dialog button').forEach(button => button.addEventListener('click', wrong));
    document.querySelector('body > :last-child button')!.addEventListener('click', () => {
      clicks();
      document.body.insertAdjacentHTML('beforeend', user(provider, text));
    });
    expect(await page.insert(provider, text)).toMatchObject({ verified: true, length: text.length });
    expect(await page.submit(provider, text)).toMatchObject({ sent: 'verified', userCount: 1 });
    expect(clicks).toHaveBeenCalledOnce();
    expect(wrong).not.toHaveBeenCalled();
  });

  it('re-reads a replaced editor and checks canonical whitespace again at Send', async () => {
    document.body.innerHTML = EDITOR[provider];
    const query = '  synthetic  \n\n  exact\n';
    const page = new ChatPage(document);
    const editor = document.querySelector('textarea,[contenteditable]') as HTMLElement | HTMLTextAreaElement;
    editor.addEventListener('input', () => {
      const replacement = editor.cloneNode(true) as typeof editor;
      if (editor instanceof HTMLTextAreaElement && replacement instanceof HTMLTextAreaElement) replacement.value = editor.value;
      const gap = document.createComment('Editor temporarily unmounted');
      editor.replaceWith(gap);
      setTimeout(() => gap.replaceWith(replacement), 15);
    }, { once: true });
    expect(await page.insert(provider, query)).toMatchObject({ verified: true });
    const replacement = document.querySelector('textarea,[contenteditable]')!;
    expect(replacement).not.toBe(editor);
    expect(composerText(replacement)).toBe(query);
    if (replacement instanceof HTMLTextAreaElement) replacement.value += ' ';
    else replacement.append(' ');
    const clicks = vi.fn();
    document.querySelector('button')!.addEventListener('click', clicks);
    await expect(page.submit(provider, query)).rejects.toThrow(/exact prompt/);
    expect(clicks).not.toHaveBeenCalled();
  });

  it('refuses ambiguous editors and refuses writes in a tab whose assigned conversation no longer matches', async () => {
    document.body.innerHTML = EDITOR[provider].repeat(2);
    const page = new ChatPage(document);
    expect(page.inspect(provider).composer.found).toBe(false);
    await expect(page.insert(provider, 'synthetic')).rejects.toThrow(/PROVIDER_COMPOSER_UNVERIFIED/);
    await expect(page.insert(provider, 'synthetic', aliases[provider])).rejects.toThrow(/PROVIDER_THREAD_CHANGED/);
    await expect(page.submit(provider, 'synthetic', aliases[provider])).rejects.toThrow(/PROVIDER_THREAD_CHANGED/);
    document.body.innerHTML = '<form><textarea aria-label="Ask support" placeholder="Ask support"></textarea><button type="button">Send</button></form>';
    expect(page.inspect(provider).composer.found).toBe(false);
    await expect(page.insert(provider, 'synthetic')).rejects.toThrow(/PROVIDER_COMPOSER_UNVERIFIED/);
  });

  it('single-flights delayed Send and rejects a matching bubble in two new turns', async () => {
    document.body.innerHTML = EDITOR[provider];
    const page = new ChatPage(document, { submitConfirmMs: 150 });
    const exact = 'Newest exact synthetic message';
    await page.insert(provider, exact);
    const button = document.querySelector('button')!;
    const click = vi.fn(() => setTimeout(() => {
      document.body.insertAdjacentHTML('beforeend', user(provider, 'Different newer owner message') + user(provider, exact));
    }, 20));
    button.addEventListener('click', click);
    const first = page.submit(provider, exact);
    const second = await page.submit(provider, exact);
    expect(second).toMatchObject({ sent: 'unclear', evidence: [expect.stringContaining('PROVIDER_SEND_IN_FLIGHT')] });
    expect(await first).toMatchObject({ sent: 'unclear', userCount: 2 });
    expect(click).toHaveBeenCalledOnce();
  });

  it('reads mixed long history, current streaming evidence and only visible current reply content', () => {
    const old = provider === 'gemini'
      ? '<div class="user-query-container">Old</div><div class="model-response-text">Old answer</div>'
      : '<div class="group/query">Old</div><div id="markdown-content-0">Old answer</div>';
    const progress = provider === 'gemini'
      ? '<div data-test-id="research-in-progress">Old progress</div><div class="response-error">Old error</div>'
      : '<div data-testid="research-progress">Old progress</div><div data-testid="answer-error">Old error</div>';
    document.body.innerHTML = old.repeat(30) + user(provider, 'Historical prompt') + assistant(provider, progress) +
      user(provider, 'Current prompt') + assistant(provider, '<div aria-busy="true">Partial</div>') + EDITOR[provider] +
      `<div hidden>${assistant(provider, 'Hidden wrong reply')}</div>`;
    const page = new ChatPage(document);
    expect(page.inspect(provider)).toMatchObject({ userCount: 32, assistantCount: 32, generating: true, lastAssistantText: 'Partial' });
    expect(page.inspect(provider).research).toBeUndefined();
    expect(page.inspect(provider).blocker).toBeUndefined();
    document.querySelector('[aria-busy]')!.outerHTML =
      '<p>Finished synthetic report</p><p aria-hidden="true"><a href="https://docs.google.com/document/d/hiddenSynthetic01/edit">hidden</a></p>' +
      '<p><a href="https://docs.google.com/document/d/visibleSynthetic01/edit">document</a></p>';
    const finished = page.inspect(provider);
    expect(finished.generating).toBe(false);
    expect(finished.lastAssistantText).not.toContain('hidden');
    expect(finished.links).toEqual([{ href: 'https://docs.google.com/document/d/visibleSynthetic01/edit', text: 'document' }]);
  });

  it('distinguishes hidden tokens, a visible human check, expired authentication and real quotas', async () => {
    document.body.innerHTML = EDITOR[provider] + '<input type="hidden" name="cf-turnstile-response">';
    const page = new ChatPage(document);
    expect(page.inspect(provider).blocker).toBeUndefined();
    document.body.insertAdjacentHTML('beforeend', '<div class="h-captcha">Synthetic verification placeholder</div>');
    expect(page.inspect(provider).blocker?.kind).toBe('captcha');
    await expect(page.insert(provider, 'text')).rejects.toThrow(/human verification/i);
    document.querySelector('.h-captcha')!.remove();
    document.body.insertAdjacentHTML('beforeend', '<div role="alert">Your session has expired. Sign in again.</div>');
    expect(page.inspect(provider).blocker?.kind).toBe('login');
    document.querySelector('[role=alert]')!.textContent = provider === 'gemini' ? 'Deep Research limit reached. Try again in 2 hours.' : 'You’ve used all your Pro searches for today.';
    expect(page.inspect(provider).blocker?.kind).toBe('rate_limit');
  });
});

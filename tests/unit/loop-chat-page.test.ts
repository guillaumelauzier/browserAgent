import { beforeEach, describe, expect, it, vi } from 'vitest';
import { composerText, matchesComposerText } from '../../src/browser/content-side/chat/composerText';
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

it('reacquires a replaced coordinator composer and holds an owner draft unchanged', async () => {
  mount('chatgpt', { ignoreClick: true });
  const page = new ChatPage(document, { submitConfirmMs: 250 });
  const old = document.querySelector<HTMLElement>('#prompt-textarea')!;
  old.textContent = 'Owner draft';
  await expect(page.insert('chatgpt', 'Next')).rejects.toThrow(/different or duplicated draft/);
  expect(old.textContent).toBe('Owner draft');
  old.textContent = '';
  expect((await page.insert('chatgpt', 'Next')).verified).toBe(true);
  const replacement = old.cloneNode(true);
  old.replaceWith(replacement);
  const clicked = vi.fn(() => {
    document.querySelector('main')!.insertAdjacentHTML('beforeend', '<div data-message-author-role="user">Next</div>');
  });
  document.querySelector('button')!.addEventListener('click', clicked);
  expect(await page.submit('chatgpt', 'Next')).toMatchObject({ sent: 'verified' });
  expect(clicked).toHaveBeenCalledOnce();
});

it('refuses a prepared Next when the owner edits the latest exchange before Send', async () => {
  const button = mount('chatgpt', { ignoreClick: true });
  const clicked = vi.fn();
  button.addEventListener('click', clicked);
  const page = new ChatPage(document);
  expect((await page.insert('chatgpt', 'Next')).verified).toBe(true);
  document.querySelector('[data-message-author-role="user"]')!.textContent = 'Edited question';
  await expect(page.submit('chatgpt', 'Next')).rejects.toThrow(/conversation changed/);
  expect(clicked).not.toHaveBeenCalled();
});

it('holds a restored draft when a reload has lost the prepared coordinator exchange', async () => {
  const button = mount('chatgpt', { ignoreClick: true });
  const clicked = vi.fn();
  button.addEventListener('click', clicked);
  expect((await new ChatPage(document).insert('chatgpt', 'Next')).verified).toBe(true);
  const reloaded = new ChatPage(document);
  await expect(reloaded.submit('chatgpt', 'Next')).rejects.toThrow(/COORDINATOR_DRAFT_UNVERIFIED/);
  expect(composerText(document.querySelector('#prompt-textarea')!)).toBe('Next');
  expect(clicked).not.toHaveBeenCalled();
});

it('holds Next when the reply is regenerated while the rich editor is preparing the draft', async () => {
  const button = mount('chatgpt', { ignoreClick: true });
  const editor = document.querySelector('#prompt-textarea')!;
  editor.classList.add('ProseMirror');
  const clicked = vi.fn();
  button.addEventListener('click', clicked);
  editor.addEventListener('input', () => {
    if (editor.textContent === 'Next') {
      document.querySelector('[data-message-author-role="assistant"] .markdown')!.textContent = 'Regenerated answer';
    }
  });
  const page = new ChatPage(document);
  await expect(page.insert('chatgpt', 'Next')).rejects.toThrow(/COORDINATOR_HISTORY_CHANGED/);
  expect(composerText(editor)).toBe('Next');
  await expect(page.submit('chatgpt', 'Next')).rejects.toThrow(/COORDINATOR_HISTORY_CHANGED/);
  expect(clicked).not.toHaveBeenCalled();
});

it('recognizes the latest role-less answer after older explicit turns, suppressing streaming and contradictory branches', () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 30, 20));
  document.body.innerHTML = `<main><div>
    <section data-testid="conversation-turn-0"><div data-message-author-role="user">Old prompt</div></section>
    <section data-testid="conversation-turn-1"><div data-message-author-role="assistant">Old answer</div></section>
    <section data-testid="conversation-turn-2"><h5 class="sr-only">You said:</h5>
      <div>New prompt <pre><code>not an assistant assignment</code></pre></div></section>
    <section data-testid="conversation-turn-3" aria-busy="true"><h5 class="sr-only">ChatGPT said:</h5>
      <div><pre><code>Partial draft</code></pre></div></section>
    <section data-testid="conversation-turn-hidden" hidden><div data-message-author-role="assistant">Stale branch</div></section>
  </div><form><div id="prompt-textarea" contenteditable="true"></div>
    <button data-testid="send-button">Send</button></form></main>`;
  const page = new ChatPage(document);
  expect(page.inspect('chatgpt')).toMatchObject({ generating: true, lastAssistantText: '' });
  const answer = document.querySelector('[data-testid="conversation-turn-3"]')!;
  answer.removeAttribute('aria-busy');
  answer.querySelector('code')!.textContent = 'Exact first line\n  indented line';
  const ready = page.inspect('chatgpt');
  expect(ready).toMatchObject({ generating: false, userCount: 2, assistantCount: 2, lastAssistantText: 'Exact first line\n  indented line' });
  expect(ready.codeBlocks?.map((block) => block.text)).toEqual(['Exact first line\n  indented line']);
  const replacement = answer.cloneNode(true) as Element;
  replacement.querySelector('code')!.textContent = 'Edited or regenerated answer';
  answer.replaceWith(replacement);
  expect(page.inspect('chatgpt').lastAssistantText).toBe('Edited or regenerated answer');
  replacement.setAttribute('data-turn', 'user');
  expect(page.inspect('chatgpt').lastAssistantText).toBe('');
});

it('does not click Next twice while a delayed Send is awaiting confirmation', async () => {
  const button = mount('chatgpt', { ignoreClick: true });
  const page = new ChatPage(document, { submitConfirmMs: 300 });
  const clicked = vi.fn(() => setTimeout(() => {
    document.querySelector('main')!.insertAdjacentHTML('beforeend', '<div data-message-author-role="user">Next</div>');
  }, 20));
  button.addEventListener('click', clicked);
  expect((await page.insert('chatgpt', 'Next')).verified).toBe(true);
  const first = page.submit('chatgpt', 'Next');
  expect(await page.submit('chatgpt', 'Next')).toMatchObject({ sent: 'unclear' });
  expect(await first).toMatchObject({ sent: 'verified' });
  expect(clicked).toHaveBeenCalledOnce();
});

it.each(['edited previous message', 'hydrated extra history'])('holds Send as uncertain when the page shows Next with %s', async (change) => {
  const button = mount('chatgpt', { ignoreClick: true });
  const page = new ChatPage(document, { submitConfirmMs: 120 });
  const clicked = vi.fn(() => {
    const main = document.querySelector('main')!;
    if (change === 'edited previous message') {
      main.querySelector('[data-message-author-role="user"]')!.textContent = 'Edited question';
    } else {
      main.insertAdjacentHTML('afterbegin', '<div data-message-author-role="user">An older message</div>');
    }
    main.insertAdjacentHTML('beforeend', '<div data-message-author-role="user">Next</div>');
  });
  button.addEventListener('click', clicked);
  expect((await page.insert('chatgpt', 'Next')).verified).toBe(true);
  expect(await page.submit('chatgpt', 'Next')).toMatchObject({ sent: 'unclear' });
  expect(clicked).toHaveBeenCalledOnce();
});

describe('current Perplexity submitted query bubbles (#33)', () => {
  function userBubble(text: string, collapsed = true): HTMLElement {
    const bubble = document.createElement('div');
    bubble.className = 'group/user-bubble';
    bubble.innerHTML = '<div><span>11:10 PM</span><button aria-label="Edit query"></button><button aria-label="Copy query"></button></div>' +
      '<div><div><div class="overflow-hidden"></div>' +
      (collapsed ? '<span data-testid="toggle-query-expand-button"><button>Read more</button></span>' : '') + '</div></div>';
    bubble.querySelector('.overflow-hidden')!.textContent = text;
    return bubble;
  }
  it('combines legacy and new turns; reads the entire collapsed query, not timestamp or expand controls', async () => {
    mount('perplexity', { ignoreClick: true });
    const text = 'Synthetic assignment ID: TASK-123\n\n' + 'Long synthetic paragraph. '.repeat(260) + '\nFinal unique sentence.';
    const box = document.querySelector<HTMLTextAreaElement>('#ask-input')!;
    box.value = text;
    const click = vi.fn(() => {
      document.body.insertBefore(userBubble(text), box);
      box.value = '';
    });
    document.querySelector('button[data-testid="submit-button"]')!.addEventListener('click', click);
    const page = new ChatPage(document, { submitConfirmMs: 200 });
    expect(page.inspect('perplexity').userCount).toBe(1);
    expect(await page.submit('perplexity', text)).toMatchObject({ sent: 'verified', userCount: 2 });
    expect(click).toHaveBeenCalledOnce();
    expect(page.inspect('perplexity')).toMatchObject({ userCount: 2, lastUserText: text.replace(/\s+/g, ' ').trim().slice(0, 500) });
  });
  it('wakes on a delayed query bubble instead of the full confirmation timeout', async () => {
    mount('perplexity', { ignoreClick: true });
    const text = 'Synthetic query '.repeat(400);
    const box = document.querySelector<HTMLTextAreaElement>('#ask-input')!;
    box.value = text;
    document.querySelector('button[data-testid="submit-button"]')!.addEventListener('click', () => {
      setTimeout(() => {
        document.body.insertBefore(userBubble(text), box);
        box.value = '';
      }, 20);
    });
    const page = new ChatPage(document, { submitConfirmMs: 2000 });
    const start = Date.now();
    expect(await page.submit('perplexity', text)).toMatchObject({ sent: 'verified', userCount: 2 });
    expect(Date.now() - start).toBeLessThan(1500);
  });
  it('does not acknowledge a matching prefix with a different tail, an old bubble, or a quoted bubble inside the response', async () => {
    mount('perplexity', { ignoreClick: true });
    const text = 'Synthetic research prompt '.repeat(250) + 'expected last sentence';
    const box = document.querySelector<HTMLTextAreaElement>('#ask-input')!;
    document.body.insertBefore(userBubble(text), box);
    document.querySelector('[id^="markdown-content-"]')!.append(userBubble(text));
    const page = new ChatPage(document, { submitConfirmMs: 50 });
    expect(page.inspect('perplexity').userCount).toBe(2);
    box.value = text;
    const click = vi.fn(() => {
      document.body.insertBefore(userBubble(text.replace('expected last sentence', 'different last sentence')), box);
      box.value = '';
    });
    document.querySelector('button[data-testid="submit-button"]')!.addEventListener('click', click);
    expect(await page.submit('perplexity', text)).toMatchObject({ sent: 'unclear', userCount: 3 });
    expect(click).toHaveBeenCalledOnce();
  });
  it('reads a short bubble without the expansion control, but refuses an ambiguous message body', () => {
    mount('perplexity', { ignoreClick: true });
    const box = document.querySelector('#ask-input')!;
    const short = userBubble('Short query', false);
    document.body.insertBefore(short, box);
    const page = new ChatPage(document);
    expect(page.inspect('perplexity')).toMatchObject({ userCount: 2, lastUserText: 'Short query' });
    short.append(document.createElement('div'));
    expect(page.inspect('perplexity')).toMatchObject({ userCount: 2, lastUserText: '' });
  });
});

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

  it('waits for a reactive Send button to enable, without pressing it during insertion', async () => {
    const send = mount('chatgpt');
    send.disabled = true;
    setTimeout(() => { send.disabled = false; }, 80);
    const ready = new ChatPage(document, { sendReadyMs: 500, submitConfirmMs: 300 });
    expect((await ready.insert('chatgpt', 'Exact prompt')).verified).toBe(true);
    expect(ready.inspect('chatgpt').userCount).toBe(1);
    expect(send.disabled).toBe(false);
    expect((await ready.submit('chatgpt', 'Exact prompt')).sent).toBe('verified');
  });

  it('does not force a disabled Send or overwrite an edited draft while waiting', async () => {
    const send = mount('chatgpt');
    send.disabled = true;
    const ready = new ChatPage(document, { sendReadyMs: 75 });
    await ready.insert('chatgpt', 'Exact prompt');
    await expect(ready.submit('chatgpt', 'Exact prompt')).rejects.toThrow(/disabled/);
    setTimeout(() => { document.querySelector('#prompt-textarea')!.textContent = 'Owner edit'; }, 20);
    expect((await ready.insert('chatgpt', 'Exact prompt')).verified).toBe(false);
    expect(document.querySelector('#prompt-textarea')!.textContent).toBe('Owner edit');
    expect(ready.inspect('chatgpt').userCount).toBe(1);
  });

  it('reads ProseMirror trailing caret breaks without changing real line breaks or indentation', () => {
    mount('chatgpt');
    const editor = document.querySelector('#prompt-textarea')!;
    editor.classList.add('ProseMirror');
    editor.innerHTML = '<p>First<br class="ProseMirror-trailingBreak"></p><p><br class="ProseMirror-trailingBreak"></p><p>  Last<br><br class="ProseMirror-trailingBreak"></p>';
    expect(composerText(editor)).toBe('First\n\n  Last\n');
    expect(matchesComposerText(editor, 'First\n\n  Last\n')).toBe(true);
    expect(matchesComposerText(editor, 'First\n\n  Last')).toBe(false);
    // A BR without the explicit editor decoration remains data.
    editor.innerHTML = '<p>First<br></p>';
    expect(matchesComposerText(editor, 'First')).toBe(false);
    editor.classList.remove('ProseMirror');
    editor.innerHTML = '<p>First<br class="ProseMirror-trailingBreak"></p>';
    expect(matchesComposerText(editor, 'First')).toBe(false);
  });

  it('waits for a rich editor to normalize the draft and verifies the exact same prompt before Send', async () => {
    const send = mount('chatgpt');
    const editor = document.querySelector('#prompt-textarea')!;
    editor.classList.add('ProseMirror');
    const prompt = 'First\n\n  Last';
    editor.addEventListener('input', () => {
      if (editor.textContent !== prompt) return;
      setTimeout(() => { editor.innerHTML = '<p>First</p><p><br class="ProseMirror-trailingBreak"></p><p>  Last<br class="ProseMirror-trailingBreak"></p>'; }, 20);
    });
    const posted = vi.fn(() => { expect(composerText(editor)).toBe(prompt); });
    // Replace the fixture's original listener (which reads textContent, not paragraphs).
    const replacement = send.cloneNode(true) as HTMLButtonElement;
    send.replaceWith(replacement);
    replacement.addEventListener('click', () => {
      posted();
      const message = document.createElement('div');
      message.setAttribute('data-message-author-role', 'user');
      message.textContent = composerText(editor);
      document.querySelector('main')!.append(message);
    });
    expect((await page.insert('chatgpt', prompt)).verified).toBe(true);
    expect(editor.querySelector('.ProseMirror-trailingBreak')).not.toBeNull();
    expect(posted).not.toHaveBeenCalled();
    expect((await page.submit('chatgpt', prompt)).sent).toBe('verified');
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('uses the rich-editor paste handler when handled (%s), otherwise falls back to native insertion', async (handled) => {
    mount('chatgpt');
    const editor = document.querySelector('#prompt-textarea')!;
    editor.classList.add('ProseMirror');
    // The DOM fixture lacks real clipboard constructors. These stand-ins
    // deliver only the event's explicitly supplied plain text, not a clipboard.
    class Transfer {
      private value = '';
      setData(_type: string, value: string) { this.value = value; }
      getData(_type: string) { return this.value; }
    }
    class PasteEvent extends Event {
      readonly clipboardData: Transfer;
      constructor(type: string, init: EventInit & { clipboardData: Transfer }) {
        super(type, init); this.clipboardData = init.clipboardData;
      }
    }
    vi.stubGlobal('DataTransfer', Transfer);
    vi.stubGlobal('ClipboardEvent', PasteEvent);
    try {
      const prompt = 'First\n  Last';
      const paste = vi.fn((e: Event) => {
        if (handled) {
          e.preventDefault();
          expect((e as PasteEvent).clipboardData.getData('text/plain')).toBe(prompt);
          editor.innerHTML = '<p>First</p><p>  Last<br class="ProseMirror-trailingBreak"></p>';
        }
      });
      editor.addEventListener('paste', paste);
      const native = vi.fn();
      editor.addEventListener('input', native);
      const result = await page.insert('chatgpt', prompt);
      expect(result).toMatchObject({ verified: true, length: prompt.length, method: handled ? 'paste' : 'insertText' });
      expect(paste).toHaveBeenCalledTimes(1);
      if (handled) expect(native).not.toHaveBeenCalled();
      expect(composerText(editor)).toBe(prompt);
      expect(page.inspect('chatgpt').userCount).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not accept or overwrite a late rich-editor draft edit while Send is enabled', async () => {
    const send = mount('chatgpt');
    const editor = document.querySelector('#prompt-textarea')!;
    editor.classList.add('ProseMirror');
    const clicks = vi.fn();
    send.addEventListener('click', clicks);
    editor.addEventListener('input', () => {
      if (editor.textContent === 'Exact prompt') setTimeout(() => { editor.textContent = 'Owner edit'; }, 20);
    });
    expect((await page.insert('chatgpt', 'Exact prompt')).verified).toBe(false);
    expect(editor.textContent).toBe('Owner edit');
    await expect(page.submit('chatgpt', 'Exact prompt')).rejects.toThrow(/exact prompt/);
    expect(clicks).not.toHaveBeenCalled();
  });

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

describe('ChatPage page variants (#32–#34)', () => {
  const inspect = (platform: Platform) => new ChatPage(document).inspect(platform);

  it('reads the alternative layouts each profile lists', () => {
    // ChatGPT: textarea composer and the composer-submit button id.
    document.body.innerHTML = `<div data-message-author-role="user">q</div><div data-message-author-role="assistant">a</div>
      <textarea name="prompt-textarea"></textarea><button id="composer-submit-button">↑</button>`;
    expect(inspect('chatgpt')).toMatchObject({ composer: { found: true }, canSend: true, userCount: 1, assistantCount: 1 });
    // Perplexity: rich-text composer and answer containers by test id.
    document.body.innerHTML = `<h1 class="group/query">q</h1><div data-testid="answer">a</div>
      <div id="ask-input" contenteditable="true"></div><button aria-label="Submit">→</button>`;
    expect(inspect('perplexity')).toMatchObject({ composer: { found: true }, canSend: true, userCount: 1, assistantCount: 1 });
    // Gemini: container classes instead of custom elements.
    document.body.innerHTML = `<div class="user-query-container">q</div><div class="model-response-text">a</div>
      <rich-textarea><div contenteditable="true"></div></rich-textarea><button aria-label="Send message">➤</button>`;
    expect(inspect('gemini')).toMatchObject({ composer: { found: true }, canSend: true, userCount: 1, assistantCount: 1 });
  });

  it('finds localized Send and Stop buttons through the semantic fallback', () => {
    for (const [send, stop] of [['Envoyer', 'Arrêter'], ['Senden', 'Stopp'], ['Enviar', 'Detener']]) {
      document.body.innerHTML = `<div data-message-author-role="assistant">a</div><div contenteditable="true" role="textbox"></div><button>${send}</button>`;
      expect(inspect('chatgpt').canSend, send).toBe(true);
      document.body.insertAdjacentHTML('beforeend', `<button aria-label="${stop}">■</button>`);
      expect(inspect('chatgpt').generating, stop).toBe(true);
    }
  });

  it('never takes an inline edit box inside a message for the composer', () => {
    document.body.innerHTML = `<div data-message-author-role="user"><textarea>edited question</textarea><button>Send</button></div>
      <div data-message-author-role="assistant">a</div>`;
    const ins = inspect('chatgpt');
    expect(ins.composer.found).toBe(false);
    expect(ins.canSend).toBe(false);
    // With the page's own composer present, the edit box is ignored too.
    document.body.insertAdjacentHTML('beforeend', '<div id="prompt-textarea" contenteditable="true"></div>');
    expect(inspect('chatgpt').composer).toEqual({ found: true, length: 0 });
  });

  it('reports a signed-out page that still offers a message box', () => {
    document.body.innerHTML = `${FIXTURES.perplexity}<button data-testid="login-button">Log in</button>`;
    expect(inspect('perplexity').blocker?.kind).toBe('login');
    document.body.innerHTML = `${FIXTURES.chatgpt}<button data-testid="login-button">Log in</button>`;
    expect(inspect('chatgpt').blocker?.kind).toBe('login');
    // A bare "Sign in" button beside a working message box is not enough (it may be unrelated).
    document.body.innerHTML = `${FIXTURES.gemini}<button>Sign in</button>`;
    expect(inspect('gemini').blocker).toBeUndefined();
  });

  it('recognises localized sign-in buttons on a page without a message box', () => {
    for (const name of ['Se connecter', 'Anmelden', 'Iniciar sesión']) {
      document.body.innerHTML = `<button>${name}</button>`;
      expect(inspect('gemini').blocker?.kind, name).toBe('login');
    }
  });

  it('recognises challenge pages by widget, title and wording', () => {
    for (const html of ['<div class="cf-turnstile"></div>', '<div id="challenge-stage"></div>', '<form id="captcha-form"></form>']) {
      document.body.innerHTML = html;
      expect(inspect('perplexity').blocker?.kind, html).toBe('captcha');
    }
    document.body.innerHTML = '<input type="hidden" name="cf-turnstile-response">';
    expect(inspect('perplexity').blocker).toBeUndefined();
    for (const title of ['Just a moment...', 'Un instant…', 'Nur einen Moment…', 'Un momento…', 'Attention Required! | Cloudflare']) {
      document.body.innerHTML = '<p>Checking</p>';
      document.title = title;
      expect(inspect('chatgpt').blocker?.kind, title).toBe('captcha');
    }
    document.title = 'Fixture';
    document.body.innerHTML = '<p>Our systems have detected unusual traffic from your computer network.</p>';
    expect(inspect('gemini').blocker?.kind).toBe('captcha');
    document.body.innerHTML = '<p>Verify you are human by completing the action below.</p>';
    expect(inspect('perplexity').blocker?.kind).toBe('captcha');
    // The same words inside a conversation with a working message box are research, not a challenge.
    mount('gemini');
    document.querySelector('model-response')!.textContent = 'Sites show "verify you are human" checks when traffic looks unusual.';
    expect(inspect('gemini').blocker).toBeUndefined();
  });

  it('labels banners: errors, usage limits and a full conversation', () => {
    const cases: [string, 'error' | 'rate_limit'][] = [
      ['Something went wrong. Please try again.', 'error'],
      ['A network error occurred.', 'error'],
      ['Une erreur s’est produite.', 'error'],
      ['Etwas ist schiefgelaufen.', 'error'],
      ['Algo salió mal.', 'error'],
      ["You've reached our limit of messages per hour.", 'rate_limit'],
      ['Vous avez atteint votre limite. Réessayez dans 2 heures.', 'rate_limit'],
      ['Zu viele Anfragen. Versuchen Sie es in 5 Minuten erneut.', 'rate_limit'],
      ['Has alcanzado tu límite.', 'rate_limit'],
      // A full conversation is an error for the rollover, never a usage limit, even when it says "limit".
      ['This conversation has reached its limit. Start a new chat.', 'error'],
      ['Error: context limit reached', 'error'],
      ["You've reached the maximum length for this conversation.", 'error'],
      ['Cette conversation est trop longue.', 'error'],
      ['Diese Unterhaltung ist zu lang.', 'error'],
      ['Esta conversación es demasiado larga.', 'error'],
    ];
    for (const [text, kind] of cases) {
      mount('chatgpt');
      document.body.insertAdjacentHTML('beforeend', `<div role="alert">${text}</div>`);
      expect(inspect('chatgpt').blocker, text).toEqual({ kind, message: text });
    }
    // An unrelated alert (a toast) is not a blocker.
    mount('chatgpt');
    document.body.insertAdjacentHTML('beforeend', '<div role="alert">Copied to clipboard</div>');
    expect(inspect('chatgpt').blocker).toBeUndefined();
  });

  it('reports a streaming reply without reading it as finished, and an empty reply as empty', () => {
    mount('perplexity');
    document.body.insertAdjacentHTML('beforeend', '<div id="markdown-content-1">Partial ans</div><button aria-label="Stop generating response">■</button>');
    expect(inspect('perplexity')).toMatchObject({ generating: true, assistantCount: 2, lastAssistantText: 'Partial ans' });
    mount('gemini');
    document.querySelector('model-response')!.after(document.createElement('user-query'), document.createElement('model-response'));
    document.querySelectorAll('model-response')[1]!.textContent = '   ';
    expect(inspect('gemini')).toMatchObject({ assistantCount: 2, lastAssistantText: '' });
  });

  it('cuts a reply at the inspection cap so the adapters can refuse it', () => {
    mount('chatgpt');
    document.querySelector('main')!.insertAdjacentHTML('beforeend', `<div data-message-author-role="assistant">${'y'.repeat(1_000_050)}</div>`);
    expect(inspect('chatgpt').lastAssistantText.length).toBe(1_000_000);
  });

  it('reports Perplexity deep research running and done', () => {
    document.body.innerHTML = `${FIXTURES.perplexity}<div data-testid="deep-research-status" data-state="running">Researching · 18 sources</div>`;
    expect(inspect('perplexity').research).toEqual({ state: 'running', text: 'Researching · 18 sources' });
    document.body.innerHTML = `${FIXTURES.perplexity}<div data-testid="deep-research-status" data-state="done">Research complete</div>`;
    expect(inspect('perplexity').research?.state).toBe('done');
  });

  it('reports a Gemini plan behind a localized approval button, never clicking it', () => {
    for (const name of ['Lancer la recherche', 'Recherche starten', 'Iniciar investigación', 'Start research']) {
      document.body.innerHTML = `${FIXTURES.gemini}<model-response><div>Plan<button>${name}</button></div></model-response>`;
      let clicked = false;
      document.querySelector('model-response:last-of-type button')!.addEventListener('click', () => (clicked = true));
      expect(inspect('gemini').research?.state, name).toBe('plan');
      expect(clicked).toBe(false);
    }
  });
});

describe('full posted-message proof', () => {
  it.each(['chatgpt', 'perplexity', 'gemini'] as const)('compares the whole %s message, including a changed tail beyond the preview', async platform => {
    const { submittedMatches } = await import('../../src/research/loop/exactLoop');
    mount(platform);
    const page = new ChatPage(document);
    const prompt = 'Synthetic research task\n\n' + 'Long assignment café 🚀. '.repeat(320) + 'Final requirement.';
    const node = document.querySelector<HTMLElement>({ chatgpt: '[data-message-author-role=user]', perplexity: '[data-testid=user-query]', gemini: 'user-query' }[platform])!;
    node.textContent = prompt;
    const correct = page.inspect(platform);
    expect(correct.lastUserText.length).toBe(500);
    expect(correct.lastUserFingerprint).toBeTruthy();
    expect(submittedMatches(correct.lastUserText, prompt, correct.lastUserFingerprint)).toBe(true);
    // Older content builds have only a preview, which cannot verify this prompt.
    expect(submittedMatches(correct.lastUserText, prompt)).toBe(false);
    node.textContent = prompt.replace('Final requirement.', 'Wrong last sentence.');
    const wrong = page.inspect(platform);
    expect(wrong.lastUserText).toBe(correct.lastUserText);
    expect(submittedMatches(wrong.lastUserText, prompt, wrong.lastUserFingerprint)).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { composerText } from '../../src/browser/content-side/chat/composerText';

function mount(platform: 'perplexity' | 'gemini') {
  document.body.innerHTML = platform === 'perplexity'
    ? '<form><div role="textbox" data-lexical-editor="true" contenteditable="true"><p><br></p></div><button type="button" aria-label="Submit"></button></form>'
    : '<rich-textarea><div class="ql-editor" role="textbox" contenteditable="true"></div></rich-textarea><button aria-label="Send message"></button>';
  const box = document.querySelector<HTMLElement>('[contenteditable]')!;
  const click = vi.fn();
  document.querySelector('button')!.addEventListener('click', click);
  return { page: new ChatPage(document, { submitConfirmMs: 0 }), box, click };
}

afterEach(() => vi.unstubAllGlobals());

describe('single-write researcher drafts', () => {
  it('pastes a long Lexical prompt once, waits for asynchronous rendering and reuses an exact retry', async () => {
    const { page, box, click } = mount('perplexity');
    const text = 'Assignment\n\n' + 'Long synthetic text. '.repeat(320) + '\nLast';
    vi.stubGlobal('DataTransfer', class {
      value = '';
      setData(_type: string, value: string) { this.value = value; }
      getData() { return this.value; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer;
      constructor(type: string, opts: ClipboardEventInit) { super(type, opts); this.clipboardData = opts.clipboardData!; }
    });
    const paste = vi.fn((event: Event) => {
      event.preventDefault();
      const value = (event as ClipboardEvent).clipboardData!.getData('text/plain');
      setTimeout(() => {
        const p = document.createElement('p');
        value.split('\n').forEach((line, i) => { if (i) p.append(document.createElement('br')); p.append(line); });
        box.replaceChildren(p);
      }, 100);
    });
    box.addEventListener('paste', paste);
    const input = vi.fn();
    box.addEventListener('input', input);
    const first = page.insert('perplexity', text);
    await expect(page.insert('perplexity', text)).rejects.toThrow(/still being verified/);
    expect((await first).verified).toBe(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await page.insert('perplexity', text)).toMatchObject({ verified: true, length: text.length });
    }
    expect(paste).toHaveBeenCalledOnce();
    expect(input).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(composerText(box)).toBe(text);
  });

  it.each(['perplexity', 'gemini'] as const)('leaves repeated, partial and unrelated %s drafts untouched', async platform => {
    const { page, box, click } = mount(platform);
    for (const draft of ['first'.repeat(6), 'fir', 'other']) {
      box.textContent = draft;
      await expect(page.insert(platform, 'first')).rejects.toThrow(/left unchanged/);
      expect(box.textContent).toBe(draft);
      await expect(page.submit(platform, 'first')).rejects.toThrow(/exact prompt/);
    }
    expect(click).not.toHaveBeenCalled();
  });

  it('blocks even an exact draft when Perplexity shows its length error', async () => {
    const { page, box, click } = mount('perplexity');
    box.textContent = 'draft';
    box.insertAdjacentHTML('beforebegin', '<div>Your query is 1,133 characters over the limit. Shorten it to submit.</div>');
    await expect(page.insert('perplexity', 'draft')).rejects.toThrow(/query limit/);
    await expect(page.submit('perplexity', 'draft')).rejects.toThrow(/query limit/);
    expect(click).not.toHaveBeenCalled();
  });

  it('reports the accessible character-overflow banner as a draft error, not a usage quota', async () => {
    const { page, box, click } = mount('perplexity');
    box.textContent = 'draft';
    const warning = 'Your query is 1,133 characters over the limit. Shorten it to submit.';
    box.insertAdjacentHTML('beforebegin', '<div role="alert">' + warning + '</div>');
    expect(page.inspect('perplexity').blocker).toEqual({ kind: 'error', message: warning });
    await expect(page.insert('perplexity', 'draft')).rejects.toThrow(/characters over the limit/);
    await expect(page.submit('perplexity', 'draft')).rejects.toThrow(/characters over the limit/);
    expect(click).not.toHaveBeenCalled();
    box.previousElementSibling!.remove();
    expect(page.inspect('perplexity').blocker).toBeUndefined();
    expect(await page.insert('perplexity', 'draft')).toMatchObject({ verified: true, length: 5 });
    box.insertAdjacentHTML('beforebegin', '<div role="alert">You have reached your usage limit. Try again in 5 minutes.</div>');
    expect(page.inspect('perplexity').blocker?.kind).toBe('rate_limit');
    await expect(page.submit('perplexity', 'draft')).rejects.toThrow(/usage limit/);
    expect(click).not.toHaveBeenCalled();
  });

  it('reads each Quill chip destination, preserving blank lines, and checks again immediately before Send', async () => {
    const { page, box, click } = mount('gemini');
    const url = 'https://docs.example.test/file/123?x=1';
    const chip = '<span class="inline-chip">\ufeff<span contenteditable="false"><a class="inline-chip-pill" href="' + url + '">Title</a></span>\ufeff</span>';
    box.innerHTML = '<p>Review ' + chip + '</p><p><br></p><p>  Compare ' + chip + '.</p>';
    const expected = 'Review ' + url + '\n\n  Compare ' + url + '.';
    expect(await page.insert('gemini', expected)).toMatchObject({ verified: true, length: expected.length });
    box.querySelector('a')!.setAttribute('href', url.replace('123', '124'));
    await expect(page.submit('gemini', expected)).rejects.toThrow(/exact prompt/);
    expect(click).not.toHaveBeenCalled();
    box.innerHTML = '<a class="inline-chip-pill" href="' + url + '">Title</a>';
    expect(composerText(box)).toBe('Title');
    box.innerHTML = chip + '\ufeff';
    expect(composerText(box)).toBe(url + '\ufeff');
  });

  it('ignores a historical Gemini plan only after a later exchange, never a current plan or active generation', async () => {
    const { page, box, click } = mount('gemini');
    const plan = '<model-response><deep-research-confirmation-widget><button>Start research</button></deep-research-confirmation-widget></model-response>';
    document.body.insertAdjacentHTML('afterbegin', plan + '<user-query>Later</user-query>');
    await expect(page.insert('gemini', 'draft')).rejects.toThrow(/approval/);
    box.parentElement!.insertAdjacentHTML('beforebegin', '<model-response>Done</model-response>');
    expect((await page.insert('gemini', 'draft')).verified).toBe(true);
    document.body.insertAdjacentHTML('beforeend', '<button aria-label="Stop response"></button>');
    await expect(page.submit('gemini', 'draft')).rejects.toThrow(/generating/);
    document.body.insertAdjacentHTML('beforeend', plan);
    await expect(page.submit('gemini', 'draft')).rejects.toThrow(/approval/);
    expect(click).not.toHaveBeenCalled();
  });
});

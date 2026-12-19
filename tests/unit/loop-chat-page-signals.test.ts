/**
 * ChatPage latest-response signals (Milestone 03, #33, #34): suggestions,
 * links, sources, confirmations, interruptions and page labels are read from
 * the LATEST response only. Synthetic markup approximating the public UIs of
 * Perplexity, Gemini and ChatGPT; not live-verified.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { CHAT_SIGNAL_BOUNDS } from '../../src/research/orchestration/adapters/notices';

const composer = `<textarea id="ask-input" placeholder="Ask a follow-up"></textarea><button data-testid="submit-button" aria-label="Submit">→</button>`;

/** A Perplexity-like thread: one older exchange and the latest one. */
function pplxThread(latest: string, opts: { olderExtra?: string; after?: string } = {}) {
  return `
    <header><span data-testid="thread-title">Synthetic thread title</span>
      <button aria-label="Choose a model">Synthetic Model</button>
      <div role="radiogroup" aria-label="Search mode"><button role="radio" aria-checked="false">Search</button><button role="radio" aria-checked="true">Research</button></div>
    </header>
    <main>
      <div data-testid="thread-entry">
        <div data-testid="user-query">first question</div>
        <div data-testid="sources"><a href="https://old.example.test/a">Old source</a></div>
        <div id="markdown-content-0"><div class="prose">Older answer with <a href="https://old.example.test/link">old link</a>.</div></div>
        <div data-testid="related-questions"><button>Old suggestion one</button><button>Old suggestion two</button></div>
        ${opts.olderExtra ?? ''}
      </div>
      <div data-testid="thread-entry">
        <div data-testid="user-query">second question</div>
        ${latest}
      </div>
      ${opts.after ?? ''}
    </main>
    ${composer}`;
}

describe('ChatPage latest-response signals', () => {
  let page: ChatPage;
  beforeEach(() => {
    page = new ChatPage(document);
  });

  it('reads suggestions, links and sources of the latest response only', () => {
    document.body.innerHTML = pplxThread(`
      <div data-testid="sources">
        <a href="https://src.example.test/1" title="Source one">1</a>
        <a href="http://insecure.example.test/">insecure</a>
        <a href="javascript:alert(1)">js</a>
      </div>
      <div id="markdown-content-1"><div class="prose">Latest answer. See <a href="https://example.test/report">the report</a>,
        <a href="javascript:alert(1)">bad</a>, <a href="data:text/html,hi">data</a> and <a href="http://example.test/">plain http</a>.</div>
        <button aria-label="Copy"><span>content_copy</span></button></div>
      <div data-testid="related-questions"><button>New follow-up A</button><div role="button">New follow-up B</div></div>`);
    const ins = page.inspect('perplexity');
    expect(ins.assistantCount).toBe(2);
    expect(ins.lastAssistantText).not.toContain('content_copy');
    expect(ins.lastAssistantText).toMatch(/^Latest answer\. See the report/);
    expect(ins.suggestions).toEqual(['New follow-up A', 'New follow-up B']);
    expect(ins.links).toEqual([{ href: 'https://example.test/report', text: 'the report' }]);
    expect(ins.sources).toEqual([{ href: 'https://src.example.test/1', title: 'Source one' }]);
    expect(ins.conversationTitle).toBe('Synthetic thread title');
    expect(ins.modelLabel).toBe('Synthetic Model');
    expect(ins.modeLabel).toBe('Research');
    expect(ins.confirmation).toBeUndefined();
    expect(ins.interrupted).toBeUndefined();
  });

  it('ignores suggestions, sources and confirmations of an older response', () => {
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Latest answer, no extras.</div></div>`, {
      olderExtra: `<div data-testid="confirmation-request">Create the doc? <button>Yes</button><button>No</button></div>`,
    });
    const ins = page.inspect('perplexity');
    expect(ins.suggestions).toBeUndefined();
    expect(ins.sources).toBeUndefined();
    expect(ins.links).toBeUndefined();
    expect(ins.confirmation).toBeUndefined();
  });

  it('reports nothing response-scoped while a newer user message has no reply yet', () => {
    document.body.innerHTML = pplxThread(
      `<div id="markdown-content-1"><div class="prose">Shall I create the Google Doc now? (yes/no)</div></div>
       <div data-testid="related-questions"><button>Follow-up</button></div>`,
      { after: `<div data-testid="thread-entry"><div data-testid="user-query">third question</div></div>` },
    );
    const ins = page.inspect('perplexity');
    expect(ins.userCount).toBe(3);
    expect(ins.suggestions).toBeUndefined();
    expect(ins.confirmation).toBeUndefined();
  });

  it('bounds suggestions, links and their text', () => {
    const chips = Array.from({ length: 20 }, (_, i) => `<button>${i} ${'S'.repeat(300)}</button>`).join('');
    const links = Array.from({ length: 150 }, (_, i) => `<a href="https://example.test/${i}">${'L'.repeat(400)}</a>`).join(' ');
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Answer ${links}</div></div><div data-testid="related-questions">${chips}</div>`);
    const ins = page.inspect('perplexity');
    expect(ins.suggestions).toHaveLength(CHAT_SIGNAL_BOUNDS.suggestions);
    expect(ins.suggestions!.every((s) => s.length <= CHAT_SIGNAL_BOUNDS.suggestionChars)).toBe(true);
    expect(ins.links).toHaveLength(CHAT_SIGNAL_BOUNDS.links);
    expect(ins.links!.every((l) => l.text.length <= CHAT_SIGNAL_BOUNDS.linkTextChars)).toBe(true);
  });

  it('reads a confirmation with buttons inside the latest response', () => {
    document.body.innerHTML = pplxThread(`
      <div id="markdown-content-1"><div class="prose">I can save this to Drive.</div>
        <div data-testid="confirmation-request">Create Google Doc "SYN-001-Report" in folder "Synthetic"? <button>Yes</button><button>No</button><button aria-label="More options">⋯</button></div>
      </div>`);
    const ins = page.inspect('perplexity');
    expect(ins.confirmation?.options).toEqual(['Yes', 'No']);
    expect(ins.confirmation?.text).toMatch(/^Create Google Doc "SYN-001-Report" in folder "Synthetic"\?/);
  });

  it('reads a confirmation in an open dialog', () => {
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Ready.</div></div>`, {
      after: `<div role="alertdialog"><p>Allow the assistant to create a file in Drive?</p><button>Allow</button><button>Cancel</button></div>`,
    });
    expect(page.inspect('perplexity').confirmation?.options).toEqual(['Allow', 'Cancel']);
  });

  it('a dialog without answer buttons is not a confirmation', () => {
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Ready.</div></div>`, {
      after: `<div role="alertdialog"><p>Tips</p><button>Learn more</button></div>`,
    });
    expect(page.inspect('perplexity').confirmation).toBeUndefined();
  });

  it('detects a text-level confirmation in the final paragraph, never an optional offer', () => {
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Findings…

Would you like me to create the Google Doc "SYN-001-Report" in the folder "Synthetic"?</div></div>`);
    expect(page.inspect('perplexity').confirmation?.options).toEqual(['Yes', 'No']);
    document.body.innerHTML = pplxThread(`<div id="markdown-content-1"><div class="prose">Findings…

Let me know if you'd like more detail.</div></div>`);
    expect(page.inspect('perplexity').confirmation).toBeUndefined();
  });

  it('Gemini: reads the reply body without icon ligatures, and a stopped reply', () => {
    document.body.innerHTML = `
      <user-query>hello</user-query>
      <model-response><mat-icon>thumb_up</mat-icon><message-content>Partial research text</message-content>
        <div class="stopped-draft-message">You stopped this response</div></model-response>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send message">Send</button>`;
    const ins = page.inspect('gemini');
    expect(ins.lastAssistantText).toBe('Partial research text');
    expect(ins.interrupted).toBe('You stopped this response');
    expect(ins.confirmation).toBeUndefined();
  });

  it('Gemini: a stopped reply notice as the final line of the reply text', () => {
    document.body.innerHTML = `
      <user-query>hello</user-query><model-response><message-content>Partial text
Response stopped</message-content></model-response>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`;
    expect(page.inspect('gemini').interrupted).toBe('Response stopped');
  });

  it('an older stopped reply is not reported', () => {
    document.body.innerHTML = `
      <user-query>one</user-query><model-response><message-content>Partial</message-content><div class="stopped-draft-message">You stopped this response</div></model-response>
      <user-query>two</user-query><model-response><message-content>Complete answer.</message-content></model-response>
      <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>`;
    expect(page.inspect('gemini').interrupted).toBeUndefined();
  });

  it('ChatGPT: no signals on a plain reply', () => {
    document.body.innerHTML = `
      <main><div data-message-author-role="user">q</div><div data-message-author-role="assistant"><div class="markdown">Plain answer.</div></div></main>
      <form><div id="prompt-textarea" contenteditable="true" role="textbox"></div><button data-testid="send-button">↑</button></form>`;
    const ins = page.inspect('chatgpt');
    expect(ins.lastAssistantText).toBe('Plain answer.');
    for (const k of ['suggestions', 'confirmation', 'interrupted', 'links', 'sources'] as const) expect(ins[k]).toBeUndefined();
  });
});

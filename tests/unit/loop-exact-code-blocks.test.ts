/**
 * Exact mode: the content side reports the latest reply's code blocks exactly
 * (what the Copy button copies) with the label text written before each.
 * Synthetic markup approximating a chat page; not live-verified.
 */
import { describe, expect, it } from 'vitest';
import { ChatPage, codeBlocksOf } from '../../src/browser/content-side/chat/ChatPage';
import { extractExactPrompts, type ExactRosterEntry } from '../../src/research/loop/exactExtract';

function el(html: string): Element {
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
}

describe('codeBlocksOf', () => {
  it('returns the <code> text exactly, the language and the labels between blocks', () => {
    const root = el(`
      <p>Prompts for this wave.</p>
      <h3>Perplexity 01</h3>
      <pre><div class="header"><span>plaintext</span><button>Copy code</button></div><code class="language-text">Line one  \n\n    indented 🚀\n</code></pre>
      <ol><li><p>Gemini 02</p><pre><code>Second</code></pre></li></ol>
      <p>Reply Next when done.</p>`);
    expect(codeBlocksOf(root)).toEqual([
      { text: 'Line one  \n\n    indented 🚀\n', lang: 'text', before: 'Prompts for this wave.\nPerplexity 01' },
      { text: 'Second', before: 'Gemini 02' },
    ]);
  });

  it('ignores a <pre> nested in another and returns nothing without blocks', () => {
    expect(codeBlocksOf(el('<pre><code>outer<pre>inner</pre></code></pre>'))).toHaveLength(1);
    expect(codeBlocksOf(el('<p>No blocks</p>'))).toEqual([]);
  });
});

describe('ChatGPT role-labelled turn layouts (#422)', () => {
  const roster: ExactRosterEntry[] = Array.from({ length: 8 }, (_, i) => ({
    id: `synthetic-${i + 1}`,
    provider: i < 4 ? 'perplexity' : 'gemini',
    ordinal: i % 4 + 1,
    label: `${i < 4 ? 'Perplexity' : 'Gemini'} ${i % 4 + 1}`,
    usable: true,
  }));
  const prompts = roster.map((_, i) => `Research task ${i + 1}\n\n  preserve indentation and spaces  `);
  function mount(extra = '') {
    document.body.innerHTML = `
      <main>
        <article data-testid="conversation-turn-1" data-turn="user"><div data-message-author-role="user">Old question</div></article>
        <article data-testid="conversation-turn-2" data-turn="assistant"><div data-message-author-role="assistant"><div class="markdown">Old answer</div></div></article>
        <article data-testid="conversation-turn-3" data-turn="user">New question</article>
        <article data-testid="conversation-turn-4" data-turn="assistant">
          <aside><h3>Gemini 1</h3><pre><code>Not an assignment</code></pre></aside>
          <div class="markdown">${roster.map((entry, i) => `<h3>${entry.label}</h3><pre><code>${prompts[i]}</code></pre>`).join('')}</div>
          <button>Copy</button>
        </article>
        ${extra}
      </main>
      <aside><article data-turn="assistant"><div class="markdown"><pre><code>Sidebar summary</code></pre></div></article></aside>
      <form><div id="prompt-textarea" contenteditable="true" role="textbox"></div><button data-testid="send-button">Send</button></form>`;
    return new ChatPage(document);
  }

  it('reads the newest explicit assistant turn, maps all eight blocks without altering their text, and counts mixed wrappers once', () => {
    const ins = mount().inspect('chatgpt');
    expect(ins.userCount).toBe(2);
    expect(ins.assistantCount).toBe(2);
    expect(ins.generating).toBe(false);
    expect(ins.lastAssistantText).not.toContain('Not an assignment');
    expect(ins.codeBlocks?.map((block) => block.text)).toEqual(prompts);
    const extraction = extractExactPrompts({ text: ins.lastAssistantText, blocks: ins.codeBlocks }, roster);
    expect(extraction.error).toBeUndefined();
    expect(extraction.prompts.map((prompt) => ({ id: prompt.researcherId, text: prompt.text, problem: prompt.problem })))
      .toEqual(roster.map((entry, i) => ({ id: entry.id, text: prompts[i], problem: undefined })));
  });

  it('reads role-main and standalone explicitly identified conversation articles, not a complementary panel', () => {
    const page = mount();
    const html = document.body.innerHTML;
    // No native main tag; one conversation article has lost its test id.
    document.body.innerHTML = html.replace('<main>', '<div role="main">').replace('</main>', '</div>').replace('data-testid="conversation-turn-4" ', '');
    expect(page.inspect('chatgpt').codeBlocks?.map((b) => b.text)).toEqual(prompts);
    // No main landmark at all, but the standalone articles carry a test id and role.
    document.body.innerHTML = html.replace('<main>', '<div>').replace('</main>', '</div>').replace('</form>', '</form><div role="complementary"><article data-testid="conversation-turn-99" data-turn="assistant"><div class="markdown">Not the conversation</div></article></div>');
    const ins = page.inspect('chatgpt');
    expect(ins.assistantCount).toBe(2);
    expect(ins.userCount).toBe(2);
    expect(ins.codeBlocks?.map((b) => b.text)).toEqual(prompts);
    expect(ins.readDiagnostic).toBeUndefined();
  });

  it('automatically reports fixed counts for an unreadable page without serializing its content', () => {
    const fakePrivate = 'Synthetic private text must stay out of Read QA';
    document.body.innerHTML = `<div role="main"><div data-testid="conversation-turn-unknown"><div class="markdown"><pre><code>${fakePrivate}</code></pre></div></div></div>
      <aside><article data-turn="assistant"><div class="markdown">Not a turn</div></article></aside>`;
    const ins = new ChatPage(document).inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
    expect(ins.readDiagnostic).toMatchObject({
      main: 0, roleMain: 1, articles: 1, conversationTurns: 1, legacyUser: 0, legacyAssistant: 0,
      alternateUser: 0, alternateAssistant: 1, markdown: 2, pre: 1, frames: 0,
    });
    expect(Object.keys(ins.readDiagnostic!).sort()).toEqual(['alternateAssistant','alternateUser','articles','buildCommit','conversationTurns','frames','legacyAssistant','legacyUser','main','markdown','pre','ready','roleMain','visibility'].sort());
    expect(JSON.stringify(ins.readDiagnostic)).not.toContain(fakePrivate);
    expect(JSON.stringify(ins.readDiagnostic)).not.toContain('conversation-turn-unknown');
  });

  it('does not adopt earlier prompts while a newer explicit user turn waits', () => {
    const ins = mount('<article data-testid="conversation-turn-5" data-turn="user">Another question</article>').inspect('chatgpt');
    expect(ins.userCount).toBe(3);
    expect(ins.assistantCount).toBe(2);
    expect(ins.lastAssistantText).toBe('');
    expect(ins.codeBlocks).toBeUndefined();
  });

  it('counts a newer explicit turn but does not extract from an ambiguous body', () => {
    const ins = mount('<article data-turn="assistant"><div class="markdown">One</div><div class="markdown"><pre><code>Two</code></pre></div></article>').inspect('chatgpt');
    expect(ins.assistantCount).toBe(3);
    expect(ins.lastAssistantText).toBe('');
    expect(ins.codeBlocks).toBeUndefined();
  });

  it('does not mistake an unlabelled main panel or a sidebar or hidden turn for an assistant reply', () => {
    document.body.innerHTML = `<main><div class="markdown"><pre><code>Unlabelled</code></pre></div>
      <article data-turn="assistant" hidden><div class="markdown">Hidden</div></article>
      <aside><article data-turn="assistant"><div class="markdown">Summary</div></article></aside></main>`;
    const ins = new ChatPage(document).inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
  });

  it('keeps the generation guard and excludes inline message controls from the composer', () => {
    const page = mount('<article data-turn="user"><div contenteditable="true" role="textbox">Inline edit</div></article>');
    document.querySelector('form')!.insertAdjacentHTML('beforeend', '<button data-testid="stop-button" aria-label="Stop streaming">Stop</button>');
    const ins = page.inspect('chatgpt');
    expect(ins.generating).toBe(true);
    expect(ins.composer.length).toBe(0);
  });
});

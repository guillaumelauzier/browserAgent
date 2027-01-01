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
    expect(Object.keys(ins.readDiagnostic!).sort()).toEqual(['alternateAssistant','alternateUser','articles','buildCommit','conversationTurns','frames','legacyAssistant','legacyUser','main','markdown','pre','ready','roleMain','visibility','semanticState','semanticUserAnchors','semanticAssistantAnchors'].sort());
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


describe('ChatGPT role-less conversation with native turn actions (#422)', () => {
  const roster: ExactRosterEntry[] = Array.from({ length: 8 }, (_, i) => ({
    id: `fixture-researcher-${i + 1}`,
    provider: i < 4 ? 'perplexity' : 'gemini', ordinal: i % 4 + 1,
    label: `${i < 4 ? 'Perplexity' : 'Gemini'} ${i % 4 + 1}`, usable: true,
  }));
  const prompts = roster.map((_, i) => `Synthetic task ${i + 1}\n\n  indented text  `);
  const copy = '<button aria-label="Copy"><svg aria-hidden="true"></svg></button>';
  const user = (text: string) => `<div class="turn"><div class="body"><p>${text}</p></div><div>${copy}<button data-testid="edit-turn-action-button">Edit</button></div></div>`;
  const assistant = (count = 8) => `<div class="turn"><div class="body">${roster.slice(0,count).map((r,i) => `<h3>${r.label}</h3><pre><code>${prompts[i]}</code></pre>`).join('')}</div><div>${copy}<button aria-label="Good response">Like</button><button aria-label="Bad response">Dislike</button></div></div>`;
  function mount(contents: string, tail = ''): ChatPage {
    document.body.innerHTML = `<main><div class="transcript">${contents}</div>${tail}<form><div id="prompt-textarea" role="textbox" contenteditable="true"></div><button data-testid="send-button">Send</button></form></main>`;
    return new ChatPage(document);
  }

  it('recovers a role-less finished assistant response with all eight blocks intact', () => {
    const page = mount(user('Delegation request') + assistant());
    const ins = page.inspect('chatgpt');
    expect(ins).toMatchObject({ userCount: 1, assistantCount: 1, generating: false, composer: { found: true } });
    expect(ins.codeBlocks?.map((b) => b.text)).toEqual(prompts);
    expect(ins.lastAssistantText).not.toContain('Dislike');
    expect(ins.readDiagnostic).toBeUndefined();
    const ex = extractExactPrompts({ text: ins.lastAssistantText, blocks: ins.codeBlocks }, roster);
    expect(ex.error).toBeUndefined();
    expect(ex.prompts.map(({ researcherId, text }) => ({ researcherId, text }))).toEqual(roster.map((r,i) => ({ researcherId: r.id, text: prompts[i] })));
  });

  it.each([['Thumbs up', 'Thumbs down'], ['Like', 'Dislike'], ['Helpful', 'Not helpful']])('pairs alternate feedback %s with %s', (up, down) => {
    const x = assistant().replace('Good response', up).replace('Bad response', down);
    expect(mount(user('Question') + x).inspect('chatgpt').codeBlocks?.map(b => b.text)).toEqual(prompts);
  });

  it('reads three alternating turns without ratings only with response-specific Copy and Read aloud', () => {
    const x = assistant().replace(copy, '<button aria-label="Copy response"></button>')
      .replace('<button aria-label="Good response">Like</button><button aria-label="Bad response">Dislike</button>', '<button aria-label="Read aloud"></button>');
    const pairs = user('First') + x + user('Second') + x + user('Third') + x;
    const ins = mount(pairs).inspect('chatgpt');
    expect(ins).toMatchObject({ userCount: 3, assistantCount: 3 });
    expect(ins.codeBlocks?.map(b => b.text)).toEqual(prompts);
    expect(mount(pairs.replace('Copy response', 'Copy')).inspect('chatgpt').assistantCount).toBe(0);
    expect(mount(pairs.replace('Read aloud', 'Other')).inspect('chatgpt').assistantCount).toBe(0);
    expect(mount(pairs + user('New question')).inspect('chatgpt').lastAssistantText).toBe('');
  });

  const noRatings = (action: string, count = 8) => assistant(count)
    .replace(copy, '<button aria-label="Copy response"></button>')
    .replace('<button aria-label="Good response">Like</button><button aria-label="Bad response">Dislike</button>',
      `<button aria-label="${action}"></button>`);

  it('recognizes each toolbar independently and extracts only the latest complete answer', () => {
    const history = user('One') + assistant(1) + user('Two') + noRatings('Read aloud', 2);
    const ins = mount(history + user('Three') + noRatings('Regenerate response')).inspect('chatgpt');
    expect(ins).toMatchObject({ userCount: 3, assistantCount: 3 });
    expect(ins.codeBlocks?.map(b => b.text)).toEqual(prompts);
    const pending = mount(history + user('Three')).inspect('chatgpt');
    expect(pending).toMatchObject({ userCount: 3, assistantCount: 2, lastAssistantText: '' });
    expect(pending.codeBlocks).toBeUndefined();
  });

  it('recovers response-only controls but never invents six missing blocks', () => {
    const pair = user('Question') + noRatings('Retry response', 0).replace('<div class="body"></div>', '<div>Earlier</div>');
    const ins = mount(pair + pair + user('Three') + noRatings('Retry response', 2)).inspect('chatgpt');
    expect(ins).toMatchObject({ userCount: 3, assistantCount: 3 });
    expect(ins.codeBlocks?.map(b => b.text)).toEqual(prompts.slice(0, 2));
  });

  it.each([
    noRatings('Regenerate response').replace('Copy response', 'Copy'),
    noRatings('Retry response').replace('Copy response', 'Copy message'),
    noRatings('Read aloud').replace('</button>', '</button><button aria-label="Good response"></button>'),
    noRatings('Read aloud').replace('aria-label="Read aloud"', 'hidden aria-label="Read aloud"'),
    noRatings('Read aloud').replace('aria-label="Read aloud"', 'data-testid="good-response-turn-action-button" aria-label="Read aloud"'),
    assistant().replace(copy, '').replace('aria-label="Good response"', 'data-testid="copy-turn-action-button" aria-label="Good response"'),
  ])('rejects incomplete or conflicting controls (%#)', (fragment) => {
    const ins = mount(user('Old') + assistant() + user('Current') + fragment).inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
  });

  it('reads accessible action names without aria-label attributes or test IDs', () => {
    const x = assistant().replace('<button aria-label="Good response">Like</button>', '<button><span>Good answer</span></button>')
      .replace('<button aria-label="Bad response">Dislike</button>', '<button aria-labelledby="rating"></button><span id="rating">Bad answer</span>');
    expect(mount(user('Question') + x).inspect('chatgpt').codeBlocks?.map(b => b.text)).toEqual(prompts);
  });

  it('recognizes mounted hover-only controls without clicking them', () => {
    const page = mount(user('Question').replace('<div>' + copy, '<div style="opacity:0">' + copy) + assistant());
    expect(page.inspect('chatgpt').codeBlocks?.map((b) => b.text)).toEqual(prompts);
  });

  it('reads only the latest paired turn, not earlier prompts or a subsequent unanswered user turn', () => {
    const page = mount(user('First') + assistant(2) + user('Second') + assistant());
    expect(page.inspect('chatgpt').codeBlocks?.map((b) => b.text)).toEqual(prompts);
    document.querySelector('.transcript')!.insertAdjacentHTML('beforeend', user('New question'));
    const ins = page.inspect('chatgpt');
    expect(ins).toMatchObject({ userCount: 3, assistantCount: 2, lastAssistantText: '' });
    expect(ins.codeBlocks).toBeUndefined();
  });

  it('does not manufacture the six missing prompts from a two-block rendered fragment', () => {
    const ins = mount(user('Delegation request') + assistant(2)).inspect('chatgpt');
    expect(ins.codeBlocks?.map((b) => b.text)).toEqual(prompts.slice(0,2));
    const ex = extractExactPrompts({ text: ins.lastAssistantText, blocks: ins.codeBlocks }, roster);
    expect(ex.prompts).toHaveLength(2); // the existing full-wave gate rejects this before dispatch
  });

  it.each([
    ['no user turn', assistant()],
    ['unlabelled code', user('Question') + '<div><pre><code>Not a turn</code></pre></div>'],
    ['new unlabelled turn after assistant', user('Question') + assistant() + '<div>New unrecognized question</div>'],
    ['unlabelled turn before assistant', user('Question') + '<div>Unrecognized turn</div>' + assistant()],
    ['missing feedback control', user('Question') + assistant().replace('<button aria-label="Bad response">Dislike</button>', '')],
    ['hidden feedback control', user('Question') + assistant().replace('<button aria-label="Bad response">', '<button hidden aria-label="Bad response">')],
    ['feedback from auxiliary panel', user('Question') + '<aside>' + assistant() + '</aside>'],
    ['duplicate copy', user('Question') + assistant().replace(copy, copy + copy)],
    ['hidden assignment block', user('Question') + assistant().replace('<pre>', '<pre hidden>')],
    ['embedded editor', user('Question') + assistant().replace('<h3>', '<textarea>Untrusted editor</textarea><h3>')],
  ])('holds ambiguous content (%s)', (_name, contents) => {
    const ins = mount(contents).inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
    expect(ins.readDiagnostic?.semanticState).toBe('ambiguous');
  });

  it('does not read an earlier transcript when a new unrecognized message follows outside its list', () => {
    const ins = mount(user('Question') + assistant(), '<div>New unrecognized response</div>').inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
    expect(ins.readDiagnostic?.semanticState).toBe('ambiguous');
  });

  it('does not mix fallback controls with explicit role-labelled turns', () => {
    const ins = mount('<div data-message-author-role="user">Current question</div>' + assistant()).inspect('chatgpt');
    expect(ins.assistantCount).toBe(0);
    expect(ins.codeBlocks).toBeUndefined();
    expect(ins.readDiagnostic?.semanticState).toBe('not_applicable');
  });
});

describe('accessible speaker transcript without legacy selectors (#435)', () => {
  const copy = '<button aria-label="Copy"></button>';
  const ask = '<section><div>Question</div><div>' + copy + '<button aria-label="Edit message"></button></div></section>';
  const speaker = '<h5 class="sr-only">ChatGPT said:</h5>';
  const code = '<div data-testid="code-block"><button>Copy code</button><code>  synthetic task  </code></div>';
  const answer = (text: string) => '<section>' + speaker + '<div>' + text + '</div><div>' + copy + '</div></section>';
  const history = ask + answer('Old one') + ask + answer('Old two') + ask;
  const inspect = (html: string, tail = '') => {
    document.body.innerHTML = '<main><div>' + html + '</div>' + tail + '<form><textarea name="prompt-textarea"></textarea></form></main>';
    return new ChatPage(document).inspect('chatgpt');
  };
  it('uses leading speaker labels independently in a transcript without toolbars', () => {
    const question = '<section data-testid="conversation-turn-user"><h5 class="sr-only">You said:</h5><div>Wait for the latest answer</div></section>';
    const earlier = '<section data-testid="conversation-turn-old">' + speaker + '<div>Old result</div></section>';
    const latest = '<section data-testid="conversation-turn-current">' + speaker + '<div><h3>Gemini 01</h3>' + code + '</div></section>';
    expect(inspect(question + earlier + question + latest)).toMatchObject({ userCount: 2, assistantCount: 2, codeBlocks: [{ text: '  synthetic task  ' }] });
    expect(inspect(question + earlier + question)).toMatchObject({ userCount: 2, assistantCount: 1, lastAssistantText: '' });
    expect(inspect(question + earlier + question + latest + '<section>Unknown current turn</section>').lastAssistantText).toBe('');
  });

  it('holds a new provider turn with unknown authorship instead of taking the older explicit reply', () => {
    const labelled = '<article data-testid="conversation-turn-1" data-turn="user">Question</article>' +
      '<article data-testid="conversation-turn-2" data-turn="assistant"><div class="markdown">Old answer</div></article>';
    expect(inspect(labelled + '<article data-testid="conversation-turn-3">New unresolved turn</article>').lastAssistantText).toBe('');
    const hidden = '<article style="display:none" data-testid="conversation-turn-3" data-turn="assistant"><div class="markdown">Hidden answer</div></article>';
    expect(inspect(labelled + hidden)).toMatchObject({ assistantCount: 1, lastAssistantText: 'Old answer' });
  });

  it('does not extract an assignment from an inactive CSS-hidden block or mistake an aria-busy stream for completion', () => {
    const html = '<article data-testid="conversation-turn-1" data-turn="user">Question</article>' +
      '<article data-testid="conversation-turn-2" data-turn="assistant" aria-busy="true"><div class="markdown">' +
      '<div style="display:none"><h3>Wrong researcher</h3><pre>Hidden draft</pre></div><h3>Gemini 01</h3><pre>Current text</pre></div></article>';
    const ins = inspect(html);
    expect(ins.generating).toBe(true);
    expect(ins.codeBlocks).toEqual([{ before: 'Gemini 01', text: 'Current text' }]);
  });
  it('reads a leading accessibility speaker label and preserves a non-pre code container', () => {
    const ins = inspect(history + answer('<h3>Gemini 01</h3>' + code));
    expect(ins).toMatchObject({ userCount: 3, assistantCount: 3 });
    expect(ins.codeBlocks).toEqual([{ before: 'Gemini 01', text: '  synthetic task  ' }]);
    expect(ins.lastAssistantText).not.toMatch(/ChatGPT said|Old two/);
    expect(inspect(history).lastAssistantText).toBe('');
  });
  it('handles nested layout shells around the answer and toolbar', () => {
    const wrapped = answer(code).replace(speaker, speaker + '<div><div>').replace('</section>', '</div></div></section>');
    expect(inspect(history + wrapped).codeBlocks?.[0]?.text).toBe('  synthetic task  ');
    expect(inspect(history + wrapped.replace('<section>', '<section aria-busy="true">')).lastAssistantText).toBe('');
  });
  it('supports labeled regions and independent response actions with generic Copy', () => {
    const region = answer('Latest').replace('<section>' + speaker, '<section aria-label="ChatGPT response">');
    expect(inspect(ask + region).lastAssistantText).toBe('Latest');
    const bar = answer('Latest').replace(speaker, '').replace(copy, copy + '<button aria-label="Share response"></button>');
    expect(inspect(ask + bar).lastAssistantText).toBe('Latest');
    expect(inspect(ask + bar.replace('Share response', 'Share')).assistantCount).toBe(0);
  });
  it.each([
    answer(code).replace(speaker, '<h5>ChatGPT said:</h5>'),
    answer(code).replace(speaker, '').replace(code, speaker + code),
    answer(code).replace(speaker, speaker + speaker),
    answer(code).replace(copy, copy + '<button aria-label="Edit message"></button>'),
    answer(code).replace(copy, copy + '<button aria-label="Good response"></button>'),
    answer(code).replace(copy, ''),
    answer(code).replace('<section>', '<section hidden>'),
    answer(code).replace('<section>', '<section style="display:none">'),
    answer(code).replace(code, '<div aria-busy="true">' + code + '</div>'),
    answer(code) + '<div>New, unknown tail</div>',
    '<aside>' + answer(code) + '</aside>',
  ])('refuses ambiguous authorship or an incomplete answer (%#)', fragment => {
    const ins = inspect(history + fragment);
    expect(ins.lastAssistantText).toBe('');
    expect(ins.codeBlocks).toBeUndefined();
    expect(JSON.stringify(ins.readDiagnostic)).not.toContain('synthetic task');
  });
  it('preserves the generation and unknown trailing panel guards', () => {
    expect(inspect(history + answer(code), '<div>New question</div>').lastAssistantText).toBe('');
    expect(inspect(history + answer(code), '<form><button data-testid="stop-button">Stop</button></form>').generating).toBe(true);
  });
});

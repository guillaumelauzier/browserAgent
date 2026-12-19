/**
 * Exact mode: the content side reports the latest reply's code blocks exactly
 * (what the Copy button copies) with the label text written before each.
 * Synthetic markup approximating a chat page; not live-verified.
 */
import { describe, expect, it } from 'vitest';
import { codeBlocksOf } from '../../src/browser/content-side/chat/ChatPage';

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

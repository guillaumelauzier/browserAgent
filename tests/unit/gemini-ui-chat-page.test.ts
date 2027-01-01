/**
 * Gemini selectors through ChatPage (#34, Milestone 03), over the synthetic
 * Gemini pages in tests/fixtures/geminiUi.ts. Synthetic, approximating the
 * public UI; not live-verified.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { CHAT_PROFILES } from '../../src/browser/content-side/chat/profiles';
import { extractReceipt } from '../../src/research/orchestration/adapters/researcher';
import { geminiPage, geminiReceiptReply, geminiSignedOutPage, longReply } from '../fixtures/geminiUi';

const ASSIGNMENT = 'SYN-001-A2';
const receipt = {
  type: 'delivery_receipt',
  assignment_id: ASSIGNMENT,
  agent_id: 'gem-1',
  wave_id: 'SYN-001',
  document_title: 'SYN-001-Gemini-Research',
  drive_url: 'https://docs.google.com/document/d/1SyntheticDocAbCdEfGhIjKl/edit',
  file_id: '1SyntheticDocAbCdEfGhIjKl',
  evidence_ids: [],
  status: 'published',
};

describe('Gemini page through ChatPage (synthetic UI)', () => {
  let page: ChatPage;
  const inspect = () => page.inspect('gemini');
  beforeEach(() => {
    page = new ChatPage(document, { submitConfirmMs: 300 });
  });

  it('reads a multi-turn conversation with sidebar, model picker and tool chip', () => {
    document.body.innerHTML = geminiPage({
      title: 'Synthetic market scan',
      sidebar: ['Other synthetic chat', 'Another synthetic chat'],
      model: '2.5 Pro',
      tool: 'Deep Research',
      turns: [
        { user: 'first synthetic question', reply: ['First synthetic answer.'] },
        { user: 'second synthetic question', reply: ['Second synthetic answer.'] },
      ],
    });
    const ins = inspect();
    expect(ins).toMatchObject({ composer: { found: true, length: 0 }, canSend: true, generating: false, userCount: 2, assistantCount: 2 });
    expect(ins.blocker).toBeUndefined();
    expect(ins.lastAssistantText).toBe('Second synthetic answer.');
    expect(ins.conversationTitle).toBe('Synthetic market scan');
    // Label text only: no "keyboard_arrow_down" or "close" ligature.
    expect(ins.modelLabel).toBe('2.5 Pro');
    expect(ins.modeLabel).toBe('Deep Research');
  });

  it('finds the composer by its accessible label or placeholder (both variants)', () => {
    for (const composerLabel of ['Enter a prompt here', 'Ask Gemini'] as const) {
      document.body.innerHTML = geminiPage({ composerLabel, draft: 'typed already' });
      expect(inspect().composer, composerLabel).toEqual({ found: true, length: 'typed already'.length });
    }
    // Without the rich-textarea wrapper, the aria-label / placeholder selectors still find it.
    document.body.innerHTML = `<div contenteditable="true" aria-label="Ask Gemini"></div><button aria-label="Send message">s</button>`;
    expect(inspect().composer.found).toBe(true);
    document.body.innerHTML = `<div class="x" contenteditable="true" data-placeholder="Ask Gemini 3"></div><button aria-label="Send message">s</button>`;
    expect(inspect().composer.found).toBe(true);
  });

  it('reads the reply body only: never the toolbar, Show drafts, the drafts or the thinking panel', () => {
    document.body.innerHTML = geminiPage({
      turns: [
        {
          user: 'q',
          reply: ['The synthetic answer.'],
          thinking: 'THINKING-TEXT-NOT-THE-REPLY',
          drafts: ['DRAFT-TWO-NOT-THE-REPLY', 'DRAFT-THREE-NOT-THE-REPLY'],
        },
      ],
    });
    const text = inspect().lastAssistantText;
    expect(text).toBe('The synthetic answer.');
    for (const noise of ['THINKING', 'DRAFT', 'Show drafts', 'content_copy', 'thumb_up', 'more_vert']) expect(text).not.toContain(noise);
  });

  it('streaming: the Send slot shows Stop, which is never taken for Send', () => {
    document.body.innerHTML = geminiPage({ generating: true, turns: [{ user: 'q', reply: ['Partial'] }] });
    const ins = inspect();
    expect(ins.generating).toBe(true);
    expect(ins.canSend).toBe(false);
  });

  it('recognizes the current streaming exchange before an assistant bubble appears', async () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'Earlier question', reply: ['Old reply'] }, { user: 'New question' }] });
    const exchange = document.querySelectorAll('.conversation-container')[1]!;
    exchange.setAttribute('aria-busy', 'true');
    expect(inspect()).toMatchObject({ generating: true, lastAssistantText: '' });
    await expect(page.insert('gemini', 'Another prompt')).rejects.toThrow(/still generating/);
    exchange.removeAttribute('aria-busy');
    expect(inspect().generating).toBe(false);
  });

  it('verifies a newest posted query that retained a Gemini link chip', async () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'Earlier question', reply: ['Earlier answer'] }] });
    const url = receipt.drive_url;
    const send = document.querySelector('button[aria-label="Send message"]')!;
    let clicks = 0;
    send.addEventListener('click', () => {
      clicks++;
      document.querySelector('.conversation-container')!.insertAdjacentHTML('afterend',
        `<div class="conversation-container"><user-query><div class="query-text">Read <span class="inline-chip">\ufeff<span contenteditable="false"><a class="inline-chip-pill" href="${url}">Synthetic title</a></span>\ufeff</span></div></user-query></div>`);
    });
    expect((await page.insert('gemini', `Read ${url}`)).verified).toBe(true);
    expect(await page.submit('gemini', `Read ${url}`)).toMatchObject({ sent: 'verified', userCount: 2 });
    expect(clicks).toBe(1);
    expect(inspect().lastUserText).toBe(`Read ${url}`);
  });

  it('only collects document anchors from the identified answer body', () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['Current answer.'] }] });
    const response = document.querySelector('model-response')!;
    response.insertAdjacentHTML('beforeend', '<aside><a href="https://docs.google.com/document/d/1SharedDocAbCdEfGhIj/edit">Stale reference</a></aside>');
    response.querySelector('message-content')!.insertAdjacentHTML('beforeend', `<a href="${receipt.drive_url}">Current receipt</a>`);
    expect(inspect().links).toEqual([{ href: receipt.drive_url, text: 'Current receipt' }]);
  });

  it('reports suggestion chips of the latest reply only (never clicked)', () => {
    let clicks = 0;
    document.body.innerHTML = geminiPage({
      turns: [
        { user: 'q1', reply: ['a1'], suggestions: ['Old chip'] },
        { user: 'q2', reply: ['a2'], suggestions: ['Compare the two synthetic options', 'Summarise as a table'] },
      ],
    });
    document.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => clicks++));
    expect(inspect().suggestions).toEqual(['Compare the two synthetic options', 'Summarise as a table']);
    expect(clicks).toBe(0);
    // While a newer question waits for its reply, the previous reply's chips are not reported.
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q1', reply: ['a1'], suggestions: ['Old chip'] }, { user: 'q2' }] });
    expect(inspect().suggestions).toBeUndefined();
  });

  it('reports a stopped response (selector and notice text)', () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['Half an ans'], stopped: true }] });
    expect(inspect().interrupted).toBe('You stopped this response');
    // An older stopped reply is history.
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['a'], stopped: true }, { user: 'q2', reply: ['Full answer.'] }] });
    expect(inspect().interrupted).toBeUndefined();
  });

  it('reads an error toast as an error and a benign toast as nothing', () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['a'] }], toast: 'Something went wrong. Try again later.' });
    expect(inspect().blocker).toEqual({ kind: 'error', message: 'Something went wrong. Try again later.' });
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['a'] }], toast: 'Copied to clipboard' });
    expect(inspect().blocker).toBeUndefined();
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['a'] }], toast: "You've reached your Deep Research limit. Try again in 3 hours." });
    expect(inspect().blocker?.kind).toBe('rate_limit');
  });

  it('detects the signed-out page', () => {
    document.body.innerHTML = geminiSignedOutPage();
    expect(inspect().blocker?.kind).toBe('login');
    // The account button of a signed-in page is not a sign-in marker.
    document.body.innerHTML = geminiPage({ model: '2.5 Flash', turns: [{ user: 'q', reply: ['a'] }] });
    expect(inspect().blocker).toBeUndefined();
  });

  it('keeps a long reply whole and only https links of the latest reply', () => {
    const paras = longReply(300);
    document.body.innerHTML = geminiPage({
      turns: [
        { user: 'q1', reply: ['old'], links: [{ href: 'https://old.example.test/a', text: 'old link' }] },
        { user: 'q2', reply: paras, links: [{ href: 'https://source.example.test/report', text: 'Synthetic source' }, { href: 'javascript:alert(1)', text: 'bad' }] },
      ],
    });
    const ins = inspect();
    for (const p of [paras[0]!, paras[150]!, paras[299]!]) expect(ins.lastAssistantText).toContain(p);
    expect(ins.links).toEqual([{ href: 'https://source.example.test/report', text: 'Synthetic source' }]);
  });

  it('reports a deep-research plan, never clicking Start research', () => {
    let clicked = false;
    document.body.innerHTML = geminiPage({ tool: 'Deep Research', turns: [{ user: 'q', plan: '1. Survey synthetic sources 2. Compare' }] });
    document.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => (clicked = true)));
    const ins = inspect();
    expect(ins.research?.state).toBe('plan');
    expect(ins.research?.text).toContain('Survey synthetic sources');
    expect(clicked).toBe(false);
  });

  it('a receipt in a rendered JSON code block is extracted from the reply text', () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['placeholder'] }] });
    document.querySelector('model-response')!.outerHTML = geminiReceiptReply(receipt);
    const text = inspect().lastAssistantText;
    // The code block's header ("JSON", copy icon) is inside the body; the receipt is still found after it.
    expect(text).toMatch(/^Findings for SYN-001/);
    const r = extractReceipt(text, { assignmentId: ASSIGNMENT, agentId: 'gem-1', waveId: 'SYN-001' });
    expect(r).toMatchObject({ kind: 'receipt', report: { assignmentId: ASSIGNMENT, fileId: '1SyntheticDocAbCdEfGhIjKl', status: 'published' } });
  });

  it('types and submits only into the composer, never into the inline edit of a question', async () => {
    document.body.innerHTML = geminiPage({ turns: [{ user: 'q', reply: ['a'] }] });
    const box = document.querySelector<HTMLElement>('rich-textarea [contenteditable]')!;
    const send = document.querySelector<HTMLButtonElement>('button.send-button')!;
    send.addEventListener('click', () => {
      const c = document.createElement('div');
      c.className = 'conversation-container';
      c.innerHTML = `<user-query>${box.textContent}</user-query>`;
      document.getElementById('chat-history')!.appendChild(c);
      box.textContent = '';
    });
    expect((await page.insert('gemini', 'Next')).verified).toBe(true);
    const res = await page.submit('gemini', 'Next');
    expect(res.sent).toBe('verified');
    expect(inspect().userCount).toBe(2);
  });

  it('profile: Gemini selectors are semantic first and the plan is reported, never acted on', () => {
    const g = CHAT_PROFILES.gemini;
    expect(g.composer[0]).toMatch(/role="textbox"/);
    expect(g.send[0]).toMatch(/aria-label/);
    expect(g.stop[0]).toMatch(/aria-label/);
    expect(g.send.every((s) => !/\.stop(?![\w-])/.test(s.replace(':not(.stop)', '')))).toBe(true);
  });
});

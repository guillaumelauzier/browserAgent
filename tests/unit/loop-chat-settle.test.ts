/**
 * Event-driven reply completion (#174): the chat page reports once when an
 * armed reply has settled, and the background accepts that report only from
 * our own content script and coalesces it. Synthetic markup only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPage } from '../../src/browser/content-side/chat/ChatPage';
import { createSettleWake } from '../../src/research/loop/settleWake';
import { CHAT_SETTLED_MESSAGE, isChatSettledMessage } from '../../src/shared/types/messages';

const CHATGPT = `
  <main>
    <div data-message-author-role="user"><div>question</div></div>
    <div data-message-author-role="assistant"><div class="markdown" id="reply">Partial</div></div>
  </main>
  <form><div id="prompt-textarea" contenteditable="true" role="textbox"></div>
  <button data-testid="send-button" aria-label="Send prompt">↑</button></form>`;

const flush = () => Promise.resolve();

describe('ChatPage settle report (#174)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    document.body.innerHTML = CHATGPT;
  });
  afterEach(() => vi.useRealTimers());

  it('reports once, after the page has been quiet for the armed time', async () => {
    const onSettled = vi.fn();
    const page = new ChatPage(document, { onSettled });
    page.inspect('chatgpt', 1_000);
    await vi.advanceTimersByTimeAsync(600);
    // The reply keeps streaming: every change restarts the quiet time.
    document.getElementById('reply')!.textContent = 'Partial, more';
    await flush();
    await vi.advanceTimersByTimeAsync(600);
    expect(onSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(onSettled).toHaveBeenCalledTimes(1);
    // Once only, until the loop arms it again.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onSettled).toHaveBeenCalledTimes(1);
    page.inspect('chatgpt', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it('waits while the Stop button shows a reply is still being written', async () => {
    const onSettled = vi.fn();
    const page = new ChatPage(document, { onSettled });
    document.querySelector('form')!.insertAdjacentHTML('beforeend', '<button data-testid="stop-button" aria-label="Stop streaming">■</button>');
    page.inspect('chatgpt', 1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSettled).not.toHaveBeenCalled();
    document.querySelector('[data-testid="stop-button"]')!.remove();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('is not armed by a plain read, and lapses after 30 minutes', async () => {
    const onSettled = vi.fn();
    const page = new ChatPage(document, { onSettled });
    page.inspect('chatgpt');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSettled).not.toHaveBeenCalled();
    document.querySelector('form')!.insertAdjacentHTML('beforeend', '<button data-testid="stop-button" aria-label="Stop streaming">■</button>');
    page.inspect('chatgpt', 1_000);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    document.querySelector('[data-testid="stop-button"]')!.remove();
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('counts quiet time only from when the page is first watched', () => {
    const page = new ChatPage(document, {});
    vi.advanceTimersByTime(60_000);
    // Constructed a minute ago but never watched: nothing was observed, so nothing is claimed.
    expect(page.inspect('chatgpt').quietMs).toBe(0);
  });
});

describe('settle wake in the background (#174)', () => {
  const tabSender = { id: 'ext-id', tab: { id: 7 }, frameId: 0 };

  it('recognises only the settle message', () => {
    expect(isChatSettledMessage(CHAT_SETTLED_MESSAGE)).toBe(true);
    expect(isChatSettledMessage({ ...CHAT_SETTLED_MESSAGE })).toBe(true);
    for (const m of [null, undefined, 'chatSettled', { type: 'chatSettled' }, { channel: 'bia', type: 'chatSettled' }, { channel: 'bia-chat', type: 'orchSave' }]) expect(isChatSettledMessage(m)).toBe(false);
  });

  it('wakes the loop for our content script in a tab, and nothing else', () => {
    const wake = vi.fn();
    let t = 0;
    const w = createSettleWake({ runtimeId: 'ext-id', wake, now: () => t, setTimer: () => undefined });
    expect(w.handle({ type: 'orchSave' }, tabSender)).toBe(false);
    expect(w.handle(CHAT_SETTLED_MESSAGE, { id: 'other-extension', tab: { id: 7 }, frameId: 0 })).toBe(true);
    expect(w.handle(CHAT_SETTLED_MESSAGE, { id: 'ext-id' })).toBe(true);
    expect(w.handle(CHAT_SETTLED_MESSAGE, { id: 'ext-id', tab: { id: 7 }, frameId: 3 })).toBe(true);
    expect(wake).not.toHaveBeenCalled();
    expect(w.stats.rejected).toBe(3);
    expect(w.handle(CHAT_SETTLED_MESSAGE, tabSender)).toBe(true);
    expect(wake).toHaveBeenCalledTimes(1);
    t = 5_000;
    w.handle(CHAT_SETTLED_MESSAGE, tabSender);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it('coalesces a burst into at most one wake per second', () => {
    const wake = vi.fn();
    const timers: { fn: () => void; ms: number }[] = [];
    let t = 0;
    const w = createSettleWake({ runtimeId: 'ext-id', wake, now: () => t, setTimer: (fn, ms) => timers.push({ fn, ms }) });
    for (let i = 0; i < 50; i++) w.handle(CHAT_SETTLED_MESSAGE, tabSender);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(1_000);
    expect(w.stats.coalesced).toBe(48);
    t = 1_000;
    timers[0]!.fn();
    expect(wake).toHaveBeenCalledTimes(2);
  });
});

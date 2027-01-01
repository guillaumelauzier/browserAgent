/**
 * Browser-action limits of the research loop (audit item 63), local inference
 * limiter (item 64) and tab binding (item 30): the semaphore is FIFO and
 * follows its setting, typing/Send and inspections have separate limits, and
 * every action stays on the bound tab even when another tab is focused.
 * Synthetic tabs and conversations only.
 */
import { describe, expect, it, vi } from 'vitest';
import { Semaphore } from '../../src/research/loop/semaphore';
import { StopSignals, stoppableChat } from '../../src/research/loop/stopSignals';
import { LimitedChatDriver } from '../../src/research/loop/chatActionLimiter';
import { LocalInferenceLimiter } from '../../src/research/loop/localInferenceLimit';
import { BrowserChatDriver, type ChatDriver } from '../../src/research/loop/ChatDriver';
import type { TabsPort } from '../../src/browser/tabs/TabManager';
import type { ContentPort } from '../../src/browser/content-bridge/ContentBridge';
import type { NavigationPort } from '../../src/browser/navigation/NavigationController';
import type { ChatInspection, ChatPlatformId } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A deferred: resolves when the test says so. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

describe('Semaphore', () => {
  it('admits up to the limit, FIFO, and follows a changed limit without a restart', async () => {
    let limit = 2;
    const s = new Semaphore(() => limit);
    const order: number[] = [];
    const holds = Array.from({ length: 5 }, () => gate());
    const runs = holds.map((h, i) => s.run(async () => {
      order.push(i);
      await h.p;
    }));
    await tick();
    expect(order).toEqual([0, 1]);
    expect(s.stats()).toMatchObject({ active: 2, waiting: 3, limit: 2 });
    holds[0]!.open();
    await tick();
    expect(order).toEqual([0, 1, 2]);
    limit = 4;
    // A raised limit lets waiters in on the next acquire or release.
    holds[1]!.open();
    await tick();
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (const h of holds) h.open();
    await Promise.all(runs);
    expect(s.stats()).toMatchObject({ active: 0, waiting: 0, peak: 3, granted: 5 });
  });

  it('a limit below 1 counts as 1; release is idempotent; a throwing task releases', async () => {
    const s = new Semaphore(() => 0);
    const r = await s.acquire();
    r();
    r();
    expect(s.stats().active).toBe(0);
    await expect(s.run(async () => Promise.reject(new Error('synthetic')))).rejects.toThrow('synthetic');
    expect(s.stats()).toMatchObject({ active: 0, limit: 1 });
  });
});

/** A chat driver whose every call waits until released, to observe concurrency. */
class SlowChat implements ChatDriver {
  running = { action: 0, inspect: 0 };
  peak = { action: 0, inspect: 0 };
  readonly tabsSeen: number[] = [];
  release = gate();
  private async hold(kind: 'action' | 'inspect') {
    this.running[kind]++;
    this.peak[kind] = Math.max(this.peak[kind], this.running[kind]);
    await this.release.p;
    this.running[kind]--;
  }
  async open(_u: string, known?: number) {
    return known ?? 1;
  }
  async show(_u: string, known?: number) {
    return known ?? 1;
  }
  async inspect(tabId: number): Promise<ChatInspection> {
    this.tabsSeen.push(tabId);
    await this.hold('inspect');
    return {} as ChatInspection;
  }
  async insert(tabId: number, _p: ChatPlatformId, text: string) {
    this.tabsSeen.push(tabId);
    await this.hold('action');
    return { verified: true, method: 'insertText' as const, length: text.length, expected: text.length };
  }
  async submit(tabId: number) {
    this.tabsSeen.push(tabId);
    await this.hold('action');
    return { sent: 'verified' as const, evidence: [], userCount: 1 };
  }
}

describe('LimitedChatDriver (item 63)', () => {
  it('runs at most 4 typing/Send actions at once by default, inspections on their own higher limit', async () => {
    const inner = new SlowChat();
    const chat = new LimitedChatDriver(inner, { actions: () => 4, inspections: () => 8 });
    const work = [
      ...Array.from({ length: 10 }, (_, i) => chat.insert(100 + i, 'perplexity', 'Synthetic prompt')),
      ...Array.from({ length: 12 }, (_, i) => chat.inspect(200 + i, 'gemini')),
    ];
    await tick();
    expect(inner.running).toEqual({ action: 4, inspect: 8 });
    expect(chat.stats()).toMatchObject({ actions: { active: 4, waiting: 6, limit: 4 }, inspections: { active: 8, waiting: 4, limit: 8 } });
    inner.release.open();
    await Promise.all(work);
    expect(inner.peak).toEqual({ action: 4, inspect: 8 });
  });

  it('records typing and Send times per tab (lengths only, never text) and passes navigation through', async () => {
    let now = 1_000;
    const inner = new SlowChat();
    inner.release.open();
    const chat = new LimitedChatDriver(inner, { actions: () => 1, inspections: () => 1, now: () => now });
    now = 1_100;
    await chat.insert(7, 'perplexity', 'Synthetic prompt for Project A');
    now = 1_250;
    await chat.submit(7, 'perplexity', 'Synthetic prompt for Project A');
    expect(chat.timingsFor(7)).toEqual([{ typingStartedAt: 1_100, typedAt: 1_100, submittedAt: 1_250, chars: 30, waitMs: 0 }]);
    expect(JSON.stringify(chat.timingsFor(7))).not.toContain('Synthetic');
    expect(await chat.open('https://www.perplexity.ai/search/synthetic', 9)).toBe(9);
    await expect(chat.openNewChat('https://chatgpt.com/')).rejects.toThrow(/not available/);
  });
});

describe('LimitedChatDriver answers provider confirmations (#33)', () => {
  it('passes the exact request to the wrapped driver under the typing/Send limit', async () => {
    const inner = new SlowChat();
    const asked: unknown[] = [];
    const chat = new LimitedChatDriver(Object.assign(inner, { confirm: async (...a: unknown[]) => (asked.push(a), { outcome: 'answered' as const, option: 'Yes' }) }), { actions: () => 1, inspections: () => 1 });
    const typing = chat.insert(1, 'gemini', 'Synthetic prompt');
    await tick();
    const answer = chat.confirm!(2, 'perplexity', 'Create the synthetic document?');
    await tick();
    expect(asked).toEqual([]);
    inner.release.open();
    await typing;
    expect(await answer).toEqual({ outcome: 'answered', option: 'Yes' });
    expect(asked).toEqual([[2, 'perplexity', 'Create the synthetic document?']]);
  });

  it('a driver that cannot answer is still seen as one', () => {
    expect(new LimitedChatDriver(new SlowChat(), { actions: () => 1, inspections: () => 1 }).confirm).toBeUndefined();
  });
});

describe('LocalInferenceLimiter (item 64)', () => {
  it('runs one local model call at a time by default', async () => {
    const l = new LocalInferenceLimiter();
    let running = 0;
    let peak = 0;
    const call = async () => {
      running++;
      peak = Math.max(peak, running);
      await tick();
      running--;
    };
    await Promise.all([l.run(call), l.run(call), l.run(call)]);
    expect(peak).toBe(1);
    expect(l.stats()).toMatchObject({ limit: 1, granted: 3 });
  });
});

describe('tab binding (item 30): actions stay on the bound tab, never the focused one', () => {
  const PPLX = 'https://www.perplexity.ai/search/synthetic-thread-a';
  function browser() {
    let active = 5;
    const tabs: Record<number, { id: number; url: string }> = { 5: { id: 5, url: 'https://example.com/owner-page' }, 42: { id: 42, url: PPLX } };
    const port: TabsPort = {
      get: vi.fn(async (id: number) => {
        if (!tabs[id]) throw new Error('gone');
        return { ...tabs[id]!, title: 't', active: id === active } as never;
      }),
      getActive: vi.fn(async () => ({ ...tabs[active]!, title: 't' }) as never),
      list: vi.fn(async () => Object.values(tabs).map((t) => ({ ...t, title: 't' }) as never)),
      open: vi.fn(),
      close: vi.fn(),
      activate: vi.fn(),
      getWorkingTabId: vi.fn(async () => 5),
      setWorkingTab: vi.fn(),
    };
    const requests: { tabId: number; type: string }[] = [];
    const content: ContentPort = {
      request: vi.fn(async (tabId: number, body: { type: string; text?: string }) => {
        requests.push({ tabId, type: body.type });
        // The owner focuses another tab while the prompt is being typed.
        if (body.type === 'chatInsert') {
          active = 5;
          tabs[77] = { id: 77, url: PPLX.replace('thread-a', 'thread-b') };
          active = 77;
          return { verified: true, method: 'insertText', length: body.text!.length, expected: body.text!.length };
        }
        if (body.type === 'chatSubmit') return { sent: 'verified', evidence: [], userCount: 1 };
        return { url: PPLX } as never;
      }) as ContentPort['request'],
    };
    const navigation = { waitForLoad: vi.fn() } as unknown as NavigationPort;
    return { port, content, navigation, requests, tabs };
  }

  function readiness(sequence: Array<Partial<ChatInspection>>) {
    const b = browser();
    const reads = vi.fn(async (tabId: number, body: { type: string }) => {
      expect(tabId).toBe(42);
      expect(body.type).toBe('chatInspect');
      return { url: PPLX, composer: { found: false, length: 0 }, ...sequence.shift() } as ChatInspection;
    });
    const inner = new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: { request: reads as ContentPort['request'] }, getDomainPolicy: async () => DEFAULT_SETTINGS.domainPolicy, composerReadyDelaysMs: [0, 0, 0] });
    const chat = new LimitedChatDriver(inner, { actions: () => 4, inspections: () => 8 });
    return { ...b, reads, chat };
  }

  it('rechecks a hydrating exact conversation without any page action, including through the limiter', async () => {
    const b = readiness([{}, {}, { composer: { found: true, length: 0 } }]);
    const ins = await b.chat.inspect(42, 'perplexity', { readyUrl: PPLX });
    expect(ins.composer.found).toBe(true);
    expect(b.reads).toHaveBeenCalledTimes(3);
    expect(b.port.open).not.toHaveBeenCalled();
    expect(b.port.activate).not.toHaveBeenCalled();
    expect(b.chat.stats().actions.granted).toBe(0);
  });

  it('does not delay a ready composer or ordinary reply polling', async () => {
    const b = readiness([{ composer: { found: true, length: 0 } }, {}]);
    expect((await b.chat.inspect(42, 'perplexity', { readyUrl: PPLX })).composer.found).toBe(true);
    expect((await b.chat.inspect(42, 'perplexity')).composer.found).toBe(false);
    expect(b.reads).toHaveBeenCalledTimes(2);
    expect(b.port.get).not.toHaveBeenCalled();
  });

  it.each(['login', 'captcha', 'error', 'rate_limit'] as const)('never retries a %s blocker', async (kind) => {
    const b = readiness([{ blocker: { kind, message: 'Synthetic blocker' } }]);
    expect((await b.chat.inspect(42, 'perplexity', { readyUrl: PPLX })).blocker?.kind).toBe(kind);
    expect(b.reads).toHaveBeenCalledTimes(1);
  });

  it('does not retry a different conversation and stops when a bound tab navigates during the wait', async () => {
    const different = PPLX.replace('thread-a', 'thread-b');
    const wrong = readiness([{ url: different }]);
    expect((await wrong.chat.inspect(42, 'perplexity', { readyUrl: PPLX })).url).toBe(different);
    expect(wrong.reads).toHaveBeenCalledTimes(1);
    const b = readiness([{}]);
    b.tabs[42]!.url = different;
    await expect(b.chat.inspect(42, 'perplexity', { readyUrl: PPLX })).rejects.toMatchObject({ code: 'INVALID_STATE', details: { conversationChanged: true } });
    expect(b.reads).toHaveBeenCalledTimes(1);
  });

  it('bounds absent-composer inspections and stops reads when the owner stops during a wait', async () => {
    const b = readiness([{}, {}, {}, {}]);
    expect((await b.chat.inspect(42, 'perplexity', { readyUrl: PPLX })).composer.found).toBe(false);
    expect(b.reads).toHaveBeenCalledTimes(4);
    const c = readiness([{}]);
    const stops = new StopSignals();
    const waiting = stoppableChat(c.chat, stops.signal('synthetic')).inspect(42, 'perplexity', { readyUrl: PPLX });
    const rejected = expect(waiting).rejects.toMatchObject({ details: { stopRequested: true } });
    await Promise.resolve();
    stops.request('synthetic');
    await rejected;
    await tick();
    expect(c.reads.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('focusing another tab mid-wave does not redirect typing or Send', async () => {
    const b = browser();
    const chat = new LimitedChatDriver(new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: b.content, getDomainPolicy: async () => DEFAULT_SETTINGS.domainPolicy }), { actions: () => 4, inspections: () => 8 });
    const tabId = await chat.open(PPLX, 42);
    expect(tabId).toBe(42);
    await chat.inspect(tabId, 'perplexity');
    await chat.insert(tabId, 'perplexity', 'Synthetic exact prompt');
    // Focus moved to tab 77 during typing: the loop still sends on 42 and re-opens 42.
    await chat.submit(tabId, 'perplexity', 'Synthetic exact prompt');
    expect(await chat.open(PPLX, tabId)).toBe(42);
    expect(b.requests.map((r) => r.tabId)).toEqual([42, 42, 42]);
    expect(b.requests.map((r) => r.type)).toEqual(['chatInspect', 'chatInsert', 'chatSubmit']);
    // The focused or working tab is never consulted, and nothing is brought to the front.
    expect(b.port.getActive).not.toHaveBeenCalled();
    expect(b.port.getWorkingTabId).not.toHaveBeenCalled();
    expect(b.port.activate).not.toHaveBeenCalled();
    expect(b.port.setWorkingTab).not.toHaveBeenCalled();
  });

  it('refuses ambiguous researcher tabs and preserves the bound URL through both worker guards', async () => {
    const b = browser();
    b.tabs[63] = { id: 63, url: PPLX };
    const inner = new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: b.content, getDomainPolicy: async () => DEFAULT_SETTINGS.domainPolicy });
    const chat = stoppableChat(new LimitedChatDriver(inner, { actions: () => 1, inspections: () => 1 }), new AbortController().signal);
    await expect(chat.open(PPLX)).rejects.toThrow(/PROVIDER_TAB_AMBIGUOUS/);
    expect(await chat.open(PPLX, 42)).toBe(42);
    await chat.insert(42, 'perplexity', 'Synthetic prompt', PPLX);
    await chat.submit(42, 'perplexity', 'Synthetic prompt', PPLX);
    expect(b.content.request).toHaveBeenNthCalledWith(1, 42, { type: 'chatInsert', platform: 'perplexity', text: 'Synthetic prompt', expectedUrl: PPLX }, 20_000);
    expect(b.content.request).toHaveBeenNthCalledWith(2, 42, { type: 'chatSubmit', platform: 'perplexity', expected: 'Synthetic prompt', expectedUrl: PPLX }, 15_000);
    expect(b.port.open).not.toHaveBeenCalled();
  });

  it('holds a bound Gemini account redirect without opening another account session', async () => {
    const b = browser();
    const gemini = 'https://gemini.google.com/u/2/app/fixture012345';
    b.tabs[42]!.url = gemini.replace('/u/2/', '/u/1/');
    const chat = new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: b.content, getDomainPolicy: async () => DEFAULT_SETTINGS.domainPolicy });
    await expect(chat.open(gemini, 42)).rejects.toMatchObject({ code: 'INVALID_STATE', details: { tabId: 42, expected: gemini } });
    expect(b.port.list).not.toHaveBeenCalled();
    expect(b.port.open).not.toHaveBeenCalled();
  });

  it('keeps an already-bound tab on a legitimate sign-in redirect for the owner', async () => {
    const b = browser();
    const chat = new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: b.content, getDomainPolicy: async () => DEFAULT_SETTINGS.domainPolicy });
    const login = 'https://www.perplexity.ai/login';
    b.tabs[42]!.url = login;
    b.tabs[63] = { id: 63, url: PPLX };
    await expect(chat.open(PPLX, 42)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      details: { conversationChanged: true, tabId: 42, url: login, expected: PPLX },
    });
    expect(b.port.list).not.toHaveBeenCalled();
    expect(b.port.open).not.toHaveBeenCalled();
    expect(b.requests).toEqual([]);
    b.tabs[42]!.url = PPLX;
    expect(await chat.open(PPLX, 42)).toBe(42);
  });

  it('peek (#157) reads the bound tab only while it shows the conversation, and never opens or focuses one', async () => {
    const b = browser();
    let policy = DEFAULT_SETTINGS.domainPolicy;
    const chat = new LimitedChatDriver(new BrowserChatDriver({ tabs: b.port, navigation: b.navigation, content: b.content, getDomainPolicy: async () => policy }), { actions: () => 4, inspections: () => 8 });
    expect(await chat.peek(42, PPLX, 'perplexity')).toEqual({ url: PPLX });
    expect(b.requests).toEqual([{ tabId: 42, type: 'chatInspect' }]);
    b.tabs[63] = { id: 63, url: PPLX };
    b.tabs[42]!.url = 'https://www.perplexity.ai/login';
    expect(await chat.peek(42, PPLX, 'perplexity')).toBeUndefined();
    expect(await chat.peek(999, PPLX, 'perplexity')).toBeUndefined();
    policy = { ...policy, block: ['perplexity.ai'] };
    await expect(chat.peek(63, PPLX, 'perplexity')).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(b.requests).toHaveLength(1);
    for (const f of [b.port.list, b.port.open, b.port.activate]) expect(f).not.toHaveBeenCalled();
    // A driver without it leaves the hold to the owner.
    expect(await new LimitedChatDriver(new SlowChat(), { actions: () => 1, inspections: () => 1 }).peek(1, PPLX, 'perplexity')).toBeUndefined();
  });
});

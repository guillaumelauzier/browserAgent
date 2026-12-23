/**
 * Concurrent browser actions of the research loop (audit item 63).
 *
 * Wraps the loop's ChatDriver so that, across every project, at most
 * `maxConcurrentBrowserActions` page actions that change a conversation
 * (typing the prompt, clicking Send, answering a provider confirmation) run at once, and at most
 * `maxConcurrentInspections` read-only inspections. Inspections have their own,
 * higher limit so that watching replies never waits behind typing.
 *
 * Scope: only the research loop's chat driver (the engine, coordinator
 * rollover and the session-tab sign-in check). Session 01's agent task paths
 * (src/agent/**, src/browser/interaction/**) do not go through it.
 *
 * Every call keeps the tab it was given: the wrapper never looks up the
 * focused or active tab (audit item 30). Opening and showing a conversation
 * are navigation, not page actions, and are not limited here (tabs are opened
 * in the background and bounded by the scheduler and session-tab batches).
 *
 * It also keeps, per tab, when the last few prompts were typed and sent, so the
 * wave metrics (./waveMetrics.ts) can split "prompt ready → sent" into
 * "ready → typed" and "typed → submitted". Memory only; nothing is stored, and
 * no text is kept (only lengths and times).
 */
import type { ChatConfirmResult, ChatInsertResult, ChatInspection, ChatPlatformId, ChatSubmitResult } from '../../shared/types/messages';
import type { ChatDriver, ChatInspectOptions, NewChatOpener } from './ChatDriver';
import { Semaphore, type SemaphoreStats } from './semaphore';

export const DEFAULT_MAX_BROWSER_ACTIONS = 4;
export const DEFAULT_MAX_INSPECTIONS = 8;

export interface ChatActionLimits {
  /** Typing and Send at once (read on every action). */
  actions: () => number;
  /** Read-only inspections at once (read on every inspection). */
  inspections: () => number;
  now?: () => number;
}

/** One typed-and-sent prompt on a tab. */
export interface TabActionTiming {
  /** The typing call started (after waiting for a permit). */
  typingStartedAt: number;
  /** The text was confirmed in the box. */
  typedAt?: number;
  /** Send returned. */
  submittedAt?: number;
  /** Characters typed (the text itself is never kept). */
  chars: number;
  /** Time spent waiting for a typing permit. */
  waitMs: number;
}

export interface ChatActionStats {
  actions: SemaphoreStats;
  inspections: SemaphoreStats;
  /** Recent permit waits (ms) for typing/Send, newest last, at most 50. */
  recentWaitsMs: number[];
}

const TIMINGS_PER_TAB = 4;
const MAX_TABS = 200;
const MAX_WAITS = 50;

export class LimitedChatDriver implements ChatDriver, NewChatOpener {
  private readonly actionGate: Semaphore;
  private readonly inspectGate: Semaphore;
  private readonly now: () => number;
  private readonly timings = new Map<number, TabActionTiming[]>();
  private readonly waits: number[] = [];
  /** Present only when the wrapped driver can answer (#33), so callers can still tell a driver that cannot. */
  readonly confirm?: (tabId: number, platform: ChatPlatformId, expectedText: string) => Promise<ChatConfirmResult>;

  constructor(
    private readonly inner: ChatDriver & Partial<NewChatOpener>,
    limits: ChatActionLimits,
  ) {
    this.actionGate = new Semaphore(limits.actions);
    this.inspectGate = new Semaphore(limits.inspections);
    this.now = limits.now ?? Date.now;
    // It presses a button on the page, so it takes an action permit like Send. The page checks the request again when it is pressed.
    if (inner.confirm) this.confirm = (tabId, platform, expectedText) => this.actionGate.run(() => inner.confirm!(tabId, platform, expectedText));
  }

  open(url: string, knownTabId?: number): Promise<number> {
    return this.inner.open(url, knownTabId);
  }

  show(url: string, knownTabId?: number): Promise<number> {
    return this.inner.show(url, knownTabId);
  }

  openNewChat(url: string): Promise<number> {
    if (!this.inner.openNewChat) return Promise.reject(new Error('Opening a new chat is not available.'));
    return this.inner.openNewChat(url);
  }

  inspect(tabId: number, platform: ChatPlatformId, opts?: ChatInspectOptions): Promise<ChatInspection> {
    return this.inspectGate.run(() => this.inner.inspect(tabId, platform, opts));
  }

  /** Read-only, so it shares the inspections' limit (#157). */
  peek(tabId: number, url: string, platform: ChatPlatformId): Promise<ChatInspection | undefined> {
    return this.inspectGate.run(async () => this.inner.peek?.(tabId, url, platform));
  }

  async insert(tabId: number, platform: ChatPlatformId, text: string): Promise<ChatInsertResult> {
    const asked = this.now();
    const release = await this.actionGate.acquire();
    const started = this.now();
    this.noteWait(started - asked);
    const t: TabActionTiming = { typingStartedAt: started, chars: text.length, waitMs: started - asked };
    this.push(tabId, t);
    try {
      const r = await this.inner.insert(tabId, platform, text);
      if (r.verified) t.typedAt = this.now();
      return r;
    } finally {
      release();
    }
  }

  async submit(tabId: number, platform: ChatPlatformId, expected: string): Promise<ChatSubmitResult> {
    const asked = this.now();
    const release = await this.actionGate.acquire();
    this.noteWait(this.now() - asked);
    try {
      const r = await this.inner.submit(tabId, platform, expected);
      const t = this.timings.get(tabId)?.at(-1);
      if (t && t.typedAt !== undefined && t.submittedAt === undefined) t.submittedAt = this.now();
      return r;
    } finally {
      release();
    }
  }

  /** The last few typed prompts on a tab, oldest first. */
  timingsFor(tabId: number): readonly TabActionTiming[] {
    return this.timings.get(tabId) ?? [];
  }

  stats(): ChatActionStats {
    return { actions: this.actionGate.stats(), inspections: this.inspectGate.stats(), recentWaitsMs: [...this.waits] };
  }

  private push(tabId: number, t: TabActionTiming): void {
    const list = this.timings.get(tabId) ?? [];
    list.push(t);
    if (list.length > TIMINGS_PER_TAB) list.splice(0, list.length - TIMINGS_PER_TAB);
    this.timings.delete(tabId);
    this.timings.set(tabId, list);
    // Oldest tab first in insertion order: drop it once too many tabs were seen.
    if (this.timings.size > MAX_TABS) this.timings.delete(this.timings.keys().next().value!);
  }

  private noteWait(ms: number): void {
    this.waits.push(Math.max(0, ms));
    if (this.waits.length > MAX_WAITS) this.waits.splice(0, this.waits.length - MAX_WAITS);
  }
}

import type { ContentPort } from '../../browser/content-bridge/ContentBridge';
import type { NavigationPort } from '../../browser/navigation/NavigationController';
import type { TabsPort } from '../../browser/tabs/TabManager';
import { checkDomain } from '../../security/policy/SecurityPolicy';
import type { ChatConfirmResult, ChatInsertResult, ChatInspection, ChatPlatformId, ChatSubmitResult } from '../../shared/types/messages';
import type { DomainPolicySettings } from '../../shared/types/settings';
import { AgentError } from '../../shared/types/results';
import { conversationIdentity, matchesChatWritePage, sameConversation } from './identity';
import { canFocusHumanAttention, pageAttention } from './sessionAttention';

/** Optional wait for a hydrated composer during preflight only. No page actions. */
export interface ChatInspectOptions {
  settleMs?: number;
  readyUrl?: string;
  signal?: AbortSignal;
}

/** The browser operations the research loop needs, one conversation at a time. */
export interface ChatDriver {
  /**
   * A tab that shows exactly this conversation: the known tab if it still does,
   * else any open tab on it, else a new background tab. Never opens a new chat;
   * throws INVALID_STATE when the page lands on a different conversation.
   */
  open(url: string, knownTabId?: number): Promise<number>;
  /** `settleMs`: the page also reports once when a reply has settled (see `CHAT_SETTLED_MESSAGE`). */
  inspect(tabId: number, platform: ChatPlatformId, opts?: ChatInspectOptions): Promise<ChatInspection>;
  /**
   * #157, optional: reads the bound tab only if it still shows exactly this
   * conversation. Never opens, navigates, focuses or types; undefined when the
   * tab is gone, still loading or on another page. Drivers without it leave
   * challenge holds to the owner's Resume.
   */
  peek?(tabId: number, url: string, platform: ChatPlatformId): Promise<ChatInspection | undefined>;
  insert(tabId: number, platform: ChatPlatformId, text: string, expectedUrl?: string, signal?: AbortSignal): Promise<ChatInsertResult>;
  submit(tabId: number, platform: ChatPlatformId, expected: string, expectedUrl?: string, signal?: AbortSignal): Promise<ChatSubmitResult>;
  /**
   * Milestone 03 (#33), optional: presses the single affirmative answer of the
   * provider confirmation the page shows, only if it is still exactly
   * `expectedText`. Only the owner's `auto_exact` policy calls it; drivers
   * without it never answer (the loop holds for the owner).
   */
  confirm?(tabId: number, platform: ChatPlatformId, expectedText: string, expectedUrl?: string, signal?: AbortSignal): Promise<ChatConfirmResult>;
  /** Brings the tab to the front for the user (Open conversation). */
  show(url: string, knownTabId?: number): Promise<number>;
}

/**
 * Opens a provider's new-chat page in a background tab (coordinator rollover
 * after the owner's approval, #31). Only the automatic rollover uses it; the
 * loop itself never opens a new chat.
 */
export interface NewChatOpener {
  /** A new background tab on `url` (domain policy checked); the page it loaded is not checked here. */
  openNewChat(url: string): Promise<number>;
}

export interface BrowserChatDriverDeps {
  tabs: TabsPort;
  navigation: NavigationPort;
  content: ContentPort;
  getDomainPolicy: () => Promise<DomainPolicySettings>;
  loadTimeoutMs?: number;
  /** Synthetic tests may use shorter delays; production retries are bounded. */
  composerReadyDelaysMs?: readonly number[];
}

/**
 * ChatDriver over the extension's browser layer (TabManager, NavigationController,
 * ContentBridge and the content-side ChatPage). Loop tabs are opened in the
 * background and never become the agent's working tab.
 */
export class BrowserChatDriver implements ChatDriver, NewChatOpener {
  constructor(private readonly d: BrowserChatDriverDeps) {}

  private async allowed(url: string): Promise<void> {
    const v = checkDomain(url, await this.d.getDomainPolicy());
    if (!v.allowed) throw new AgentError('POLICY_BLOCKED', v.reason);
  }

  async open(url: string, knownTabId?: number): Promise<number> {
    await this.allowed(url);
    if (knownTabId !== undefined) {
      const t = await this.d.tabs.get(knownTabId).catch(() => undefined);
      if (t && sameConversation(t.url, url)) return t.id;
      if (t?.url) {
        const attention = pageAttention({ url: t.url }, url, 'session');
        if (attention && (attention.kind === 'wrong_account' || canFocusHumanAttention(url, t.url, attention.kind))) {
          throw this.redirectError(t.id, t.url, url);
        }
      }
    }
    const matches = (await this.d.tabs.list()).filter((t) => sameConversation(t.url, url));
    const platform = conversationIdentity(url)?.platform;
    if (matches.length > 1 && (platform === 'gemini' || platform === 'perplexity')) {
      throw new AgentError('INVALID_STATE', '[PROVIDER_TAB_AMBIGUOUS] More than one tab shows the assigned conversation. Close duplicate tabs or associate the intended tab, then resume.');
    }
    if (matches[0]) return matches[0].id;
    const opened = await this.d.tabs.open(url, false, { makeWorking: false });
    const loaded = await this.d.navigation.waitForLoad(opened.id, this.d.loadTimeoutMs ?? 45_000);
    if (!sameConversation(loaded.url, url)) throw this.redirectError(opened.id, loaded.url, url);
    return opened.id;
  }

  private redirectError(tabId: number, url: string, expected: string): AgentError {
    return new AgentError('INVALID_STATE', `The conversation did not open: the page went to ${url || 'another address'} instead of ${expected}.`, false, { tabId, url, expected, conversationChanged: true });
  }

  async openNewChat(url: string): Promise<number> {
    await this.allowed(url);
    const opened = await this.d.tabs.open(url, false, { makeWorking: false });
    await this.d.navigation.waitForLoad(opened.id, this.d.loadTimeoutMs ?? 45_000);
    return opened.id;
  }

  async show(url: string, knownTabId?: number): Promise<number> {
    const id = await this.open(url, knownTabId);
    await this.d.tabs.activate(id);
    return id;
  }

  async inspect(tabId: number, platform: ChatPlatformId, opts?: ChatInspectOptions): Promise<ChatInspection> {
    const read = () => this.d.content.request<'chatInspect'>(tabId, { type: 'chatInspect', platform, ...(opts?.settleMs && { settleMs: opts.settleMs }) }, 10_000);
    if (opts?.signal?.aborted) throw opts.signal.reason;
    let result = await read();
    const expected = opts?.readyUrl;
    if (!expected) return result;
    // A loaded or reused SPA tab may not have hydrated the composer yet. The
    // ordinary reply-polling path never waits. Stop, a blocker, or identity
    // drift ends this read-only retry; there is no focus, typing or Send.
    for (const delay of this.d.composerReadyDelaysMs ?? [200, 500, 1000, 1500]) {
      if (opts?.signal?.aborted || result.composer.found || result.blocker || pageAttention(result, expected, 'Session')) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (opts?.signal?.aborted) break;
      const tab = await this.d.tabs.get(tabId).catch(() => undefined);
      if (opts?.signal?.aborted) break;
      if (!tab || !sameConversation(tab.url, expected)) {
        throw this.redirectError(tabId, tab?.url ?? '', expected);
      }
      result = await read();
    }
    return result;
  }

  async peek(tabId: number, url: string, platform: ChatPlatformId): Promise<ChatInspection | undefined> {
    await this.allowed(url);
    const t = await this.d.tabs.get(tabId).catch(() => undefined);
    return t && sameConversation(t.url, url) ? this.inspect(tabId, platform) : undefined;
  }

  private async checkWriteTab(tabId: number, platform: ChatPlatformId, expectedUrl: string): Promise<void> {
    const tab = await this.d.tabs.get(tabId);
    if (!matchesChatWritePage(platform, tab.url, expectedUrl)) {
      const code = platform === 'chatgpt' ? 'COORDINATOR_THREAD_CHANGED' : 'PROVIDER_THREAD_CHANGED';
      throw new AgentError('INVALID_STATE', `[${code}] The assigned conversation is no longer open. Reopen it before retrying.`);
    }
    await this.allowed(tab.url);
  }

  async insert(tabId: number, platform: ChatPlatformId, text: string, expectedUrl?: string, signal?: AbortSignal) {
    if (expectedUrl !== undefined) await this.checkWriteTab(tabId, platform, expectedUrl);
    signal?.throwIfAborted();
    return this.d.content.request(tabId, { type: 'chatInsert', platform, text, ...(expectedUrl !== undefined && { expectedUrl }) }, 20_000);
  }

  async submit(tabId: number, platform: ChatPlatformId, expected: string, expectedUrl?: string, signal?: AbortSignal) {
    if (expectedUrl !== undefined) await this.checkWriteTab(tabId, platform, expectedUrl);
    signal?.throwIfAborted();
    return this.d.content.request(tabId, { type: 'chatSubmit', platform, expected, ...(expectedUrl !== undefined && { expectedUrl }) }, 15_000);
  }

  async confirm(tabId: number, platform: ChatPlatformId, expectedText: string, expectedUrl?: string, signal?: AbortSignal) {
    if (expectedUrl !== undefined) await this.checkWriteTab(tabId, platform, expectedUrl);
    signal?.throwIfAborted();
    return this.d.content.request(tabId, { type: 'chatConfirm', platform, expectedText, ...(expectedUrl !== undefined && { expectedUrl }) }, 15_000);
  }
}

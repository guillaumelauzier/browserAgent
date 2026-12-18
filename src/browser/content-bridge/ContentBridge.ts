import { AgentError } from '../../shared/types/results';
import type { ContentRequestBody, ContentResponseMap, Envelope } from '../../shared/types/messages';
import { CONTENT_SCRIPT_FILE, TIMEOUTS } from '../../shared/constants';
import { createLogger } from '../../shared/logging/logger';
import { withTimeout } from '../../shared/util/timeout';
import { isRestrictedUrl, originPermissionPattern } from '../../shared/util/url';

const log = createLogger('content-bridge');

/** Background → content-script RPC. */
export interface ContentPort {
  request<K extends keyof ContentResponseMap>(tabId: number, body: Extract<ContentRequestBody, { type: K }>, timeoutMs: number): Promise<ContentResponseMap[K]>;
}

/** Minimal surface of chrome.* used here (injectable for tests). */
export interface ChromeForBridge {
  sendMessage(tabId: number, message: unknown, options: { frameId: number }): Promise<unknown>;
  executeScript(tabId: number, file: string): Promise<void>;
  getTabUrl(tabId: number): Promise<string | undefined>;
}

export const chromeBridgeApi: ChromeForBridge = {
  sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
  executeScript: async (tabId, file) => {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: [file] });
  },
  getTabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url,
};

/** Message text Chrome uses when the page navigated before responding. */
export function isChannelClosedError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /message (port|channel) closed|receiving end does not exist|back\/forward cache|frame was removed|Extension context invalidated/i.test(m);
}

/**
 * Injects the content script on demand and relays typed requests.
 * Converts Chrome's string errors into structured AgentErrors.
 */
export class ContentBridge implements ContentPort {
  constructor(private readonly api: ChromeForBridge = chromeBridgeApi) {}

  async ensureInjected(tabId: number): Promise<void> {
    if (await this.ping(tabId)) return;
    const url = await this.api.getTabUrl(tabId).catch(() => undefined);
    if (url !== undefined && isRestrictedUrl(url)) {
      throw new AgentError('RESTRICTED_PAGE', `The extension cannot automate ${url ? new URL(url).protocol + '//' : 'this'} pages.`, false, { url });
    }
    try {
      await this.api.executeScript(tabId, CONTENT_SCRIPT_FILE);
    } catch (err) {
      throw this.classifyInjectionError(err, url);
    }
    if (!(await this.ping(tabId))) {
      throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'Content script did not respond after injection.', true);
    }
  }

  private async ping(tabId: number): Promise<boolean> {
    try {
      const res = (await withTimeout(this.api.sendMessage(tabId, { channel: 'bia', type: 'ping' }, { frameId: 0 }), TIMEOUTS.contentPing, 'ping')) as Envelope<unknown> | undefined;
      return !!res && res.ok;
    } catch {
      return false;
    }
  }

  private classifyInjectionError(err: unknown, url: string | undefined): AgentError {
    const m = err instanceof Error ? err.message : String(err);
    log.warn('injection failed', { message: m, url });
    if (/cannot access|missing host permission|permission/i.test(m)) {
      const pattern = url ? originPermissionPattern(url) : null;
      return new AgentError('PERMISSION_REQUIRED', `Access to ${url ? new URL(url).hostname : 'this site'} has not been granted.`, false, { url, pattern });
    }
    if (/cannot be scripted|chrome:\/\/|extensions gallery|webstore/i.test(m)) {
      return new AgentError('RESTRICTED_PAGE', m, false, { url });
    }
    if (/no tab with id/i.test(m)) return new AgentError('TAB_NOT_FOUND', m);
    return new AgentError('CONTENT_SCRIPT_UNAVAILABLE', m, true);
  }

  async request<K extends keyof ContentResponseMap>(tabId: number, body: Extract<ContentRequestBody, { type: K }>, timeoutMs: number): Promise<ContentResponseMap[K]> {
    await this.ensureInjected(tabId);
    // Allow the content script to report its own timeout first.
    const res = (await withTimeout(this.api.sendMessage(tabId, { channel: 'bia', ...body }, { frameId: 0 }), timeoutMs + 1_000, `content ${body.type}`)) as
      | Envelope<ContentResponseMap[K]>
      | undefined;
    if (!res) throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'No response from page.', true);
    if (!res.ok) throw new AgentError(res.error.code, res.error.message, res.error.retryable, res.error.details);
    return res.data;
  }
}

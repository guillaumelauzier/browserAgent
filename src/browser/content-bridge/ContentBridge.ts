import { AgentError } from '../../shared/types/results';
import type { ContentRequestBody, ContentResponseMap, Envelope } from '../../shared/types/messages';
import { CONTENT_SCRIPT_FILE, TIMEOUTS } from '../../shared/constants';
import { createLogger } from '../../shared/logging/logger';
import { withTimeout } from '../../shared/util/timeout';
import { isRestrictedUrl, originPermissionPattern } from '../../shared/util/url';

const log = createLogger('content-bridge');

/** Which frame of the tab a request goes to. Default: the top document (frame 0). */
export interface FrameTarget {
  frameId: number;
  /** The frame's URL as its parent sees it, for error messages and permission hints. */
  urlHint?: string;
}

/** Background → content-script RPC. */
export interface ContentPort {
  request<K extends keyof ContentResponseMap>(
    tabId: number,
    body: Extract<ContentRequestBody, { type: K }>,
    timeoutMs: number,
    frame?: FrameTarget,
  ): Promise<ContentResponseMap[K]>;
}

/**
 * Frames of a tab (phase 4.3). Chrome injects only into frames whose site
 * the user granted, and skips the others without an error.
 */
export interface FramePort {
  /** Makes sure every frame the extension may access runs the content script; returns their frame ids (not 0). */
  injectAllFrames(tabId: number): Promise<number[]>;
  /** Whether the user granted the extension access to this URL's site. */
  hasAccess(url: string): Promise<boolean>;
}

/** Minimal surface of chrome.* used here (injectable for tests). */
export interface ChromeForBridge {
  /** Runs a probe in every accessible frame; returns frame ids with whether the content script is present. */
  probeAllFrames?(tabId: number): Promise<{ frameId: number; present: boolean }[]>;
  permissionsContains?(pattern: string): Promise<boolean>;
  sendMessage(tabId: number, message: unknown, options: { frameId: number }): Promise<unknown>;
  executeScript(tabId: number, file: string, frameId: number): Promise<void>;
  getTabUrl(tabId: number): Promise<string | undefined>;
}

export const chromeBridgeApi: ChromeForBridge = {
  sendMessage: (tabId, message, options) => chrome.tabs.sendMessage(tabId, message, options),
  executeScript: async (tabId, file, frameId) => {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: [file] });
  },
  getTabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url,
  probeAllFrames: async (tabId) => {
    const r = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => !!(window as unknown as { __biaContent?: unknown }).__biaContent,
    });
    return r.map((x) => ({ frameId: x.frameId, present: x.result === true }));
  },
  permissionsContains: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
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
export class ContentBridge implements ContentPort, FramePort {
  constructor(private readonly api: ChromeForBridge = chromeBridgeApi) {}

  async injectAllFrames(tabId: number): Promise<number[]> {
    if (!this.api.probeAllFrames) return [];
    const frames = (await this.api.probeAllFrames(tabId)).filter((f) => f.frameId !== 0);
    await Promise.all(
      frames
        .filter((f) => !f.present)
        .map((f) => this.api.executeScript(tabId, CONTENT_SCRIPT_FILE, f.frameId).catch((e: unknown) => log.warn('frame injection failed', { frameId: f.frameId, error: String(e) }))),
    );
    return frames.map((f) => f.frameId);
  }

  async hasAccess(url: string): Promise<boolean> {
    const pattern = originPermissionPattern(url);
    if (!pattern || !this.api.permissionsContains) return false;
    return this.api.permissionsContains(pattern).catch(() => false);
  }

  async ensureInjected(tabId: number, frame: FrameTarget = { frameId: 0 }): Promise<void> {
    const { frameId } = frame;
    if (await this.ping(tabId, frameId)) return;
    const url = frameId === 0 ? await this.api.getTabUrl(tabId).catch(() => undefined) : frame.urlHint;
    if (url !== undefined && isRestrictedUrl(url)) {
      throw new AgentError('RESTRICTED_PAGE', `The extension cannot automate ${url ? new URL(url).protocol + '//' : 'this'} pages.`, false, { url });
    }
    try {
      await this.api.executeScript(tabId, CONTENT_SCRIPT_FILE, frameId);
    } catch (err) {
      throw this.classifyInjectionError(err, url, frameId);
    }
    if (!(await this.ping(tabId, frameId))) {
      throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'Content script did not respond after injection.', true);
    }
  }

  private async ping(tabId: number, frameId: number): Promise<boolean> {
    try {
      const res = (await withTimeout(this.api.sendMessage(tabId, { channel: 'bia', type: 'ping' }, { frameId }), TIMEOUTS.contentPing, 'ping')) as Envelope<unknown> | undefined;
      return !!res && res.ok;
    } catch {
      return false;
    }
  }

  private classifyInjectionError(err: unknown, url: string | undefined, frameId = 0): AgentError {
    const m = err instanceof Error ? err.message : String(err);
    log.warn('injection failed', { message: m, url, frameId });
    if (frameId !== 0 && /no frame with id|frame.*(removed|not found)/i.test(m)) {
      return new AgentError('STALE_REF', 'The embedded frame is gone. Take a new snapshot.', false, { frameId });
    }
    if (/cannot access|missing host permission|permission/i.test(m)) {
      const pattern = url ? originPermissionPattern(url) : null;
      const host = url ? safeHost(url) : undefined;
      return new AgentError('PERMISSION_REQUIRED', `Access to ${host ?? 'this site'}${frameId !== 0 ? ' (an embedded frame)' : ''} has not been granted.`, false, { url, pattern, ...(frameId !== 0 && { frameId }) });
    }
    if (/cannot be scripted|chrome:\/\/|extensions gallery|webstore/i.test(m)) {
      return new AgentError('RESTRICTED_PAGE', m, false, { url });
    }
    if (/no tab with id/i.test(m)) return new AgentError('TAB_NOT_FOUND', m);
    return new AgentError('CONTENT_SCRIPT_UNAVAILABLE', m, true);
  }

  async request<K extends keyof ContentResponseMap>(
    tabId: number,
    body: Extract<ContentRequestBody, { type: K }>,
    timeoutMs: number,
    frame: FrameTarget = { frameId: 0 },
  ): Promise<ContentResponseMap[K]> {
    await this.ensureInjected(tabId, frame);
    // Allow the content script to report its own timeout first.
    const res = (await withTimeout(this.api.sendMessage(tabId, { channel: 'bia', ...body }, { frameId: frame.frameId }), timeoutMs + 1_000, `content ${body.type}`)) as
      | Envelope<ContentResponseMap[K]>
      | undefined;
    if (!res) throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'No response from page.', true);
    if (!res.ok) throw new AgentError(res.error.code, res.error.message, res.error.retryable, res.error.details);
    return res.data;
  }
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

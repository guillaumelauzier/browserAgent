import { AgentError } from '../../shared/types/results';
import type { ContentRequestBody, ContentResponseMap, Envelope, PageInfo } from '../../shared/types/messages';
import { BUILD_INFO } from '../../shared/buildInfo';
import { CONTENT_SCRIPT_FILE, TIMEOUTS } from '../../shared/constants';
import { createLogger } from '../../shared/logging/logger';
import { withTimeout } from '../../shared/util/timeout';
import { isRestrictedUrl, originPermissionPattern } from '../../shared/util/url';

const log = createLogger('content-bridge');

/** A content script's answer to a ping (#144). */
export type ContentProbe = { state: 'ok'; build?: string } | { state: 'timeout' } | { state: 'absent' };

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

  /**
   * The build the content script file on disk reports, learned from this worker's own injection when it differs
   * from the worker's (the extension was rebuilt without being reloaded). A frame running it already has the
   * newest script there is: re-injecting it again would only replace the page's element registry on every
   * request, so a ref from the snapshot would be unknown by the time it is clicked (Live Test 05 regression).
   */
  private diskBuild?: { build: string | undefined };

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

  /**
   * Makes sure the frame runs this build's content script (#144).
   * - It answers a ping with this build: nothing to do.
   * - It answers with another build (or none: a build before #144): it is
   *   re-injected; the new instance tears the old one down, and refs from the
   *   old instance become unknown instead of naming other elements.
   * - The ping times out (a busy page): one more ping with three times the
   *   timeout before re-injecting, so a slow page is not given a second script.
   * - A channel error (no receiver, invalidated context, no answer): injected at once.
   */
  async ensureInjected(tabId: number, frame: FrameTarget = { frameId: 0 }): Promise<void> {
    const { frameId } = frame;
    let probe = await this.probe(tabId, frameId);
    if (probe.state === 'timeout') probe = await this.probe(tabId, frameId, TIMEOUTS.contentPing * 3);
    if (probe.state === 'ok' && (probe.build === BUILD_INFO.commit || (this.diskBuild && probe.build === this.diskBuild.build))) return;
    if (probe.state === 'ok') log.info('content script from another build; re-injecting', { frameId, build: probe.build ?? 'none', expected: BUILD_INFO.commit });
    const url = frameId === 0 ? await this.api.getTabUrl(tabId).catch(() => undefined) : frame.urlHint;
    if (url !== undefined && isRestrictedUrl(url)) {
      throw new AgentError('RESTRICTED_PAGE', `The extension cannot automate ${url ? new URL(url).protocol + '//' : 'this'} pages.`, false, { url });
    }
    try {
      await this.api.executeScript(tabId, CONTENT_SCRIPT_FILE, frameId);
    } catch (err) {
      throw this.classifyInjectionError(err, url, frameId);
    }
    const after = await this.probe(tabId, frameId, TIMEOUTS.contentPing * 3);
    if (after.state !== 'ok') {
      throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'Content script did not respond after injection.', true);
    }
    // The file on disk is what this worker will inject from now on; a different build here means the
    // extension was rebuilt without being reloaded. Work with it, but say so in the log.
    if (after.build !== BUILD_INFO.commit) {
      log.warn('injected content script reports another build: reload the extension', { frameId, build: after.build ?? 'none', expected: BUILD_INFO.commit });
      this.diskBuild = { build: after.build };
    } else this.diskBuild = undefined;
  }

  /**
   * Pings the frame's content script (#144): `ok` with the build it reports,
   * `timeout` when it did not answer in time (the page may be busy), or
   * `absent` (no receiver, a closed channel, an error envelope or no answer).
   */
  async probe(tabId: number, frameId = 0, timeoutMs: number = TIMEOUTS.contentPing): Promise<ContentProbe> {
    try {
      const res = (await withTimeout(this.api.sendMessage(tabId, { channel: 'bia', type: 'ping' }, { frameId }), timeoutMs, 'ping')) as Envelope<PageInfo> | undefined;
      if (!res || !res.ok) return { state: 'absent' };
      const build = typeof res.data?.build === 'string' ? res.data.build : undefined;
      return build !== undefined ? { state: 'ok', build } : { state: 'ok' };
    } catch (err) {
      return err instanceof AgentError && err.code === 'TIMEOUT' ? { state: 'timeout' } : { state: 'absent' };
    }
  }

  private classifyInjectionError(err: unknown, url: string | undefined, frameId = 0): AgentError {
    const m = err instanceof Error ? err.message : String(err);
    log.warn('injection failed', { message: m, url, frameId });
    if (/could not load file/i.test(m)) {
      return new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'The extension build is incomplete (content script missing): run npm run build and reload the extension.', false, { missingFile: CONTENT_SCRIPT_FILE });
    }
    if (frameId !== 0 && /no frame with id|frame.*(removed|not found)/i.test(m)) {
      return new AgentError('STALE_REF', 'The embedded frame is gone. Choose from the current page.', false, { frameId });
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

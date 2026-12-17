import { AgentError, type TabInfo } from '../../shared/types/results';
import { LIMITS } from '../../shared/constants';

export interface ScreenshotResult {
  dataUrl: string;
  format: 'png' | 'jpeg';
  url: string;
  capturedAt: number;
}

export interface ScreenshotPort {
  capture(tab: TabInfo, opts: { format?: 'png' | 'jpeg'; quality?: number }): Promise<ScreenshotResult>;
}

export type CaptureFn = (windowId: number, opts: { format: 'png' | 'jpeg'; quality?: number }) => Promise<string>;

/**
 * Captures the visible viewport of a tab. Chrome only captures the active tab
 * of a window and rate-limits captureVisibleTab, so calls are serialised and
 * spaced out.
 */
export class ScreenshotController implements ScreenshotPort {
  private last = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly captureFn: CaptureFn = (windowId, opts) => chrome.tabs.captureVisibleTab(windowId, opts),
    private readonly minIntervalMs: number = LIMITS.screenshotMinIntervalMs,
  ) {}

  capture(tab: TabInfo, opts: { format?: 'png' | 'jpeg'; quality?: number }): Promise<ScreenshotResult> {
    const run = async (): Promise<ScreenshotResult> => {
      if (!tab.active) {
        throw new AgentError('TARGET_NOT_INTERACTABLE', 'Only the active tab of a window can be captured. Switch to the tab first.', false);
      }
      const wait = this.last + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const format = opts.format ?? 'png';
      try {
        const dataUrl = await this.captureFn(tab.windowId, format === 'jpeg' ? { format, quality: opts.quality ?? 80 } : { format });
        return { dataUrl, format, url: tab.url, capturedAt: Date.now() };
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err);
        if (/permission|activeTab|all_urls/i.test(m)) {
          throw new AgentError(
            'PERMISSION_REQUIRED',
            'Screenshots need access to all sites, or a click on the extension icon while this tab is open (Chrome only grants captureVisibleTab that way).',
            false,
            { url: tab.url, chromeMessage: m },
          );
        }
        throw new AgentError('INTERNAL', `Screenshot failed: ${m}`, true);
      } finally {
        this.last = Date.now();
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
}

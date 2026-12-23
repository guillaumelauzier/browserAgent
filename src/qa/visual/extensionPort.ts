/**
 * The visual checks in the live extension. Reads and screenshots go through
 * the browser controller, so the domain policy, Chrome's permissions and the
 * audit log apply as for any other action. It has no `configure` and no
 * `scrollTo`: it leaves the user's window, zoom, theme and scroll position alone.
 */
import type { ContentPort } from '../../browser/content-bridge/ContentBridge';
import { AgentError, type ActionResult } from '../../shared/types/results';
import { OffscreenRedactor } from '../../vision/annotate';
import type { ExecuteAction, RgbaImage, VisualBrowserPort, VisualPixels } from './types';

const READ_TIMEOUT_MS = 10_000;

function resultOf<T>(r: ActionResult): T {
  if (!r.success) throw new AgentError(r.error?.code ?? 'INTERNAL', r.error?.message ?? 'The page could not be read.', false);
  return r.result as T;
}

export function extensionVisualPort(deps: { executeAction: ExecuteAction; content: ContentPort; tabId: number }): VisualBrowserPort {
  const { executeAction, content, tabId } = deps;
  const url = async () => resultOf<{ url: string }>(await executeAction({ type: 'snapshot', viewportOnly: true, maxElements: 1, tabId })).url;
  return {
    url,
    async measure(options) {
      await url(); // the policy check for this read
      return content.request(tabId, { type: 'qaVisual', options }, options.observeMs + READ_TIMEOUT_MS);
    },
    async capture() {
      const shot = resultOf<{ dataUrl: string; tabId: number }>(await executeAction({ type: 'screenshot', format: 'png', tabId }));
      if (shot.tabId !== tabId) throw new Error('The picture shows another tab.');
      return shot.dataUrl;
    },
  };
}

/** Pixel work in the service worker; nothing leaves it. */
export const offscreenPixels = (): VisualPixels => ({
  redactor: new OffscreenRedactor(),
  async decode(dataUrl): Promise<RgbaImage> {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    try {
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      if (!g) throw new Error('Drawing is not available in this browser.');
      g.drawImage(bitmap, 0, 0);
      const { width, height, data } = g.getImageData(0, 0, bitmap.width, bitmap.height);
      return { width, height, data };
    } finally {
      bitmap.close();
    }
  },
});

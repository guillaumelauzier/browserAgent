import { ContentBridge } from '../../../../src/browser/content-bridge/ContentBridge';
import { IndexedDbBaselines } from '../../../../src/qa/visual/baselines';
import { extensionVisualPort, offscreenPixels } from '../../../../src/qa/visual/extensionPort';
import { visualMatrix } from '../../../../src/qa/visual/matrix';
import { runVisualChecks } from '../../../../src/qa/visual/runVisualChecks';
import type { VisualRunRequest } from '../../../../src/qa/visual/types';
import type { ActionResult } from '../../../../src/shared/types/results';
import type { Envelope } from '../../../../src/shared/types/messages';

/** What the background will do once the panel has a button for it: the real ports, run from an extension page. */
export async function liveRun(tabId: number) {
  const baselines = new IndexedDbBaselines();
  const ports = {
    scope: { check: async () => ({ ok: true as const }) },
    browser: extensionVisualPort({
      tabId, content: new ContentBridge(),
      executeAction: async (action) => {
        const r = (await chrome.runtime.sendMessage({ type: 'executeAction', action, initiator: 'user' })) as Envelope<ActionResult>;
        if (!r.ok) throw new Error(r.error.message);
        return r.data;
      },
    }),
    pixels: offscreenPixels(), baselines, now: Date.now,
  };
  const request: VisualRunRequest = {
    runId: 'live-1', capture: { allowed: true, runId: 'live-1' }, baseline: { environment: 'staging', state: 'default', revision: 'a', against: 'a' },
    configs: ['current', ...visualMatrix().filter((c) => c.id === '320-portrait' || c.id === '390-dark')],
  };
  const t = performance.now();
  const report = await runVisualChecks({ ...request, configs: ['current'] }, ports);
  const ms = Math.round(performance.now() - t);
  const { results, configs } = await runVisualChecks({ ...request, capture: undefined, baseline: undefined, configs: request.configs!.slice(1) }, ports);
  report.results.push(...results);
  report.configs.push(...configs);
  const candidate = report.configs[0]!.candidate;
  const approved = candidate && (await baselines.approve({ key: candidate.key, oldDigest: null, newDigest: candidate.digest }, Date.now()));
  const again = await runVisualChecks({ ...request, configs: ['current'] }, ports);
  return { report, again, approved, ms };
}

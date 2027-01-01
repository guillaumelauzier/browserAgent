/**
 * Runs one runtime check in a tab (#352). The observer is in the page only for
 * the time window of the check, and only on a page that the caller has cleared
 * and that Chrome lets the extension script. Nothing is installed permanently.
 */
import { isManualOnlyDomain } from '../../security/policy/SecurityPolicy';
import { AgentError } from '../../shared/types/results';
import { isRestrictedUrl, originOf } from '../../shared/util/url';
import { LIMITS, type AgentTiming, type LoadProfile, type ObserverOptions, type PageCapture, type PageErrorCapture, type RuntimeSample, type RuntimeTarget } from './contract';
import { observePage, stopObserving, watchPageErrors } from './pageObserver';
import { toSample } from './sample';

export interface RuntimeCheckInput {
  tabId: number;
  /**
   * Address the caller has cleared with the site policy and the owner. The tab
   * must show it when the check starts and when it ends.
   */
  clearedUrl: string;
  /** Revision of the site under test. */
  build: string;
  profile: LoadProfile;
  durationMs: number;
  targets: readonly RuntimeTarget[];
  /** Opt-in: also listen for uncaught errors in the page's own world. */
  watchPageErrors?: boolean;
  signal?: AbortSignal;
}

export type RuntimeCheckResult =
  | { status: 'complete'; sample: RuntimeSample; agent: AgentTiming }
  /** No sample: the window was cut short, so its values would mislead. */
  | { status: 'interrupted'; reason: string; agent: AgentTiming };

/** The part of chrome.* used here; injectable for tests. */
export interface RuntimePort {
  tabUrl(tabId: number): Promise<string | undefined>;
  observe(tabId: number, options: ObserverOptions): Promise<Awaited<ReturnType<typeof observePage>> | null | undefined>;
  stop(tabId: number): Promise<void>;
  pageErrors(tabId: number, origin: string, durationMs: number, max: number, stopEvent: string): Promise<PageErrorCapture | null | undefined>;
}

const top = (tabId: number) => ({ target: { tabId, frameIds: [0] }, injectImmediately: true });

export const chromeRuntimePort: RuntimePort = {
  tabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url,
  observe: async (tabId, options) => (await chrome.scripting.executeScript({ ...top(tabId), func: observePage, args: [options] }))[0]?.result,
  stop: async (tabId) => {
    await chrome.scripting.executeScript({ ...top(tabId), func: stopObserving });
  },
  pageErrors: async (tabId, ...args) => (await chrome.scripting.executeScript({ ...top(tabId), world: 'MAIN', func: watchPageErrors, args }))[0]?.result,
};

const STOP_EVENT = 'bia-qa-stop';
/** How long after the window the page may take to answer. */
const GRACE_MS = 5_000;

const samePage = (a: string | undefined, b: string) => {
  if (!a) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.href === y.href;
};

function assertInput(input: RuntimeCheckInput): void {
  const invalid = (message: string): never => {
    throw new AgentError('INVALID_ACTION', message);
  };
  if (isRestrictedUrl(input.clearedUrl) || !originOf(input.clearedUrl)) throw new AgentError('RESTRICTED_PAGE', 'Runtime checks work on http and https pages only.');
  if (isManualOnlyDomain(input.clearedUrl)) throw new AgentError('POLICY_BLOCKED', 'This site is manual-only. Runtime checks do not run there.');
  if (!(input.durationMs >= LIMITS.minDurationMs && input.durationMs <= LIMITS.maxDurationMs)) invalid(`A check takes between ${LIMITS.minDurationMs} and ${LIMITS.maxDurationMs} ms.`);
  if (input.targets.length > LIMITS.targets) invalid(`A check has at most ${LIMITS.targets} declared parts.`);
  if (new Set(input.targets.map((t) => t.component)).size !== input.targets.length) invalid('Each declared part needs its own component name.');
}

export async function runRuntimeCheck(input: RuntimeCheckInput, port: RuntimePort = chromeRuntimePort): Promise<RuntimeCheckResult> {
  assertInput(input);
  const { tabId, clearedUrl, durationMs, signal } = input;
  const started = performance.now();
  const agent = (raw?: PageCapture): AgentTiming => ({ totalMs: performance.now() - started, ...raw?.observer });
  const interrupted = (reason: string): RuntimeCheckResult => ({ status: 'interrupted', reason, agent: agent() });

  if (signal?.aborted) return interrupted('The check was cancelled.');
  if (!samePage(await port.tabUrl(tabId), clearedUrl)) throw new AgentError('POLICY_BLOCKED', 'The tab does not show the page that was cleared for this check.');
  const origin = originOf(clearedUrl)!;
  const observedAt = Date.now();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const cut = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('The page did not answer in time.'), durationMs + GRACE_MS);
    cancel = () => resolve('The check was cancelled.');
    signal?.addEventListener('abort', cancel, { once: true });
  });
  // The listener in the page's world has a timer of its own, and the observer's stop event ends it with the window.
  const errors = input.watchPageErrors ? port.pageErrors(tabId, origin, durationMs, LIMITS.entries, STOP_EVENT).catch(() => undefined) : undefined;
  try {
    const observing = port.observe(tabId, {
      origin,
      durationMs,
      targets: input.targets.map((t) => ({ selector: t.selector, pixels: t.kind === 'canvas', ...(t.signal ? { signalAttribute: t.signal.attribute } : {}) })),
      limits: { entries: LIMITS.entries, images: LIMITS.images, videos: LIMITS.videos },
      ...(errors ? { stopEvent: STOP_EVENT } : {}),
    });
    const outcome = await Promise.race([observing, cut]);
    if (typeof outcome === 'string') {
      observing.catch(() => undefined);
      // The observer also ends by its own timer, so a page that is gone needs nothing more.
      void port.stop(tabId).catch(() => undefined);
      return interrupted(outcome);
    }
    if (!outcome) return interrupted('The page was left or reloaded during the check.');
    if ('refused' in outcome) {
      if (outcome.refused === 'busy') throw new AgentError('INVALID_STATE', 'Another runtime check is running in this tab.', true);
      throw new AgentError('POLICY_BLOCKED', 'The tab moved to another site before the check started.');
    }
    if (outcome.ended !== 'duration' || !samePage(await port.tabUrl(tabId).catch(() => undefined), clearedUrl)) return interrupted('The page was left or reloaded during the check.');
    const reported = await Promise.race([errors, cut]);
    if (typeof reported === 'string') return interrupted(reported);
    const pageErrors = typeof reported === 'object' && reported ? reported : undefined;
    return { status: 'complete', sample: toSample(outcome, pageErrors, { url: clearedUrl, build: input.build, profile: input.profile, targets: input.targets, observedAt }), agent: agent(outcome) };
  } catch (e) {
    if (e instanceof AgentError) throw e;
    const message = e instanceof Error ? e.message : '';
    // Chrome's own message can hold the page address, so it is not passed on.
    if (/cannot access|permission/i.test(message)) throw new AgentError('PERMISSION_REQUIRED', 'The extension has no access to this page.');
    if (/removed|no frame|no tab|closed/i.test(message)) return interrupted('The page was left or reloaded during the check.');
    throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'The check could not start in this page.', true);
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}

/** Reading the open page for discovery (#348), background only. Needs `scripting` and access to the site, which the extension already asks for. */
import { AgentError } from '../../shared/types/results';
import { readPageLinks, type PageFacts } from './pageLinks';
import type { MapArea } from './MapStore';
import type { Probe } from './walk';

const LIMITS = { links: 2_000, states: 40, quietMs: 300, maxWaitMs: 2_500 };
const PROBE_MS = 10_000;
const MAX_SITEMAP_CHARS = 5_000_000;

/**
 * Runs in the page. `same-origin` makes the browser refuse a redirect to
 * another site before it asks that site anything. HEAD brings no content.
 */
export async function askWhere(url: string, timeoutMs: number): Promise<Probe> {
  const ask = (redirect: RequestRedirect) => fetch(url, { method: 'HEAD', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect, signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
  const r = await ask('follow');
  if (r) return { kind: 'arrives', url: r.redirected ? r.url + (new URL(r.url).hash ? '' : new URL(url).hash) : url };
  // Refused: either a redirect, or the site does not answer. Then opening it says more.
  return (await ask('manual'))?.type === 'opaqueredirect' ? { kind: 'redirect' } : { kind: 'unavailable' };
}

export interface SitePagePort {
  read(tabId: number): Promise<PageFacts>;
  /** Only for an address of the site that is open in the tab. */
  probe(tabId: number, url: string): Promise<Probe>;
  /** A text file of the site; undefined when there is none. Never follows a redirect and sends no cookies. */
  fetchText(url: string): Promise<string | undefined>;
}

async function run<A extends unknown[], T>(tabId: number, func: (...args: A) => Promise<T>, args: A): Promise<T> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func, args }).catch((e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    throw /cannot access|permission/i.test(m) ? new AgentError('PERMISSION_REQUIRED', 'Allow the extension to read this site, then resume.') : new AgentError('CONTENT_SCRIPT_UNAVAILABLE', m, true);
  });
  if (r?.result === undefined || r.result === null) throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'The page did not answer.', true);
  return r.result as T;
}

export const chromeSitePort = (): SitePagePort => ({
  read: (tabId) => run(tabId, readPageLinks, [LIMITS]),
  probe: (tabId, url) => run(tabId, askWhere, [url, PROBE_MS]).catch((): Probe => ({ kind: 'unavailable' })),
  fetchText: async (url) => {
    const r = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(PROBE_MS) }).catch(() => undefined);
    return r?.ok ? (await r.text().catch(() => '')).slice(0, MAX_SITEMAP_CHARS) : undefined;
  },
});

export const chromeMapArea = (): MapArea => ({
  get: (key) => chrome.storage.local.get(key),
  set: (items) => chrome.storage.local.set(items),
  remove: (key) => chrome.storage.local.remove(key),
});

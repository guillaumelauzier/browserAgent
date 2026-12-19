import { sanitizeUntrusted } from '../agent/context/ContextManager';
import type { ContentPort } from '../browser/content-bridge/ContentBridge';
import type { NavigationPort } from '../browser/navigation/NavigationController';
import type { TabsPort } from '../browser/tabs/TabManager';
import type { ApprovalManager, ApprovalOutcome } from '../security/approval/ApprovalManager';
import { checkDomain, isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import type { DomainPolicySettings } from '../shared/types/settings';
import { AgentError } from '../shared/types/results';
import { newId } from '../shared/util/id';
import { withTimeout } from '../shared/util/timeout';
import type { ResearchProjects } from './ResearchProjects';
import { checkSourceUrl } from './sources';
import { decideVerdict, DEFAULT_MATCH_THRESHOLD, sameSite, type PageReadOutcome, type SourceCheckOutcome } from './sourceCheck';

/**
 * Checks a project's cited sources by reading the pages (#7, owner decision
 * 2026-12-19: "fetch with approval").
 *
 * 1. Collects the sources the user has not judged, re-checks each URL with the
 *    source URL policy (private-network, local and non-web links stay refused)
 *    and the user's site policy, and caps them at `maxSources`.
 * 2. Raises ONE approval listing the distinct sites. Rejecting it, letting it
 *    expire or cancelling skips the check: nothing is opened.
 * 3. Opens each page in a background tab (never the agent's working tab),
 *    reads its text with the content script's text extractor, closes the tab.
 *    Read only: nothing is clicked, typed or submitted. A redirect to another
 *    site or to a private address is not read.
 * 4. Records `verified` (quote found, with the matching text) or `disputed`
 *    (page missing, error status, quote not found) as an automatic verdict.
 *    A verdict the user gave is never replaced.
 *
 * Runs live in memory: if the service worker stops, the run ends; verdicts
 * already recorded stay.
 */

export const DEFAULT_MAX_SOURCES = 20;
export const DEFAULT_PAGE_TIMEOUT_MS = 20_000;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;
/** Longest page text read; the extractor clips the rest. */
export const MAX_PAGE_TEXT = 200_000;

export type SourceCheckRunStatus = 'awaiting_approval' | 'running' | 'completed' | 'denied' | 'cancelled' | 'failed';

export type SourceCheckResultOutcome =
  | SourceCheckOutcome
  /** The user's own verdict stands; not fetched. */
  | 'kept_manual'
  /** Over the per-run limit; not fetched. */
  | 'over_limit'
  /** Refused by the URL policy or the user's site policy; not fetched. */
  | 'blocked'
  /** The approval was rejected, expired or cancelled; not fetched. */
  | 'not_approved'
  /** The extension has no access to the site; no verdict. */
  | 'no_access'
  /** The page went to another site or a private address; not read, no verdict. */
  | 'redirected'
  | 'timeout'
  | 'cancelled'
  | 'error';

export interface SourceCheckResult {
  evidenceId: string;
  canonicalUrl: string;
  outcome: SourceCheckResultOutcome;
  /** The verdict recorded, if any. */
  state?: 'verified' | 'disputed';
  detail: string;
  /** Matching page text (normalised, from an untrusted page). */
  evidence?: string;
}

export interface SourceCheckRun {
  id: string;
  projectId: string;
  status: SourceCheckRunStatus;
  startedAt: number;
  finishedAt?: number;
  /** The sites the approval lists. */
  domains: string[];
  /** Sources to fetch once approved. */
  total: number;
  /** Sources fetched so far. */
  done: number;
  results: SourceCheckResult[];
  error?: string;
}

/** What the page reader saw. */
export type SourcePageRead = PageReadOutcome | { kind: 'no_access'; detail: string } | { kind: 'redirected'; detail: string };

/** Opens a page in a background tab, reads it, always closes the tab. */
export interface SourcePageReader {
  read(url: string, opts: { timeoutMs: number; signal: AbortSignal; refuse: (finalUrl: string) => string | undefined }): Promise<SourcePageRead>;
}

export interface SourceVerifierDeps {
  projects: Pick<ResearchProjects, 'sourceCheckCandidates' | 'recordSourceCheck' | 'urlPolicy'>;
  approvals: Pick<ApprovalManager, 'request' | 'resolve'>;
  reader: SourcePageReader;
  getDomainPolicy: () => Promise<DomainPolicySettings>;
  now?: () => number;
  maxSources?: number;
  pageTimeoutMs?: number;
  approvalTimeoutMs?: number;
  matchThreshold?: number;
}

interface Active {
  run: SourceCheckRun;
  abort: AbortController;
  approvalId?: string;
  cancelled: boolean;
}

export class SourceVerifier {
  private readonly runs = new Map<string, Active>();
  private readonly now: () => number;

  constructor(private readonly d: SourceVerifierDeps) {
    this.now = d.now ?? Date.now;
  }

  /** The project's current or last check, if any. */
  status(projectId: string): SourceCheckRun | null {
    const a = this.runs.get(projectId);
    return a ? snapshot(a.run) : null;
  }

  /**
   * Starts a check and returns once the approval is raised (or the run is over
   * when there is nothing to fetch). A check already in progress is returned
   * as it is; a second one is not started.
   */
  async start(projectId: string): Promise<SourceCheckRun> {
    const existing = this.runs.get(projectId);
    if (existing && (existing.run.status === 'awaiting_approval' || existing.run.status === 'running')) return snapshot(existing.run);
    const policy = this.d.projects.urlPolicy;
    const candidates = await this.d.projects.sourceCheckCandidates(projectId);
    const domainPolicy = await this.d.getDomainPolicy();
    const max = this.d.maxSources ?? DEFAULT_MAX_SOURCES;
    const run: SourceCheckRun = { id: newId('srcchk_'), projectId, status: 'running', startedAt: this.now(), domains: [], total: 0, done: 0, results: [] };
    const queue: { evidenceId: string; canonicalUrl: string; claims: string[]; host: string }[] = [];
    for (const c of candidates) {
      const base = { evidenceId: c.evidenceId, canonicalUrl: c.canonicalUrl };
      if (c.manual) {
        run.results.push({ ...base, outcome: 'kept_manual', detail: 'Your own verdict stands.' });
        continue;
      }
      const checked = checkSourceUrl(c.canonicalUrl, policy);
      if (!checked.ok) {
        run.results.push({ ...base, outcome: 'blocked', detail: 'Refused by the source address policy.' });
        continue;
      }
      if (isManualOnlyDomain(checked.url)) {
        // LinkedIn is manual-only: never opened or read, not even to check a citation.
        run.results.push({ ...base, outcome: 'blocked', detail: 'Manual-only site (LinkedIn): not opened. Open the source yourself to check it.' });
        continue;
      }
      const site = checkDomain(checked.url, domainPolicy);
      if (!site.allowed) {
        run.results.push({ ...base, outcome: 'blocked', detail: site.reason });
        continue;
      }
      if (queue.length >= max) {
        run.results.push({ ...base, outcome: 'over_limit', detail: `Only ${max} sources are checked per run.` });
        continue;
      }
      const host = new URL(checked.url).hostname.toLowerCase();
      queue.push({ ...base, canonicalUrl: checked.url, claims: c.claims, host });
      if (!run.domains.includes(host)) run.domains.push(host);
    }
    run.total = queue.length;
    const active: Active = { run, abort: new AbortController(), cancelled: false };
    this.runs.set(projectId, active);
    if (!queue.length) {
      this.finish(run, 'completed');
      return snapshot(run);
    }
    run.status = 'awaiting_approval';
    const { id, outcome } = this.d.approvals.request(
      {
        action: { type: 'openTab', url: queue[0]!.canonicalUrl, active: false },
        summary: `Check ${queue.length} cited source(s) by opening them in background tabs on ${run.domains.length} site(s)`,
        reasons: [
          ...run.domains.map((h) => `Site: ${h}`),
          'Pages are only read: nothing is clicked, typed or submitted. Each tab is closed after reading.',
          'Reject to skip the check: nothing is opened.',
        ],
      },
      this.d.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    active.approvalId = id;
    void this.afterApproval(active, outcome, queue);
    return snapshot(run);
  }

  /** Stops a check: a pending approval is rejected, an open tab is closed, recorded verdicts stay. */
  cancel(projectId: string): SourceCheckRun | null {
    const a = this.runs.get(projectId);
    if (!a) return null;
    if (a.run.status === 'awaiting_approval' || a.run.status === 'running') {
      a.cancelled = true;
      a.abort.abort();
      if (a.run.status === 'awaiting_approval' && a.approvalId) this.d.approvals.resolve(a.approvalId, false);
    }
    return snapshot(a.run);
  }

  private async afterApproval(a: Active, outcome: Promise<ApprovalOutcome>, queue: { evidenceId: string; canonicalUrl: string; claims: string[]; host: string }[]): Promise<void> {
    const { run } = a;
    try {
      const o = await outcome;
      if (!o.approved || a.cancelled) {
        for (const q of queue) run.results.push({ evidenceId: q.evidenceId, canonicalUrl: q.canonicalUrl, outcome: 'not_approved', detail: a.cancelled ? 'Cancelled before approval: not opened.' : `Not approved (${o.reason}): not opened.` });
        this.finish(run, a.cancelled ? 'cancelled' : 'denied');
        return;
      }
      run.status = 'running';
      for (const q of queue) {
        if (a.cancelled) {
          run.results.push({ evidenceId: q.evidenceId, canonicalUrl: q.canonicalUrl, outcome: 'cancelled', detail: 'Cancelled: not opened.' });
          continue;
        }
        run.results.push(await this.checkOne(a, q));
        run.done++;
      }
      this.finish(run, a.cancelled ? 'cancelled' : 'completed');
    } catch (e) {
      run.error = e instanceof Error ? e.message : String(e);
      this.finish(run, 'failed');
    }
  }

  private async checkOne(a: Active, q: { evidenceId: string; canonicalUrl: string; claims: string[]; host: string }): Promise<SourceCheckResult> {
    const base = { evidenceId: q.evidenceId, canonicalUrl: q.canonicalUrl };
    const policy = this.d.projects.urlPolicy;
    const refuse = (finalUrl: string): string | undefined => {
      const c = checkSourceUrl(finalUrl, policy);
      if (!c.ok) return 'The page redirected to an address the source policy refuses.';
      if (isManualOnlyDomain(c.url)) return 'The page redirected to a manual-only site (LinkedIn), which is not read.';
      const host = new URL(c.url).hostname;
      return sameSite(host, q.host) ? undefined : `The page redirected to another site (${host}), which was not approved.`;
    };
    let page: SourcePageRead;
    try {
      page = await this.d.reader.read(q.canonicalUrl, { timeoutMs: this.d.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS, signal: a.abort.signal, refuse });
    } catch (e) {
      if (a.cancelled) return { ...base, outcome: 'cancelled', detail: 'Cancelled while reading.' };
      if (e instanceof AgentError && e.code === 'TIMEOUT') return { ...base, outcome: 'timeout', detail: 'The page did not load in time; no verdict.' };
      if (e instanceof AgentError && e.code === 'PERMISSION_REQUIRED') return { ...base, outcome: 'no_access', detail: `The extension has no access to ${q.host}; no verdict.` };
      return { ...base, outcome: 'error', detail: e instanceof Error ? e.message : String(e) };
    }
    if (page.kind === 'no_access') return { ...base, outcome: 'no_access', detail: `The extension has no access to ${q.host}; no verdict.` };
    if (page.kind === 'redirected') return { ...base, outcome: 'redirected', detail: page.detail };
    const fetchedAt = this.now();
    // Page text is untrusted: neutralise markers before it is compared or stored.
    const safe: PageReadOutcome = page.kind === 'loaded' ? { ...page, text: sanitizeUntrusted(page.text) } : page;
    const verdict = decideVerdict(safe, q.claims, this.d.matchThreshold ?? DEFAULT_MATCH_THRESHOLD);
    const evidence = verdict.evidence && sanitizeUntrusted(verdict.evidence);
    const result: SourceCheckResult = { ...base, outcome: verdict.outcome, detail: verdict.reason, ...(evidence && { evidence }) };
    if (!verdict.state) return result;
    const recorded = await this.d.projects.recordSourceCheck(a.run.projectId, q.evidenceId, { ...verdict, state: verdict.state, ...(evidence && { evidence }) }, fetchedAt);
    if (!recorded) return { ...base, outcome: 'kept_manual', detail: 'You gave a verdict during the check; yours stands.' };
    return { ...result, state: verdict.state };
  }

  private finish(run: SourceCheckRun, status: SourceCheckRunStatus): void {
    run.status = status;
    run.finishedAt = this.now();
  }
}

function snapshot(run: SourceCheckRun): SourceCheckRun {
  return { ...run, domains: [...run.domains], results: run.results.map((r) => ({ ...r })) };
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new AgentError('INVALID_STATE', 'Cancelled.'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AgentError('INVALID_STATE', 'Cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** How the page in a tab answered: its HTTP status, a browser error page, or no access. */
export type PageStatusProbe = (tabId: number) => Promise<{ kind: 'ok'; status?: number } | { kind: 'error_page' } | { kind: 'no_access'; detail: string }>;

/** Reads the top document's HTTP status (Navigation Timing `responseStatus`, Chrome 109+). Read only. */
export const chromePageStatus: PageStatusProbe = async (tabId) => {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: () => (performance.getEntriesByType('navigation')[0] as (PerformanceEntry & { responseStatus?: number }) | undefined)?.responseStatus ?? 0,
    });
    const status = r?.result;
    return typeof status === 'number' && status > 0 ? { kind: 'ok', status } : { kind: 'ok' };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (/error page|chrome-error/i.test(m)) return { kind: 'error_page' };
    if (/cannot access|permission/i.test(m)) return { kind: 'no_access', detail: m };
    throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', m, true);
  }
};

/**
 * SourcePageReader over the extension's browser layer (TabManager,
 * NavigationController, ContentBridge text extractor). Tabs open inactive and
 * never become the agent's working tab.
 */
export class BrowserSourceReader implements SourcePageReader {
  constructor(private readonly d: { tabs: TabsPort; navigation: NavigationPort; content: ContentPort; pageStatus: PageStatusProbe }) {}

  async read(url: string, opts: { timeoutMs: number; signal: AbortSignal; refuse: (finalUrl: string) => string | undefined }): Promise<SourcePageRead> {
    if (opts.signal.aborted) throw new AgentError('INVALID_STATE', 'Cancelled.');
    const deadline = Date.now() + opts.timeoutMs;
    const tab = await this.d.tabs.open(url, false, { makeWorking: false });
    try {
      const work = async (): Promise<SourcePageRead> => {
        let loaded = await this.d.navigation.waitForLoad(tab.id, opts.timeoutMs);
        // A new tab can report "complete" for about:blank before the navigation starts.
        while (!/^https?:/i.test(loaded.url) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 200));
          loaded = await this.d.navigation.waitForLoad(tab.id, Math.max(1, deadline - Date.now()));
        }
        const refused = opts.refuse(loaded.url);
        if (refused) return { kind: 'redirected', detail: refused };
        const st = await this.d.pageStatus(tab.id);
        if (st.kind === 'error_page') return { kind: 'unreachable', detail: 'the browser showed an error page.' };
        if (st.kind === 'no_access') return { kind: 'no_access', detail: st.detail };
        const { text } = await this.d.content.request(tab.id, { type: 'extractText', maxLength: MAX_PAGE_TEXT }, Math.max(1_000, deadline - Date.now()));
        return { kind: 'loaded', ...(st.status !== undefined && { status: st.status }), text };
      };
      return await abortable(withTimeout(work(), opts.timeoutMs, 'Reading the cited page'), opts.signal);
    } finally {
      await this.d.tabs.close(tab.id).catch(() => undefined);
    }
  }
}

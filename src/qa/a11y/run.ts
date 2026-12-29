/** Background entry of the accessibility checks (#351). #370 calls `runA11yScan`. */
import { isRestrictedUrl } from '../../shared/util/url';
import type { QaEnvironment, QaOutcome, QaScope } from '../types';
import { manualTasks } from './checklist';
import { bareUrl } from './dom';
import { judgeLanguage, type DetectedLanguage } from './language';
import { criterionOf, type RuleId } from './criteria';
import type { A11yReport, A11yResult, A11ySummary, FrameSeen, ManualTask, PageScan, ScanOptions } from './types';

/** The page, through the script injected in it (see chromePort.ts). Read-only. */
export interface A11yPagePort {
  /** Full address: the scope needs its fragment and query. Reports keep neither. */
  url(tabId: number): Promise<string>;
  frames(tabId: number): Promise<FrameSeen[]>;
  scan(tabId: number, options: ScanOptions): Promise<PageScan | { moved: string }>;
  /** The browser's own language detector, which works on this computer. */
  detectLanguage?(text: string): Promise<DetectedLanguage>;
}

export interface A11yPorts {
  scope: QaScope;
  /** The owner's domain policy (`checkDomain`). Required: this scan does not go through BrowserController, which would ask it. */
  domainAllowed: (url: string) => Promise<boolean>;
  page: A11yPagePort;
  now: () => number;
  signal?: AbortSignal;
}

export interface A11yRequest {
  tabId: number;
  exceptions?: ScanOptions['exceptions'];
  /** Known to the caller: browser version, test role, revision. */
  environment?: Pick<QaEnvironment, 'browser' | 'role' | 'revision'>;
}

const ALWAYS_OPEN = [
  'Whether names, headings, labels and text alternatives make sense',
  'What a screen reader announces',
  'Content that appears only after an action, in other states or at other window sizes',
  'Hover, focus and selected states, icons and charts',
  'Zoom, reflow and text spacing',
  'Audio, video, movement and time limits',
  'Page title, the language of single passages and consistency between pages',
];

/**
 * Checks the page in a tab. It reads and never presses a key, clicks or scrolls. A refusal, a cancel or a page that
 * moves gives an `untested` result, never a pass.
 */
export async function runA11yScan(req: A11yRequest, ports: A11yPorts): Promise<A11yReport> {
  const results: A11yResult[] = [];
  const untested = (rule: RuleId, message: string) => {
    const criterion = criterionOf(rule);
    results.push({ checkId: rule, outcome: 'untested', method: 'programmatic', message, ...(criterion && { criterion }), observedAt: ports.now() });
  };
  const env = { browser: 'unknown', ...req.environment };
  const done = (scan?: PageScan, url = ''): A11yReport => {
    const manual = manualTasks(scan?.present ?? { images: true, forms: true, dialogs: true, media: true, live: true });
    const all = [...(scan?.results ?? []), ...results];
    return {
      environment: scan ? { ...env, url: scan.url, viewport: scan.viewport, colorScheme: scan.colorScheme, reducedMotion: scan.reducedMotion, ...(scan.locale && { locale: scan.locale }) } : { ...env, url: bareUrl(url), viewport: { width: 0, height: 0, dpr: 1 } },
      results: all,
      notApplicable: scan?.notApplicable ?? [],
      focusOrder: { ...(scan?.focus ?? { stops: [], caveats: ['The page was not read.'] }), source: 'computed' },
      manual,
      summary: summarize(all, manual),
    };
  };
  const stopped = (why: string, url?: string) => {
    untested('a11y.coverage.page', why);
    return done(undefined, url);
  };

  let url = '';
  try {
    if (ports.signal?.aborted) return stopped('The check was cancelled before it started.');
    url = await ports.page.url(req.tabId);
    if (isRestrictedUrl(url)) return stopped('The browser does not let extensions read this page.', url);
    if (!(await ports.domainAllowed(url))) return stopped('Your domain policy does not allow this site.', url);
    const allowed = await ports.scope.check({ url, action: 'observe' });
    if (!allowed.ok) return stopped(`The project scope refused this page (${allowed.code}: ${allowed.reason}).`, url);
    if (ports.signal?.aborted) return stopped('The check was cancelled.', url);

    const frames: string[] = [];
    for (const f of new Set((await ports.page.frames(req.tabId)).filter((f) => f.readable && f.url).map((f) => f.url))) {
      if (ports.signal?.aborted) return stopped('The check was cancelled.', url);
      if (f === url || ((await ports.domainAllowed(f)) && (await ports.scope.check({ url: f, action: 'observe' })).ok)) frames.push(f);
    }
    if (ports.signal?.aborted) return stopped('The check was cancelled.', url);
    const scan = await ports.page.scan(req.tabId, { frames, expectUrl: url, ...(req.exceptions && { exceptions: req.exceptions }) });
    if ('moved' in scan) return stopped('The page moved to another address before it was checked.', url);
    // A page nobody waits for any more is not evidence.
    if (ports.signal?.aborted) return stopped('The check was cancelled.', url);
    const { language, ...rest } = scan;
    if (language) {
      const { results: said, notApplicable } = await judgeLanguage(language, ports.page.detectLanguage, ports.now());
      results.push(...said);
      rest.notApplicable = [...rest.notApplicable, ...notApplicable];
    }
    untested('a11y.coverage.keyboard', 'No key was pressed: an extension cannot send real Tab, Enter or Escape keys. Whether the focus really shows, keyboard traps, dialog containment, dismissal, activation, skip links and focus after errors were not checked. The focus order was worked out from the markup.');
    return done(rest);
  } catch (err) {
    return stopped(`The page could not be read (${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}).`, url);
  }
}

export function summarize(results: A11yResult[], manual: ManualTask[]): A11ySummary {
  const counts: Record<QaOutcome, number> = { pass: 0, fail: 0, uncertain: 0, untested: 0 };
  let advice = 0;
  for (const r of results) {
    if (r.advice) advice++;
    else counts[r.outcome]++;
  }
  const answered = new Set(results.filter((r) => r.method === 'manual').map((r) => r.checkId));
  const manualOpen = manual.filter((t) => !answered.has(`a11y.${t.id}`)).length;
  const notCovered = [...new Set([...results.filter((r) => r.outcome === 'untested').map((r) => r.message), ...ALWAYS_OPEN])];
  return {
    counts, advice, manualOpen, notCovered,
    statement: `${counts.fail} failures, ${counts.uncertain} doubts for a person, ${counts.untested} parts not tested, ${manualOpen} manual tasks open. Automated checks cover only a part of WCAG 2.2; this is not a statement that the page conforms.`,
  };
}

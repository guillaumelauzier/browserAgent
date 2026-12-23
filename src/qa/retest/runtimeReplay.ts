/**
 * Replays findings of the runtime checks (#352) on a new build (#357): the
 * same check on the same page, once per attempt, each in a tab of its own.
 *
 * Reads only. The address has to be allowed twice, by the retest setup and by
 * the owner's project (#344), and is judged again before every step. What the
 * page did not clearly show is a problem, never a pass.
 */
import { resolvePage, decideScope } from '../../projects/scope';
import type { ProjectProfile } from '../../projects/types';
import type { PageStatusProbe } from '../../research/SourceVerifier';
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError, type ActionResult } from '../../shared/types/results';
import type { RawObservation } from '../findings/contract';
import { routeTemplate } from '../findings/text';
import type { RuntimeSample } from '../runtime/contract';
import { sampleObservations } from '../runtime/observations';
import type { RuntimeCheckInput, RuntimeCheckResult } from '../runtime/runCheck';
import { isOnOrigin } from './origin';
import { audiencePin, sameBuild, type Pins } from './pins';
import type { RetestProject } from './project';
import { RUNTIME_TEST_VERSION, STATE_NOT_CHECKED, type Problem, type ReplayAttempt, type ReplayItem, type ReplayRequest, type ReplayResult, type ReplayReview, type ReplayRunner, type ReplayTarget } from './runner';

const WATCH_MS = 3_000;

export interface PageFacts {
  build?: string;
  /** A password field can be seen. */
  signIn: boolean;
  viewport: { width: number; height: number };
  locale: string;
}

/** Runs in the page, so it uses nothing from this file. Null on another origin. */
export function readPageFacts(origin: string, marker: string): PageFacts | null {
  if (location.origin !== origin) return null;
  const tags = [...document.querySelectorAll('meta[name]')].filter((m) => m.getAttribute('name') === marker);
  // Two markers name no particular build.
  const build = tags.length === 1 ? tags[0]!.getAttribute('content')?.trim().slice(0, 100) : undefined;
  const seen = (e: Element) => (typeof e.checkVisibility === 'function' ? e.checkVisibility({ visibilityProperty: true }) : true);
  return { ...(build && { build }), signIn: [...document.querySelectorAll('input[type="password"]')].some(seen), viewport: { width: innerWidth, height: innerHeight }, locale: navigator.language };
}

export interface RuntimeReplayDeps {
  /** The browser controller with initiator `workflow`: policy, approvals and audit apply. */
  execute(action: BrowserAction): Promise<ActionResult>;
  /** An empty tab. No site is contacted. */
  openTab(active: boolean): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  tabUrl(tabId: number): Promise<string>;
  pageStatus: PageStatusProbe;
  facts(tabId: number, origin: string, marker: string): Promise<PageFacts | null | undefined>;
  /** Whether a human-verification page is in the way. */
  challenged(tabId: number): Promise<boolean>;
  check(input: RuntimeCheckInput): Promise<RuntimeCheckResult>;
  profiles(): Promise<readonly ProjectProfile[]>;
  /** Whether Chrome lets the extension read this origin. */
  hasAccess(origin: string): Promise<boolean>;
  /** Other work that holds the browser, as a sentence. */
  otherWork(): string | undefined;
  /** Declines an approval that is waiting, when the run is stopped. */
  cancelApprovals(): void;
  now?: () => number;
}

/** Ends a replay before its check has an answer. */
class Halt extends Error {
  constructor(readonly problem: Problem) {
    super(problem);
  }
}

/** Checks that need no declared part, with the wording ../runtime/observations.ts gives them. */
const REPLAYABLE: Record<string, { component: RegExp; expected: string }> = {
  'image-loads': { component: /^undeclared-images$/, expected: 'The image is shown' },
  'video-plays': { component: /^undeclared-videos$/, expected: 'The video plays without a long stop' },
  'font-loads': { component: /-fonts$/, expected: 'Every font the page uses loads' },
  'files-load': { component: /./, expected: 'Every script, style and other page file loads' },
};
const EARLY_ONLY = new Set(['no-uncaught-errors', 'webgl-context-recovers']);
const PART_ONLY = new Set(['canvas-draws', 'component-ready', 'captions-available', 'stays-still', 'image-loads', 'video-plays']);

const LOGIN_PATH = /(?:^|\/)(?:log-?in|log-?on|sign-?in|sso|auth|authenticate)(?:[/.]|$)/i;

/** Why the finding does not hold enough to repeat its check, or undefined. */
export function notReplayable(item: ReplayItem): string | undefined {
  const known = Object.hasOwn(REPLAYABLE, item.rule) ? REPLAYABLE[item.rule] : undefined;
  const worded = known && item.expected === known.expected && item.acceptanceTest === `${known.expected} in a repeated check of the same page`;
  if (!worded || !known.component.test(item.component)) {
    if (EARLY_ONLY.has(item.rule)) return 'What went wrong before the check started is not seen, so a pass would prove nothing.';
    if (PART_ONLY.has(item.rule)) return 'The report does not keep which part of the page was checked.';
    return 'Only runtime checks of images, videos, fonts and page files can be replayed. A report does not keep the definition of a journey or of another check.';
  }
  const path = addressOf('https://site.example.test', item.route);
  if (!path) return 'The report keeps only a pattern of the page address, not the page itself.';
  if (item.before.userState !== STATE_NOT_CHECKED) return `It was found under the user state "${item.before.userState}", and the extension cannot check who is signed in.`;
  return undefined;
}

/** The page of a route, or undefined when the route is a template or was cut. */
function addressOf(origin: string, route: string): string | undefined {
  if (!route.startsWith('/') || route.split('/').length > 12 || /(?:^|\/):/.test(route)) return undefined;
  const url = `${origin}${route}`;
  return isOnOrigin(url, origin) && routeTemplate(url) === route ? url : undefined;
}

/** Codes that mean: the policy, the project or a person said no. */
const REFUSED = new Set(['POLICY_BLOCKED', 'APPROVAL_REJECTED', 'APPROVAL_STALE', 'PERMISSION_REQUIRED', 'RESTRICTED_PAGE', 'CONSENT_REQUIRED', 'BUDGET_EXCEEDED']);
const CUT = new Set(['TAB_NOT_FOUND', 'INVALID_STATE']);
export const problemOf = (code: string | undefined): Problem => (code && REFUSED.has(code) ? 'refused' : code && CUT.has(code) ? 'interrupted' : 'not-read');

/** What one sample says about the finding. Undefined when it gives no clear answer. */
export function verdict(item: ReplayItem, sample: RuntimeSample, observations: readonly RawObservation[]): 'pass' | 'fail' | undefined {
  const o = observations.find((x) => x.component === item.component && x.rule === item.rule && x.expected === item.expected);
  if (!o || sample.hidden || o.basis !== 'observed' || o.attempts < 1) return undefined;
  if (o.failures > 0) return 'fail';
  // The check calls these passed when one of them worked. Here the rest could be the one that failed.
  if (item.rule === 'image-loads' && sample.images.some((i) => i.state !== 'shown')) return undefined;
  if (item.rule === 'video-plays' && !sample.videos.every((v) => v.progressed || v.ended)) return undefined;
  return 'pass';
}

/** What the owner's project says about the address, for the conditions nobody can measure. */
function declared(profiles: readonly ProjectProfile[], url: string, wanted: Pick<Pins, 'environment' | 'audience'>, audienceLabel: string): Pick<Pins, 'environment' | 'audience'> {
  const page = resolvePage(profiles, url);
  if (!page.ok) return { environment: '', audience: '' };
  const { id, label, kind } = page.environment;
  const named = [id, label, kind].some((n) => n.toLowerCase() === wanted.environment.toLowerCase());
  const audiences = page.project.config.icp.map((i) => audiencePin({ audienceId: i.id, audienceVersion: i.version }, audienceLabel));
  return { environment: named ? wanted.environment : label, audience: audiences.includes(wanted.audience) ? wanted.audience : '' };
}

export class RuntimeReplay implements ReplayRunner {
  private readonly now: () => number;
  constructor(private readonly d: RuntimeReplayDeps) {
    this.now = d.now ?? Date.now;
  }

  busy(): string | undefined {
    return this.d.otherWork();
  }

  async review(p: RetestProject, items: readonly ReplayItem[]): Promise<ReplayReview> {
    const profiles = await this.d.profiles();
    const refused = items.map((item) => {
      const why = notReplayable(item);
      if (why) return why;
      for (const action of ['navigate', 'observe'] as const) {
        const s = decideScope(profiles, { url: addressOf(p.origin, item.route)!, action });
        if (!s.ok) return `The project scope refuses this page. ${s.reason}`;
      }
      return undefined;
    });
    const page = resolvePage(profiles, `${p.origin}/`);
    if (!page.ok) return { refused, problem: `The project scope refuses the site address. ${page.reason}` };
    const { limits, name } = page.project.config;
    const wanted = { environment: p.environment, audience: audiencePin(p, '') };
    const known = declared(profiles, `${p.origin}/`, wanted, '');
    const problem =
      p.testVersion !== RUNTIME_TEST_VERSION
        ? `This version replays runtime checks as test version "${RUNTIME_TEST_VERSION}". Results of another test version cannot be compared.`
        : known.environment !== wanted.environment
          ? `The project "${name}" calls this environment "${known.environment}".`
          : !known.audience
            ? `The project "${name}" has no customer profile "${p.audienceId}" with version "${p.audienceVersion}".`
            : !(await this.d.hasAccess(p.origin))
              ? 'The extension may not read this site yet. Allow access to it first.'
              : undefined;
    return { refused, ...(problem && { problem }), limits: { pages: Math.min(limits.maxPages, limits.maxActions), ms: limits.maxMinutes * 60_000 } };
  }

  async readBuild(target: ReplayTarget, signal: AbortSignal): Promise<string | undefined> {
    const start = `${target.origin}/`;
    try {
      // In the background: only the marker is read.
      return await this.withPage(start, target.origin, false, signal, async (tabId) => (await this.read(tabId, target, signal)).facts.build);
    } catch (e) {
      if (e instanceof Halt) return undefined;
      throw e;
    }
  }

  async replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult> {
    const { item, origin, pins } = request;
    const attempts: ReplayAttempt[] = [];
    const seen: { address: string; build: string | undefined; ran: ReplayResult['ran'] }[] = [];
    const result = (problem?: Problem): ReplayResult => {
      const last = seen.at(-1);
      const same = <T>(pick: (s: (typeof seen)[number]) => T): T | undefined => (last && seen.every((s) => pick(s) === pick(last)) ? pick(last) : undefined);
      // A condition or build that changed between attempts is not known.
      const ran = (pin: keyof ReplayResult['ran']) => same((s) => s.ran[pin]) ?? '';
      const build = same((s) => s.build);
      return {
        address: last?.address ?? '',
        ...(build && { build }),
        ran: { environment: ran('environment'), locale: ran('locale'), viewport: ran('viewport'), audience: ran('audience'), userState: ran('userState'), testVersion: ran('testVersion') },
        ...(problem && { problem }),
        attempts,
      };
    };
    const address = notReplayable(item) ? undefined : addressOf(origin, item.route);
    if (!address) return result('refused');
    try {
      for (let i = 1; i <= request.attempts; i++) {
        const go = await this.withPage(address, origin, true, signal, async (tabId) => {
          const actedAt = this.now();
          const { url, facts, profiles } = await this.read(tabId, request, signal, item.route);
          const entry = {
            address: url,
            build: facts.build,
            ran: { ...declared(profiles, url, pins, item.audienceLabel), locale: facts.locale, viewport: `${facts.viewport.width}x${facts.viewport.height}`, userState: STATE_NOT_CHECKED, testVersion: RUNTIME_TEST_VERSION },
          };
          seen.push(entry);
          // Another build says nothing about this one, so the page is not checked.
          if (!facts.build || !sameBuild(facts.build, pins.build)) return false;
          const checked = await this.d.check({ tabId, clearedUrl: url, build: facts.build, profile: { name: 'warm', how: 'opened in a new tab, with whatever the browser had stored' }, durationMs: WATCH_MS, targets: [], signal });
          if (checked.status !== 'complete') throw new Halt('interrupted');
          const { sample } = checked;
          const ctx = { projectKey: '', runId: '', checkId: `attempt-${i}`, area: item.rule === 'font-loads' ? item.component.replace(/-fonts$/, '') : item.component, url, userState: STATE_NOT_CHECKED, audience: { label: item.audienceLabel, reach: 'unknown' as const } };
          const v = verdict(item, sample, sampleObservations(sample, [], ctx));
          if (!v) throw new Halt('not-read');
          // The page may have been replaced by another version of itself while it was watched.
          entry.build = (await this.read(tabId, request, signal, item.route)).facts.build === facts.build ? facts.build : undefined;
          entry.ran.viewport = `${sample.viewport.width}x${sample.viewport.height}`;
          attempts.push({ passed: v === 'pass', actedAt, evidence: [{ ref: `runtime-check-${i}`, observedAt: sample.observedAt }] });
          return true;
        });
        if (!go) break;
      }
      return result();
    } catch (e) {
      return result(e instanceof Halt ? e.problem : signal.aborted ? 'interrupted' : problemOf(e instanceof AgentError ? e.code : undefined));
    }
  }

  /** Every step passes here first. */
  private async allow(url: string, origin: string, action: 'navigate' | 'observe', signal: AbortSignal): Promise<readonly ProjectProfile[]> {
    if (!isOnOrigin(url, origin)) throw new Halt('wrong-origin');
    const profiles = await this.d.profiles().catch(() => {
      throw new Halt('refused');
    });
    if (!decideScope(profiles, { url, action }).ok) throw new Halt('refused');
    // Last, because time has passed.
    if (signal.aborted || this.d.otherWork()) throw new Halt('interrupted');
    return profiles;
  }

  /** Opens the page in a new tab and closes that tab, at once when the run is stopped. */
  private async withPage<T>(address: string, origin: string, active: boolean, signal: AbortSignal, work: (tabId: number) => Promise<T>): Promise<T> {
    await this.allow(address, origin, 'navigate', signal);
    const tabId = await this.d.openTab(active);
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= this.d.closeTab(tabId).catch(() => undefined));
    let opening = false;
    const stop = () => {
      if (opening) this.d.cancelApprovals();
      void close();
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) throw new Halt('interrupted');
      opening = true;
      const r = await this.d.execute({ type: 'navigate', url: address, tabId });
      opening = false;
      if (signal.aborted) throw new Halt('interrupted');
      if (!r.success) throw new Halt(problemOf(r.error?.code));
      return await work(tabId);
    } finally {
      signal.removeEventListener('abort', stop);
      await close();
    }
  }

  /** The page as it is now, once it is clear that it is the right one. */
  private async read(tabId: number, target: ReplayTarget, signal: AbortSignal, route?: string): Promise<{ url: string; facts: PageFacts; profiles: readonly ProjectProfile[] }> {
    const url = await this.d.tabUrl(tabId);
    const profiles = await this.allow(url, target.origin, 'observe', signal);
    const at = routeTemplate(url);
    if (route !== undefined && at !== route) throw new Halt(LOGIN_PATH.test(at) ? 'login-wall' : 'missing-route');
    const answer = await this.d.pageStatus(tabId);
    if (answer.kind === 'no_access') throw new Halt('refused');
    const status = answer.kind === 'ok' ? answer.status : undefined;
    if (status === 401) throw new Halt('login-wall');
    if (status === 404 || status === 410) throw new Halt('missing-route');
    if (status === undefined || status >= 400) throw new Halt('not-read');
    const facts = await this.d.facts(tabId, target.origin, target.marker);
    if (!facts || (await this.d.challenged(tabId))) throw new Halt('not-read');
    if (route !== undefined && facts.signIn && !LOGIN_PATH.test(route)) throw new Halt('login-wall');
    if (signal.aborted) throw new Halt('interrupted');
    return { url, facts, profiles };
  }
}

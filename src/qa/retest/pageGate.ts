/**
 * The page a retest (#357) works on: allowed by the owner's project, really the
 * page that was asked for, and which build it shows. Every kind of replay
 * passes here before it takes anything on the page for a result.
 */
import { decideScope, resolvePage } from '../../projects/scope';
import type { ProjectProfile } from '../../projects/types';
import type { PageStatusProbe } from '../../research/SourceVerifier';
import { routeTemplate } from '../findings/text';
import { isOnOrigin } from './origin';
import { audiencePin, type Pins } from './pins';
import type { Problem, ReplayAttempt, ReplayResult, ReplayTarget } from './runner';

export interface PageFacts {
  build?: string;
  /** A password field can be seen. */
  signIn: boolean;
  viewport: { width: number; height: number };
  locale: string;
}

export interface PageGateDeps {
  tabUrl(tabId: number): Promise<string>;
  pageStatus: PageStatusProbe;
  facts(tabId: number, origin: string, marker: string): Promise<PageFacts | null | undefined>;
  /** Whether a human-verification page is in the way. */
  challenged(tabId: number): Promise<boolean>;
  profiles(): Promise<readonly ProjectProfile[]>;
  /** Other work that holds the browser, as a sentence. */
  otherWork(): string | undefined;
}

/** Ends a replay before its check has an answer. */
export class Halt extends Error {
  constructor(readonly problem: Problem) {
    super(problem);
  }
}

const LOGIN_PATH = /(?:^|\/)(?:log-?in|log-?on|sign-?in|sso|auth|authenticate)(?:[/.]|$)/i;

/** The page of a route, or undefined when the route is a template or was cut. */
export function addressOf(origin: string, route: string): string | undefined {
  if (!route.startsWith('/') || route.split('/').length > 12 || /(?:^|\/):/.test(route)) return undefined;
  const url = `${origin}${route}`;
  return isOnOrigin(url, origin) && routeTemplate(url) === route ? url : undefined;
}

/** Codes that mean: the policy, the project or a person said no. */
const REFUSED = new Set(['POLICY_BLOCKED', 'APPROVAL_REJECTED', 'APPROVAL_STALE', 'PERMISSION_REQUIRED', 'RESTRICTED_PAGE', 'CONSENT_REQUIRED', 'BUDGET_EXCEEDED']);
const CUT = new Set(['TAB_NOT_FOUND', 'INVALID_STATE']);
export const problemOf = (code: string | undefined): Problem => (code && REFUSED.has(code) ? 'refused' : code && CUT.has(code) ? 'interrupted' : 'not-read');

/** What the owner's project says about the address, for the conditions nobody can measure. */
export function declared(profiles: readonly ProjectProfile[], url: string, wanted: Pick<Pins, 'environment' | 'audience'>, audienceLabel: string): Pick<Pins, 'environment' | 'audience'> {
  const page = resolvePage(profiles, url);
  if (!page.ok) return { environment: '', audience: '' };
  const { id, label, kind } = page.environment;
  const named = [id, label, kind].some((n) => n.toLowerCase() === wanted.environment.toLowerCase());
  const audiences = page.project.config.icp.map((i) => audiencePin({ audienceId: i.id, audienceVersion: i.version }, audienceLabel));
  return { environment: named ? wanted.environment : label, audience: audiences.includes(wanted.audience) ? wanted.audience : '' };
}

/** What one attempt saw. */
export interface SeenPage {
  address: string;
  build: string | undefined;
  ran: ReplayResult['ran'];
}
/** A condition or build that changed between the attempts is not known. */
export function resultOf(seen: readonly SeenPage[], attempts: readonly ReplayAttempt[], problem?: Problem): ReplayResult {
  const last = seen.at(-1);
  const same = <T>(pick: (s: SeenPage) => T): T | undefined => (last && seen.every((s) => pick(s) === pick(last)) ? pick(last) : undefined);
  const ran = (pin: keyof ReplayResult['ran']) => same((s) => s.ran[pin]) ?? '';
  const build = same((s) => s.build);
  return {
    address: last?.address ?? '',
    ...(build && { build }),
    ran: { environment: ran('environment'), locale: ran('locale'), viewport: ran('viewport'), audience: ran('audience'), userState: ran('userState'), testVersion: ran('testVersion') },
    ...(problem && { problem }),
    attempts,
  };
}

export class PageGate {
  constructor(private readonly d: PageGateDeps) {}

  /** Every step passes here first. */
  async allow(url: string, origin: string, action: 'navigate' | 'observe', signal: AbortSignal): Promise<readonly ProjectProfile[]> {
    if (!isOnOrigin(url, origin)) throw new Halt('wrong-origin');
    const profiles = await this.d.profiles().catch(() => {
      throw new Halt('refused');
    });
    if (!decideScope(profiles, { url, action }).ok) throw new Halt('refused');
    // Last, because time has passed.
    if (signal.aborted || this.d.otherWork()) throw new Halt('interrupted');
    return profiles;
  }

  /** The page as it is now, once it is clear that it is the right one. */
  async read(tabId: number, target: ReplayTarget, signal: AbortSignal, route?: string): Promise<{ url: string; facts: PageFacts; profiles: readonly ProjectProfile[] }> {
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

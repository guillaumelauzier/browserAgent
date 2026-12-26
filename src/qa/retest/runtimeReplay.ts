/**
 * Replays findings of the runtime checks (#352) on a new build (#357): the
 * same check on the same page, once per attempt, each in a tab of its own.
 *
 * Reads only. The address has to be allowed twice, by the retest setup and by
 * the owner's project (#344), and is judged again before every step. What the
 * page did not clearly show is a problem, never a pass.
 */
import { resolvePage, decideScope } from '../../projects/scope';
import type { BrowserAction } from '../../shared/types/actions';
import { AgentError, type ActionResult } from '../../shared/types/results';
import type { RawObservation } from '../findings/contract';
import type { RuntimeSample } from '../runtime/contract';
import { sampleObservations } from '../runtime/observations';
import type { RuntimeCheckInput, RuntimeCheckResult } from '../runtime/runCheck';
import { addressOf, declared, Halt, PageGate, problemOf, resultOf, type PageGateDeps, type PageFacts, type SeenPage } from './pageGate';
import { audiencePin, sameBuild } from './pins';
import type { RetestProject } from './project';
import { RUNTIME_TEST_VERSION, STATE_NOT_CHECKED, type Problem, type ReplayAttempt, type ReplayItem, type ReplayRequest, type ReplayResult, type ReplayReview, type ReplayRunner, type ReplayTarget } from './runner';

export { problemOf, type PageFacts } from './pageGate';

const WATCH_MS = 3_000;

/** Runs in the page, so it uses nothing from this file. Null on another origin. */
export function readPageFacts(origin: string, marker: string): PageFacts | null {
  if (location.origin !== origin) return null;
  const tags = [...document.querySelectorAll('meta[name]')].filter((m) => m.getAttribute('name') === marker);
  // Two markers name no particular build.
  const build = tags.length === 1 ? tags[0]!.getAttribute('content')?.trim().slice(0, 100) : undefined;
  const seen = (e: Element) => (typeof e.checkVisibility === 'function' ? e.checkVisibility({ visibilityProperty: true }) : true);
  return { ...(build && { build }), signIn: [...document.querySelectorAll('input[type="password"]')].some(seen), viewport: { width: innerWidth, height: innerHeight }, locale: navigator.language };
}

export interface RuntimeReplayDeps extends PageGateDeps {
  /** The browser controller with initiator `workflow`: policy, approvals and audit apply. */
  execute(action: BrowserAction): Promise<ActionResult>;
  /** An empty tab. No site is contacted. */
  openTab(active: boolean): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  check(input: RuntimeCheckInput): Promise<RuntimeCheckResult>;
  /** Whether Chrome lets the extension read this origin. */
  hasAccess(origin: string): Promise<boolean>;
  /** Declines an approval that is waiting, when the run is stopped. */
  cancelApprovals(): void;
  now?: () => number;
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

/** Why the finding does not hold enough to repeat its check, or undefined. */
export function notReplayable(item: ReplayItem): string | undefined {
  const known = Object.hasOwn(REPLAYABLE, item.rule) ? REPLAYABLE[item.rule] : undefined;
  const worded = known && item.expected === known.expected && item.acceptanceTest === `${known.expected} in a repeated check of the same page`;
  if (!worded || !known.component.test(item.component)) {
    if (EARLY_ONLY.has(item.rule)) return 'What went wrong before the check started is not seen, so a pass would prove nothing.';
    if (PART_ONLY.has(item.rule)) return 'The report does not keep which part of the page was checked.';
    return 'Only runtime checks of images, videos, fonts and page files can be replayed. A report does not keep the definition of another check.';
  }
  const path = addressOf('https://site.example.test', item.route);
  if (!path) return 'The report keeps only a pattern of the page address, not the page itself.';
  if (item.before.userState !== STATE_NOT_CHECKED) return `It was found under the user state "${item.before.userState}", and a retest does not check who is signed in.`;
  return undefined;
}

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

export class RuntimeReplay implements ReplayRunner {
  private readonly now: () => number;
  private readonly gate: PageGate;
  constructor(private readonly d: RuntimeReplayDeps) {
    this.gate = new PageGate(d);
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
      refused.some((r) => !r) && p.testVersion !== RUNTIME_TEST_VERSION
        ? `This version replays runtime checks as test version "${RUNTIME_TEST_VERSION}". Results of another test version cannot be compared.`
        : known.environment !== wanted.environment
          ? `The project "${name}" calls this environment "${known.environment}".`
          : !known.audience
            ? `The project "${name}" has no customer profile "${p.audienceId}" with version "${p.audienceVersion}".`
            : !(await this.d.hasAccess(p.origin))
              ? 'The extension may not read this site yet. Allow access to it first.'
              : undefined;
    return { refused, ...(problem && { problem }), limits: { pages: Math.min(limits.maxPages, limits.maxActions), actions: limits.maxActions, ms: limits.maxMinutes * 60_000 } };
  }

  async readBuild(target: ReplayTarget, signal: AbortSignal): Promise<string | undefined> {
    const start = `${target.origin}/`;
    try {
      // In the background: only the marker is read.
      return await this.withPage(start, target.origin, false, signal, async (tabId) => (await this.gate.read(tabId, target, signal)).facts.build);
    } catch (e) {
      if (e instanceof Halt) return undefined;
      throw e;
    }
  }

  async replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult> {
    const { item, origin, pins } = request;
    const attempts: ReplayAttempt[] = [];
    const seen: SeenPage[] = [];
    const result = (problem?: Problem) => resultOf(seen, attempts, problem);
    const address = notReplayable(item) ? undefined : addressOf(origin, item.route);
    if (!address) return result('refused');
    try {
      for (let i = 1; i <= request.attempts; i++) {
        const go = await this.withPage(address, origin, true, signal, async (tabId) => {
          const actedAt = this.now();
          const { url, facts, profiles } = await this.gate.read(tabId, request, signal, item.route);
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
          entry.build = (await this.gate.read(tabId, request, signal, item.route)).facts.build === facts.build ? facts.build : undefined;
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

  /** Opens the page in a new tab and closes that tab, at once when the run is stopped. */
  private async withPage<T>(address: string, origin: string, active: boolean, signal: AbortSignal, work: (tabId: number) => Promise<T>): Promise<T> {
    await this.gate.allow(address, origin, 'navigate', signal);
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
}

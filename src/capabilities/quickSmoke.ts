/**
 * Quick smoke check (#370): opens each start page of the approved run and says
 * whether it answers and whether its files, images, fonts and videos load. It
 * uses the runtime check of #352. It presses nothing and sends nothing.
 */
import type { RawObservation } from '../qa/findings/contract';
import { LOCALE_RE, redactObservation, type RedactedObservation } from '../qa/findings/redact';
import { routeTemplate } from '../qa/findings/text';
import { sampleObservations, type RunContext } from '../qa/runtime/observations';
import { MAX_LOADS, needsAnotherLoad, pictureObservation } from '../qa/runtime/pictureTime';
import type { RuntimeSample, RuntimeTarget } from '../qa/runtime/contract';
import { readRuntimeTargets } from '../qa/runtime/targets';
import type { RuntimeCheckInput, RuntimeCheckResult } from '../qa/runtime/runCheck';
import { scopeError, type GuardDecision, type GuardRequest } from '../projects/ProjectService';
import type { ProjectRunRef } from '../projects/types';
import type { PageStatusProbe } from '../research/SourceVerifier';
import type { BrowserAction } from '../shared/types/actions';
import { READ_LIMITS } from '../scheduling/types';
import { AgentError, type ActionResult } from '../shared/types/results';
import type { Capability, CapabilityItem, ItemContext } from './types';

export interface SmokeSettings {
  /** How long each page is watched. */
  watchSeconds: number;
  /** Who the site is for, as the owner says it. Only a label on the findings. */
  audience?: string;
  /** Several pages at once, in background tabs. */
  background?: boolean;
  /** The owner's limit for a picture. Without it, pictures are not timed. */
  pictureSeconds?: number;
  /** Explicitly declared parts and read-only signals. */
  runtimeTargets?: RuntimeTarget[];
  /** Start a bounded listener for uncaught page errors while watching. */
  watchScriptErrors?: boolean;
}

export interface SmokeDeps {
  /** Through BrowserController: policy, approval, project scope and audit apply. */
  execute(action: BrowserAction, run: ProjectRunRef): Promise<ActionResult>;
  authorize(req: GuardRequest): Promise<GuardDecision>;
  tabUrl(tabId: number): Promise<string>;
  pageStatus: PageStatusProbe;
  check(input: RuntimeCheckInput): Promise<RuntimeCheckResult>;
  /** The build this page shows and the browser's locale, if the owner said where the site shows its build (#357). */
  conditions?(page: { projectKey: string; tabId: number; url: string }): Promise<{ build?: string; locale?: string } | undefined>;
}

const DEFAULT_SECONDS = 3;
const SECONDS = { min: 1, max: 15 };
const MIN_PICTURE_SECONDS = 0.1;
/** Opening and reading one page, on top of the watch time. */
const LOAD_MS = 2_000;
/** Names no build: such a finding cannot be compared with a later one. */
const BUILD_NOT_STATED = 'not stated';
export const REPORT_DRAFT = 'A report on the QA page. The last 20 reports are kept, so an older one can be removed';
export const NOT_COVERED = [
  { area: 'device', name: 'Phone and tablet sizes', reason: 'The extension does not resize your window.' },
  { area: 'journey', name: 'User journeys', reason: 'The run panel cannot run journeys yet.' },
] as const;

/** A failure of an action as the error it was, so its code and details keep their meaning. */
export function errorOfResult(r: ActionResult): AgentError | undefined {
  if (r.success) return undefined;
  const { code, message, retryable, details } = r.error ?? { code: 'INTERNAL' as const, message: 'The page could not be opened.', retryable: false };
  return new AgentError(code, message, retryable, details);
}

/** A stable name for one page, from its redacted route. */
export const areaOf = (url: string): string => `page-${routeTemplate(url).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'home'}`;

function opens(ctx: RunContext, sample: { build: string; viewport: RawObservation['viewport']; observedAt: number }, status: number | undefined): RawObservation {
  return {
    id: `${ctx.checkId}-opens`,
    runId: ctx.runId,
    projectKey: ctx.projectKey,
    basis: 'observed',
    component: ctx.area,
    rule: 'page-opens',
    failureCondition: 'The page answers with an error',
    title: 'Page answers with an error',
    build: sample.build,
    url: ctx.url,
    viewport: sample.viewport,
    ...(ctx.locale && { locale: ctx.locale }),
    userState: ctx.userState,
    expected: 'The page answers without an error',
    actual: status === undefined ? 'The browser did not report how the server answered.' : `The server answered with status ${status}.`,
    steps: ['Open the page'],
    attempts: status === undefined ? 0 : 1,
    failures: status !== undefined && status >= 400 ? 1 : 0,
    audience: ctx.audience,
    severity: { level: 'high', rationale: 'Visitors do not get the page' },
    impact: { blocksCriticalPath: false, accessibilityBarrier: false },
    confidence: 'high',
    acceptanceTest: 'The page answers without an error in a repeated check',
    observedAt: sample.observedAt,
    evidence: [],
  };
}

export function parseSmokeSettings(input: unknown): { ok: true; settings: SmokeSettings } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, errors: ['The settings are not valid.'] };
  const { watchSeconds = DEFAULT_SECONDS, audience, background, pictureSeconds, runtimeTargets, watchScriptErrors, ...rest } = input as Record<string, unknown>;
  const targets = runtimeTargets === undefined ? undefined : readRuntimeTargets(runtimeTargets);
  for (const k of Object.keys(rest)) errors.push(`Unknown setting: ${k.slice(0, 40)}.`);
  if (typeof watchSeconds !== 'number' || !(watchSeconds >= SECONDS.min && watchSeconds <= SECONDS.max)) errors.push(`Watch each page for ${SECONDS.min} to ${SECONDS.max} seconds.`);
  if (audience !== undefined && (typeof audience !== 'string' || !audience.trim() || audience.length > 80)) errors.push('Describe the audience in at most 80 characters.');
  if (background !== undefined && typeof background !== 'boolean') errors.push('Say yes or no to background tabs.');
  if (pictureSeconds !== undefined) {
    if (typeof pictureSeconds !== 'number' || !(pictureSeconds >= MIN_PICTURE_SECONDS && pictureSeconds <= SECONDS.max)) errors.push(`Allow a picture ${MIN_PICTURE_SECONDS} to ${SECONDS.max} seconds.`);
    else if (typeof watchSeconds === 'number' && pictureSeconds > watchSeconds) errors.push('Watch each page at least as long as a picture may take.');
    // Several pages at once slow each other down.
    if (background === true) errors.push('Timing pictures needs the page in front. Turn off background tabs, or empty the limit for pictures.');
  }
  if (runtimeTargets !== undefined && !targets) errors.push('Declare valid runtime targets with unique component names and bounded selectors.');
  if (watchScriptErrors !== undefined && typeof watchScriptErrors !== 'boolean') errors.push('Choose true or false for watching uncaught script errors.');
  if (errors.length) return { ok: false, errors };
  return { ok: true, settings: { watchSeconds: watchSeconds as number, ...(audience !== undefined && { audience: (audience as string).trim() }), ...(background === true && { background: true }), ...(pictureSeconds !== undefined && { pictureSeconds: pictureSeconds as number }), ...(targets?.length && { runtimeTargets: targets }), ...(watchScriptErrors === true && { watchScriptErrors: true }) } };
}

/** How the pages are opened, for the plan the owner approves. */
export const openingSteps = (s: SmokeSettings): string[] => (s.background
  ? [
      `Opens each start page once in background tabs of its own, at most ${READ_LIMITS.perOrigin} at once per site, and closes them. Your tabs stay as they are.`,
      'A background tab is not drawn. Fonts, videos and images that load only when visible may not be checked, and nothing is reported about them.',
    ]
  : ['Opens each start page once in the chosen tab. The page you have open there is replaced.'])
  .concat(s.runtimeTargets?.length ? [`Reads the configured signals and playback of ${s.runtimeTargets.length} declared page components.`] : [],
    s.watchScriptErrors ? ['Watches for uncaught script errors while the page is open. The local report keeps redacted evidence.'] : []);

/** What happens when the owner set a limit for pictures, for the plan the owner approves. */
export const pictureTimeSteps = (s: SmokeSettings): string[] => (s.pictureSeconds === undefined ? [] : [
  `Measures how long each picture takes. Allowed: ${s.pictureSeconds} s. When one is slower or came from the browser’s stored files, the page is loaded again without them, ${MAX_LOADS} loads at most. Each load counts towards the page limit.`,
]);

/** Redacts what a check saw. What cannot be redacted is counted, not kept. */
export function keep(raw: readonly RawObservation[]): { observations: RedactedObservation[]; leftOut: number } {
  const observations = raw.flatMap((o) => {
    const r = redactObservation(o);
    return r.ok ? [r.value] : [];
  });
  return { observations, leftOut: raw.length - observations.length };
}

/** Opens one page of the run and watches it load. Every kind of check starts here. */
export async function openAndWatch(d: SmokeDeps, item: CapabilityItem, settings: SmokeSettings, { run, evidence, tabId, background, signal }: ItemContext): Promise<{ raw: RawObservation[]; sample: RuntimeSample; ctx: RunContext }> {
  const failed = errorOfResult(await d.execute({ type: 'navigate', tabId, url: item.url }, run));
  if (failed) throw failed;
  // The guard allowed the page that loaded, a redirect included. The check below does not pass the controller, so it is asked here.
  const url = await d.tabUrl(tabId);
  const may = await d.authorize({ run, tabId, action: 'observe' });
  if (!may.ok) throw scopeError(may);
  const answer = await d.pageStatus(tabId);
  if (background && answer.kind === 'ok' && answer.status === 429) throw new AgentError('DATA_SOURCE_ERROR', 'The site asked for fewer requests.', true, { status: 429 });
  if (answer.kind === 'error_page') throw new AgentError('NAVIGATION_FAILED', 'The browser could not load the page.', true);
  if (answer.kind === 'no_access') throw new AgentError('PERMISSION_REQUIRED', 'Allow the extension to read this site, then resume.');

  const { build = BUILD_NOT_STATED, locale } = (await d.conditions?.({ projectKey: evidence.projectKey, tabId, url }).catch(() => undefined)) ?? {};
  const targets = settings.runtimeTargets ?? [];
  const result = await d.check({ tabId, clearedUrl: url, build, profile: { name: 'warm', how: `opened in ${background ? 'a background tab' : 'the owner’s tab'}, with whatever the browser had stored` }, durationMs: settings.watchSeconds * 1000, targets, watchPageErrors: settings.watchScriptErrors, signal });
  if (result.status !== 'complete') throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', result.reason, true);
  const ctx: RunContext = {
    ...evidence, checkId: item.id, area: areaOf(item.url), url: item.url, userState: may.confirmedRole === undefined ? 'sign-in state not checked' : `signed in as test role ${may.confirmedRole}`,
    audience: { label: settings.audience ?? 'visitors', reach: 'unknown' },
    ...(locale && LOCALE_RE.test(locale) && { locale }),
  };
  const raw = [opens(ctx, result.sample, answer.status), ...sampleObservations(result.sample, targets, ctx)];
  if (settings.pictureSeconds !== undefined && (answer.status ?? 0) < 400) {
    const limitMs = settings.pictureSeconds * 1000;
    const loads = [result.sample];
    while (needsAnotherLoad(loads, limitMs)) {
      const refused = errorOfResult(await d.execute({ type: 'reload', tabId, bypassCache: true }, run));
      if (refused) throw refused;
      const next = await d.check({ tabId, clearedUrl: url, build, profile: { name: 'cold', how: 'loaded again without the stored files of the browser' }, durationMs: settings.watchSeconds * 1000, targets: [], signal });
      if (next.status !== 'complete') throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', next.reason, true);
      loads.push(next.sample);
    }
    const timed = pictureObservation(loads, limitMs, ctx);
    if (timed) raw.push(timed);
  }
  return { raw, sample: result.sample, ctx };
}

export function quickSmoke(d: SmokeDeps): Capability<SmokeSettings> {
  return {
    id: 'quick_smoke',
    description: 'Opens each page once and checks that it answers and that its files, images, fonts and videos load. The findings become a report on the QA page.',
    actions: ['observe', 'navigate'],
    availability: async () => ({ ok: true }),
    parseSettings: parseSmokeSettings,
    itemMs: (s) => s.watchSeconds * 1000 + LOAD_MS,
    background: (s) => s.background === true,
    plan: (s) => ({
      steps: [
        ...openingSteps(s),
        `Watches it for ${s.watchSeconds} seconds: server answer, files, images, fonts, videos.`,
        ...pictureTimeSteps(s),
        'Follows no links, presses nothing and fills in nothing.',
      ],
      localDrafts: ['Findings, with private data removed', REPORT_DRAFT],
      externalWrites: [],
    }),
    report: { notCovered: NOT_COVERED },
    runItem: async (item, settings, context) => keep((await openAndWatch(d, item, settings, context)).raw),
  };
}

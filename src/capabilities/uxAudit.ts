/**
 * Full UX audit (#370): opens each start page once and runs the read-only page
 * checks: runtime (#352), layout at the current window size (#350) and
 * accessibility (#351). It presses nothing and scrolls nothing. When the owner
 * turned it on, it takes a picture of each page, compares it with the approved
 * one and never approves one itself. Content review uses an optional owner-selected local audience.
 */
import { runA11yScan, type A11yPagePort } from '../qa/a11y/run';
import type { QaScope } from '../qa/types';
import type { BaselineRepository } from '../qa/visual/baselines';
import { pictureEnvironment } from '../qa/visual/PictureReview';
import { runVisualChecks } from '../qa/visual/runVisualChecks';
import type { VisualBrowserPort, VisualPixels } from '../qa/visual/types';
import type { ProjectRunRef } from '../projects/types';
import { AgentError } from '../shared/types/results';
import { checkObservations } from './checkResults';
import { LOCALE_RE } from '../qa/findings/redact';
import type { RawObservation } from '../qa/findings/contract';
import { audienceProblems, isIcpAudienceChoice, type IcpAudienceChoice } from '../qa/content/audience';
import { buildContentMap } from '../qa/content/contentMap';
import type { AudienceProfile } from '../qa/content/contract';
import { evaluate } from '../qa/content/evaluate';
import { toObservations } from '../qa/content/observations';
import type { RawPage } from '../qa/content/pageReader';
import { keep, NOT_COVERED, openAndWatch, openingSteps, pictureTimeSteps, REPORT_DRAFT, parseSmokeSettings, type SmokeDeps, type SmokeSettings } from './quickSmoke';
import type { Capability } from './types';

export interface AuditDeps extends SmokeDeps {
  /** The project guard for reading a page or one of its frames. Undefined: allowed. */
  mayRead(req: { run: ProjectRunRef; tabId: number; url: string }): Promise<AgentError | undefined>;
  /** The owner's domain policy. */
  domainAllowed(url: string): Promise<boolean>;
  visual(tabId: number, run: ProjectRunRef): VisualBrowserPort;
  a11y: A11yPagePort;
  content?: {
    read(tabId: number, url: string): Promise<RawPage | undefined>;
    icp(projectId: string, choice: IcpAudienceChoice): Promise<AudienceProfile | undefined>;
  };
  /** Where pictures are worked on and kept. Without it, a run with pictures is refused. */
  pictures?: { pixels: VisualPixels; baselines: BaselineRepository };
  now?: () => number;
}

const CHECKS_MS = 2_500;
const PICTURE_MS = 1_500;
const MAX_AREAS = 20;

export interface AuditSettings extends SmokeSettings {
  /** Take a picture of each page. `against`: the version whose approved pictures count; default the same. */
  pictures?: { version: string; against?: string; hide: string[] };
  contentProfile?: AudienceProfile;
  contentIcp?: IcpAudienceChoice;
}

const isName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 60;

function parseAuditSettings(input: unknown): { ok: true; settings: AuditSettings } | { ok: false; errors: string[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return parseSmokeSettings(input);
  const { pictures, contentProfile, contentIcp, ...rest } = input as Record<string, unknown>;
  const base = parseSmokeSettings(rest);
  const errors = base.ok ? [] : [...base.errors];
  if (contentProfile !== undefined && contentIcp !== undefined) errors.push('Choose either a content profile or a project ICP.');
  if (contentProfile !== undefined) errors.push(...audienceProblems(contentProfile));
  if (contentIcp !== undefined && !isIcpAudienceChoice(contentIcp)) errors.push('The content ICP needs an ID, version, locale and journey stage.');
  if (errors.length || !base.ok) return { ok: false, errors };
  const settings: AuditSettings = {
    ...base.settings,
    ...(contentProfile !== undefined && { contentProfile: structuredClone(contentProfile as AudienceProfile) }),
    ...(isIcpAudienceChoice(contentIcp) && { contentIcp }),
  };
  if (pictures === undefined) return { ok: true, settings };
  const { version, against, hide = [], ...unknown } = (typeof pictures === 'object' && pictures !== null ? pictures : {}) as Record<string, unknown>;
  if (!isName(version)) errors.push('Name the version of the site in 1–60 characters.');
  if (against !== undefined && !isName(against)) errors.push('The version to compare with has 1–60 characters.');
  const areas = Array.isArray(hide) && hide.length <= MAX_AREAS && hide.every((h) => typeof h === 'string' && h.trim() && h.length <= 200);
  if (!areas) errors.push(`Name at most ${MAX_AREAS} areas to paint black, each with a selector of at most 200 characters.`);
  if (Object.keys(unknown).length) errors.push(`Unknown picture settings: ${Object.keys(unknown).join(', ')}.`);
  // Chrome only takes a picture of the tab in front.
  if (base.ok && base.settings.background) errors.push('Pictures need the page in front. Turn off background tabs or pictures.');
  if (errors.length || !base.ok) return { ok: false, errors };
  return { ok: true, settings: { ...settings, pictures: { version: (version as string).trim(), ...(against !== undefined && { against: (against as string).trim() }), hide: (hide as string[]).map((h) => h.trim()) } } };
}

const pictureSteps = (p: NonNullable<AuditSettings['pictures']>): string[] => [
  `Takes one picture of the visible part of each page, as version “${p.version}”, and compares it with the approved picture of version “${p.against ?? p.version}”. It approves none: you do that on the QA page.`,
  `Paints black: password, code, payment, e-mail and phone fields, embedded pages${p.hide.length ? `, and ${p.hide.join(', ')}` : ''}. Other private text on a page stays visible in the picture.`,
];
const bare = (url: string) => url.replace(/[?#].*$/, '');

export function uxAudit(d: AuditDeps): Capability<AuditSettings> {
  const now = d.now ?? Date.now;
  return {
    id: 'ux_audit',
    description: 'Opens each page once and checks loading, layout and accessibility. The findings become a report on the QA page.',
    actions: ['observe', 'navigate'],
    availability: async () => ({ ok: true }),
    moreActions: (s) => (s.pictures ? ['capture'] : []),
    parseSettings: parseAuditSettings,
    itemMs: (s) => s.watchSeconds * 1000 + 2_000 + CHECKS_MS + (s.pictures ? PICTURE_MS : 0),
    background: (s) => s.background === true,
    plan: (s) => ({
      steps: [
        ...openingSteps(s),
        `Watches it for ${s.watchSeconds} seconds: server answer, files, images, fonts, videos.`,
        ...pictureTimeSteps(s),
        'Measures the layout at the current size of the window: cut or overlapping text, covered controls, sideways scrolling.',
        'Checks accessibility: names, labels, contrast, target sizes, keyboard reach. This covers a part of WCAG 2.2 only.',
        ...(s.pictures ? pictureSteps(s.pictures) : []),
        `Follows no links, scrolls nothing, presses nothing${s.pictures ? ' and fills in nothing' : ', fills in nothing and takes no picture'}.`,
        ...(s.contentProfile || s.contentIcp ? ['Reviews English page content against the selected local audience, using visible evidence. Relevance and proposed changes go to human review.'] : []),
        `Not covered: other window sizes, real key presses, user journeys${s.contentProfile || s.contentIcp ? '' : ', wording'}.`,
      ],
      localDrafts: ['Findings, with private data removed', REPORT_DRAFT, ...(s.pictures ? ['Pictures: the last 20 new ones for 7 days, approved ones for 180 days'] : [])],
      externalWrites: [],
    }),
    report: { notCovered: NOT_COVERED },
    async runItem(item, settings, context) {
      const { run, tabId, signal } = context;
      const { raw, sample, ctx } = await openAndWatch(d, item, settings, context);
      const opened = bare(await d.tabUrl(tabId));
      // When the run is stopped or paused, both checks end early and the runner drops what this returns.
      let refused: AgentError | undefined;
      const scope: QaScope = {
        async check({ url }) {
          const no = await d.mayRead({ run, tabId, url });
          if (!no) return { ok: true };
          // A frame may be out of bounds; the page itself may not.
          if (bare(url) === bare(await d.tabUrl(tabId))) refused = no;
          return { ok: false, code: String(no.details?.['scopeCode'] ?? no.code), reason: no.message };
        },
      };
      const { pictures } = settings;
      if (pictures && !d.pictures) throw new AgentError('INVALID_STATE', 'Pictures are not available.', false);
      const layout = await runVisualChecks(
        {
          runId: context.evidence.runId,
          // The owner approved this run with pictures in its plan.
          ...(pictures && {
            capture: { allowed: true as const, runId: context.evidence.runId }, measure: { ownerMasks: pictures.hide },
            baseline: { environment: pictureEnvironment(context.evidence.projectKey, context.owner.environmentId), state: ctx.userState, revision: pictures.version, against: pictures.against ?? pictures.version },
          }),
        },
        { scope, browser: d.visual(tabId, run), now, signal, ...(pictures && d.pictures) },
      );
      if (refused) throw refused;
      const access = await runA11yScan({ tabId }, { scope, domainAllowed: d.domainAllowed, page: d.a11y, now, signal });
      if (refused) throw refused;
      // A script may have moved the tab on. It would do so again, so this is not tried again.
      // These results are not about the page that was opened.
      if (bare(await d.tabUrl(tabId)) !== opened) throw new AgentError('INVALID_STATE', 'The page moved to another address while it was checked.');
      const locale = access.environment.locale;
      const facts = { build: sample.build, viewport: sample.viewport };
      const known = locale && LOCALE_RE.test(locale) ? { ...ctx, locale } : ctx;
      const wordings: RawObservation[] = [];
      if (settings.contentProfile || settings.contentIcp) {
        const url = await d.tabUrl(tabId);
        const profile = settings.contentProfile ?? (settings.contentIcp && await d.content?.icp(context.owner.projectId, settings.contentIcp));
        if (signal.aborted) throw new AgentError('INVALID_STATE', 'The audit stopped before reading the content.');
        if (!(await scope.check({ url, action: 'observe' })).ok || !(await d.domainAllowed(url))) throw refused ?? new AgentError('POLICY_BLOCKED', 'The page is outside the approved review scope.');
        const page = profile ? await d.content?.read(tabId, url).catch(() => undefined) : undefined;
        if (url !== await d.tabUrl(tabId)) throw new AgentError('INVALID_STATE', 'The page changed while its content was read.');
        const map = page && await buildContentMap(page);
        const reviewed = map && profile && await evaluate(map, profile);
        if (map && reviewed?.ok) wordings.push(...toObservations(map, reviewed.evaluation, [], { ...known, url, build: sample.build, observedAt: now() })
          .map((o) => ({ ...o, id: `${item.id}-${o.id}` })));
        else wordings.push({
          id: `${item.id}-content-coverage`, runId: ctx.runId, projectKey: ctx.projectKey, component: ctx.area,
          rule: 'content-coverage', failureCondition: 'Content review unavailable', title: 'Content review unavailable',
          basis: 'observed', url, ...facts, userState: ctx.userState, audience: ctx.audience,
          expected: 'A readable page and configured audience', actual: reviewed && !reviewed.ok ? reviewed.message : profile ? 'The page content could not be read.' : 'The approved project ICP is unavailable or has no usable goals.',
          steps: ['Open the approved page', 'Read visible content for the selected audience'], attempts: 0, failures: 0,
          severity: { level: 'low', rationale: 'Content relevance still needs review.' }, impact: { blocksCriticalPath: false, accessibilityBarrier: false },
          confidence: 'low', acceptanceTest: 'Run the review with a saved audience on a supported page.', observedAt: now(), evidence: [],
        });
      }
      return keep([...raw, ...checkObservations([...layout.results, ...access.results], facts, known), ...wordings]);
    },
  };
}

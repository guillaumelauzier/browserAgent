/**
 * Site map (#348): finds the pages of the approved site from its start pages,
 * its own sitemap and the links it shows, and says what was opened and what
 * was not. The project guard decides about every address; the walk itself is
 * in `src/qa/discovery`. It presses nothing and sends no form.
 */
import type { RawObservation } from '../qa/findings/contract';
import type { CoverageItem } from '../qa/report/contract';
import { readAddress } from '../qa/discovery/address';
import type { SitePagePort } from '../qa/discovery/chromePort';
import { coverageView, STATUSES, type CoverageRow, type RoleWalk } from '../qa/discovery/map';
import type { MapOwner, MapStore } from '../qa/discovery/MapStore';
import { sitemapAddresses } from '../qa/discovery/sitemap';
import { newWalk, rerun, walkSite, type Judgement, type SitePage, type SiteWalk, type WalkSettings } from '../qa/discovery/walk';
import { scopeError } from '../projects/ProjectService';
import { AgentError } from '../shared/types/results';
import { areaOf, errorOfResult, keep, type SmokeDeps } from './quickSmoke';
import type { Capability, ItemContext } from './types';

export interface SiteMapDeps extends Omit<SmokeDeps, 'check'> {
  /** The domain rules of the settings; the project guard does not know them. */
  domainAllowed(url: string): Promise<boolean>;
  page: SitePagePort;
  maps: MapStore;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const NUMBERS = { maxPages: { min: 1, max: 200, usual: 50 }, maxDepth: { min: 0, max: 10, usual: 4 }, perKind: { min: 1, max: 20, usual: 3 } } as const;
const NAMES = { maxPages: 'Pages to open', maxDepth: 'Links from a start page', perKind: 'Pages of one route' } as const;
const MAX_ROUTES = 50;
/** Opening, asking and reading one page. */
const PAGE_MS = 2_000;

export function parseSiteMapSettings(input: unknown): { ok: true; settings: WalkSettings } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, errors: ['The settings are not valid.'] };
  const given = input as Record<string, unknown>;
  for (const k of Object.keys(given)) if (!(k in NUMBERS) && k !== 'critical' && k !== 'changed') errors.push(`Unknown setting: ${k.slice(0, 40)}.`);
  const number = (k: keyof typeof NUMBERS): number => {
    const { min, max, usual } = NUMBERS[k];
    const v = given[k] ?? usual;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) errors.push(`${NAMES[k]}: a whole number from ${min} to ${max}.`);
    return v as number;
  };
  const routes = (k: 'critical' | 'changed'): string[] => {
    const v = given[k] ?? [];
    if (!Array.isArray(v) || v.length > MAX_ROUTES || !v.every((r) => typeof r === 'string' && r.length <= 500 && /^(?:\/(?!\/)|https?:\/\/)\S*$/i.test(r))) {
      errors.push(`${k === 'critical' ? 'Critical' : 'Changed'} routes: at most ${MAX_ROUTES}, each a path like /pricing or /products/*.`);
      return [];
    }
    return [...new Set(v as string[])];
  };
  const settings: WalkSettings = { maxPages: number('maxPages'), maxDepth: number('maxDepth'), perKind: number('perKind'), critical: routes('critical'), changed: routes('changed') };
  return errors.length ? { ok: false, errors } : { ok: true, settings };
}

/** About this address, not about the run. */
const ABOUT_ADDRESS = new Set(['INVALID_URL', 'OUT_OF_SCOPE', 'WRONG_PROJECT', 'AMBIGUOUS_ORIGIN', 'MANUAL_ONLY', 'EXCLUDED_PATH', 'ACTION_NOT_ALLOWED', 'AUTHORIZATION_REQUIRED']);

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  if (ms <= 0 || signal.aborted) return done();
  const end = () => {
    clearTimeout(t);
    signal.removeEventListener('abort', end);
    done();
  };
  const t = setTimeout(end, ms);
  signal.addEventListener('abort', end);
});

const EXPECTED = 'The page answers without an error, and its redirects arrive';
/** One observation per opened page, so that a later run can say that a problem is gone. */
function observationOf(p: SitePage, walk: SiteWalk, n: number, evidence: ItemContext['evidence'], role: string): RawObservation | undefined {
  if (p.checkedAt === undefined || p.failure === 'sign-in' || p.failure === 'refused' || p.status === 'excluded') return undefined;
  const failed = p.status === 'inaccessible';
  const from = p.from.map((f) => `${readAddress(walk.pages[f.page]?.url ?? f.page)?.template ?? 'a page'} ("${f.text || 'no text'}")`);
  return {
    id: `site-${n}`, ...evidence,
    // A redirect that does not arrive may be a link to a partner site: that is for a person to judge.
    basis: p.failure === 'redirect' || p.failure === 'left-scope' ? 'heuristic' : 'observed',
    component: areaOf(p.url), rule: 'page-reachable', failureCondition: 'The page cannot be reached', title: 'A link or redirect does not reach a page',
    build: 'not stated', url: p.url, viewport: walk.viewport ?? { width: 0, height: 0 }, userState: role ? `run as test role ${role}` : 'sign-in state not checked',
    expected: EXPECTED,
    actual: failed ? `${p.reason} ${from.length ? `Linked from ${from.join(', ')}.` : 'It was given by the owner or by the sitemap.'}` : 'It opened.',
    steps: ['Open the page'], attempts: 1, failures: failed ? 1 : 0,
    audience: { label: 'visitors', reach: 'unknown' },
    severity: { level: p.critical ? 'high' : 'medium', rationale: 'Visitors who follow it do not get a page' },
    impact: { blocksCriticalPath: p.critical === true, accessibilityBarrier: false },
    confidence: 'high', acceptanceTest: 'The page opens in a repeated run', observedAt: p.checkedAt, evidence: [],
  };
}

function coverageItem(r: CoverageRow): CoverageItem {
  const { counts } = r;
  const text = `${r.route}: ${STATUSES.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`).join(', ')}. ${r.reasons.slice(0, 3).map((x) => x.reason).join(' ')}`.trim();
  return { area: 'route', name: r.example, outcome: counts.covered ? 'tested' : counts.excluded || counts.inaccessible ? 'blocked' : 'not-run', reason: text };
}

export function siteMap(d: SiteMapDeps): Capability<WalkSettings> {
  const now = d.now ?? Date.now;
  const nameOf = (o: { roleId?: string }) => o.roleId ?? '';

  const judge = async ({ run, tabId }: ItemContext, url: string): Promise<Judgement> => {
    const v = await d.authorize({ run, tabId, action: 'navigate', url, dryRun: true });
    // A full counter ends the walk at the next page, not here.
    if (!v.ok && v.code !== 'LIMIT_REACHED') {
      if (!ABOUT_ADDRESS.has(v.code)) throw scopeError(v);
      return v;
    }
    return (await d.domainAllowed(url)) ? { ok: true } : { ok: false, code: 'POLICY_BLOCKED', reason: 'Your domain settings do not allow this site.' };
  };

  return {
    id: 'site_map',
    description: 'Finds the pages of a site from its start pages, its sitemap and its visible links, and shows what was opened and what was not.',
    actions: ['observe', 'navigate'],
    availability: async () => ({ ok: true }),
    parseSettings: parseSiteMapSettings,
    itemMs: (s) => (s.changed.length ? Math.min(s.maxPages, s.changed.length * s.perKind) : s.maxPages) * PAGE_MS,
    plan: (s) => ({
      steps: [
        s.changed.length ? `Opens the changed routes of the last map again (${s.changed.join(', ')}), and new pages they link to.` : 'Opens the start pages, then pages from the site’s own sitemap and from links that a visitor can see or unfold.',
        `Opens at most ${s.maxPages} pages in the chosen tab, one after the other, at most ${s.maxDepth} links away and usually ${s.perKind} of one route. The limits of the project apply as well.`,
        ...(s.critical.length ? [`Critical routes first: ${s.critical.join(', ')}.`] : []),
        'Asks the site with a small request where a link leads, before opening it. A link that leaves the site is not opened.',
        'Leaves out sign-out, deletion and similar links, files and excluded pages. Presses nothing and sends no form, so tabs, menus and dialogs are listed, not opened.',
      ],
      localDrafts: ['The map: addresses, link texts, routes and the reason for each page that was not opened', 'Findings, with private data removed'],
      externalWrites: [],
    }),
    oneItem: true,
    runItem: async (item, settings, ctx) => {
      const { run, tabId, signal, owner } = ctx;
      const mine: MapOwner = owner;
      let walk = await d.maps.load(run.planId);
      if (!walk && settings.changed.length) {
        const before = (await d.maps.latest(mine, run.planId)).find((m) => m.roleId === mine.roleId);
        if (!before) throw new AgentError('INVALID_STATE', 'There is no finished map of this site and role yet. Run it without changed routes first.', false);
        walk = rerun(before.walk, settings.changed);
      }
      // The guard allowed what loaded, a redirect included. Reading does not pass the controller, so it is asked here.
      const mayRead = async () => {
        const may = await d.authorize({ run, tabId, action: 'observe' });
        if (!may.ok) throw scopeError(may);
      };
      walk = await walkSite(walk ?? newWalk(), item.urls ?? [item.url], settings, {
        judge: (url) => judge(ctx, url),
        probe: async (url) => {
          const at = readAddress(await d.tabUrl(tabId));
          if (!at || new URL(at.url).origin !== new URL(url).origin || !(await d.authorize({ run, tabId, action: 'observe' })).ok) return { kind: 'unavailable' };
          return d.page.probe(tabId, url);
        },
        open: async (url) => {
          // Opening the same address with a fragment loads nothing.
          const again = url.includes('#') && (await d.tabUrl(tabId)) === url;
          const failed = errorOfResult(await d.execute(again ? { type: 'reload', tabId } : { type: 'navigate', tabId, url }, run));
          if (failed) throw failed;
          await mayRead();
          const answer = await d.pageStatus(tabId);
          if (answer.kind === 'error_page') throw new AgentError('NAVIGATION_FAILED', 'The browser could not load it.', true);
          if (answer.kind === 'no_access') throw new AgentError('PERMISSION_REQUIRED', 'Allow the extension to read this site, then resume.');
          return answer.status === undefined ? {} : { status: answer.status };
        },
        read: async () => {
          const facts = await d.page.read(tabId);
          await mayRead();
          if (readAddress(await d.tabUrl(tabId))?.id !== readAddress(facts.url)?.id) throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'The page moved on while it was read.', true);
          return facts;
        },
        sitemap: (origin) => sitemapAddresses(origin, async (url) => ((await judge(ctx, url)).ok ? d.page.fetchText(url) : undefined)),
        save: async (w) => {
          await d.maps.save(run.planId, mine, w, now());
          ctx.progress();
        },
        now, sleep: d.sleep ?? pause,
      }, signal);

      const role = nameOf(mine);
      const view = coverageView({ role, walk }, settings);
      const raw = Object.values(walk.pages).flatMap((p, i) => observationOf(p, walk, i, ctx.evidence, role) ?? []);
      return { ...keep(raw), coverage: view.rows.map(coverageItem) };
    },
    report: {
      notCovered: [
        { area: 'journey', name: 'Tabs, menus, dialogs and forms', reason: 'A site map presses nothing. It lists them on each page.' },
        { area: 'journey', name: 'The content of the pages', reason: 'A site map only finds pages. Use the smoke check or the audit on them.' },
      ],
    },
    mapOf: async (planId, settings, owner) => {
      const walk = await d.maps.load(planId);
      if (!walk) return undefined;
      const others: RoleWalk[] = (await d.maps.latest(owner, planId)).filter((m) => m.roleId !== owner.roleId).map((m) => ({ role: nameOf(m), walk: m.walk }));
      return coverageView({ role: nameOf(owner), walk }, settings, others);
    },
    forget: (planId) => d.maps.forget(planId),
  };
}

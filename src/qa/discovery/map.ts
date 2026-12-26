/** The coverage map (#348): what became of every known page, counted by route and test role. Pure. */
import { matchesRoute } from './address';
import type { Failure, PageStatus, SitePage, SiteWalk, WalkSettings } from './walk';

export const STATUSES = ['covered', 'sampled', 'excluded', 'inaccessible', 'untested'] as const;
export type CoverageStatus = PageStatus | 'untested';
export type Counts = Record<CoverageStatus, number>;

export interface CoverageRow {
  route: string;
  /** The test role; empty for a run without one. */
  role: string;
  counts: Counts;
  /** Why pages were not opened or could not be, most frequent first. */
  reasons: { status: CoverageStatus; reason: string; pages: number }[];
  /** A page of this route, to look at. */
  example: string;
  /** Languages of its pages. */
  locales: string[];
  /** Different page structures among the opened pages. */
  layouts: number;
  /** Tabs, menus, dialogs and closed sections seen on its pages. None was opened. */
  states: string[];
}

export interface ProblemPage {
  url: string;
  failure: Failure;
  reason: string;
  /** Pages that link to it, with the words of the link. */
  from: { page: string; text: string }[];
}

export interface CoverageView {
  rows: CoverageRow[];
  totals: Counts;
  /** Pages this run opened. */
  opened: number;
  done: boolean;
  stopped?: string;
  problems: ProblemPage[];
  /** The routes that had to be opened, and what became of each. */
  critical: { route: string; status: CoverageStatus | 'not found'; reason?: string }[];
  /** Named for a rerun, but on no page of the map. */
  unknownChanged: string[];
  external: { site: string; pages: number }[];
  notKept: number;
}

/** A walk with the role it was done as. */
export interface RoleWalk {
  role: string;
  walk: SiteWalk;
}

const zero = (): Counts => ({ covered: 0, sampled: 0, excluded: 0, inaccessible: 0, untested: 0 });

/** What a page counts as, and why. */
export function outcomeOf(p: SitePage, walk: SiteWalk, maxDepth: number): { status: CoverageStatus; reason?: string } {
  if (p.status) return { status: p.status, ...(p.reason !== undefined && { reason: p.reason }) };
  if (!walk.done) return { status: 'untested', reason: 'Not opened yet.' };
  if (p.depth > maxDepth) return { status: 'untested', reason: `More than ${maxDepth} links away from the start pages.` };
  return { status: 'untested', reason: walk.stopped ?? 'Not opened.' };
}

function rowsOf({ role, walk }: RoleWalk, maxDepth: number): CoverageRow[] {
  const byRoute = new Map<string, SitePage[]>();
  for (const p of Object.values(walk.pages)) byRoute.set(p.template, [...(byRoute.get(p.template) ?? []), p]);
  return [...byRoute].map(([route, pages]) => {
    const counts = zero();
    const reasons = new Map<string, CoverageRow['reasons'][number]>();
    for (const p of pages) {
      const { status, reason } = outcomeOf(p, walk, maxDepth);
      counts[status]++;
      if (reason === undefined) continue;
      const known = reasons.get(`${status} ${reason}`);
      if (known) known.pages++;
      else reasons.set(`${status} ${reason}`, { status, reason, pages: 1 });
    }
    return {
      route, role, counts, reasons: [...reasons.values()].sort((a, b) => b.pages - a.pages),
      example: (pages.find((p) => p.status === 'covered') ?? pages[0]!).url,
      locales: [...new Set(pages.flatMap((p) => p.locale ?? p.lang ?? []))].sort(),
      layouts: new Set(pages.flatMap((p) => p.layout ?? [])).size,
      states: [...new Set(pages.flatMap((p) => (p.states ?? []).map((s) => `${s.kind}: ${s.name}`)))].sort(),
    };
  }).sort((a, b) => (a.route < b.route ? -1 : 1));
}

/** The map of one run, with the last maps of the other roles beside it so that a route one role never saw stands out. */
export function coverageView(own: RoleWalk, settings: WalkSettings, others: readonly RoleWalk[] = []): CoverageView {
  const { walk } = own;
  const pages = Object.values(walk.pages);
  const rows = rowsOf(own, settings.maxDepth);
  const totals = zero();
  for (const r of rows) for (const s of STATUSES) totals[s] += r.counts[s];
  const urlOf = (id: string) => walk.pages[id]?.url ?? id;
  return {
    rows: [...rows, ...others.flatMap((o) => rowsOf(o, Infinity))],
    totals, opened: walk.opened, done: walk.done === true, ...(walk.stopped !== undefined && { stopped: walk.stopped }),
    problems: pages.flatMap((p) => (p.failure ? [{ url: p.url, failure: p.failure, reason: p.reason ?? '', from: p.from.map((f) => ({ page: urlOf(f.page), text: f.text })) }] : [])),
    critical: settings.critical.map((route) => {
      const found = pages.filter((p) => matchesRoute(p, route)).map((p) => outcomeOf(p, walk, settings.maxDepth));
      if (!found.length) return { route, status: 'not found' };
      // One page that was not opened is what the owner has to know.
      const worst = found.find((f) => f.status !== 'covered') ?? found[0]!;
      return { route, ...worst };
    }),
    unknownChanged: settings.changed.filter((c) => !pages.some((p) => matchesRoute(p, c))),
    external: Object.entries(walk.external).map(([site, n]) => ({ site, pages: n })).sort((a, b) => b.pages - a.pages),
    notKept: walk.notKept,
  };
}

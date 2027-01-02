/**
 * Marketing recommendations from reviewed ICP results (#361).
 *
 * Only groups leave this module. Contacts are counted, never listed, and a
 * group smaller than the threshold is not shown, also not by subtraction.
 * Recommendations are hypotheses to test: they are written by rules, name the
 * findings they rest on and mark everything else as an assumption. Nothing is
 * sent, uploaded or bought.
 */
import { AgentError } from '../shared/types/results';

export const DIMENSIONS = ['role', 'industry', 'companySize', 'region', 'needs'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Fit = 'strong' | 'possible' | 'none';
export type ExclusionReason = 'opted_out' | 'no_lawful_basis' | 'duplicate' | 'outdated' | 'not_reviewed';

/** One reviewed result for one contact and project. Names and contact details do not belong here. */
export interface FitRecord {
  /** Opaque; used to count people once. Never part of any output. */
  contactId: string;
  projectId: string;
  ruleVersion: string;
  /** Day the source was read (`YYYY-MM-DD`). */
  sourceDate: string;
  fit?: Fit;
  role?: string;
  industry?: string;
  companySize?: string;
  region?: string;
  needs?: string[];
  excluded?: ExclusionReason;
}

/** A reviewer's correction. It replaces the value for that contact and project. */
export interface Correction {
  contactId: string;
  projectId: string;
  field: 'fit' | Exclude<Dimension, 'needs'>;
  value: string;
}

export interface MarketingProject {
  id: string;
  name: string;
  /** What is offered, in the owner's words. */
  offer: string;
  /** The page a visitor lands on. */
  landingPage?: string;
  ruleVersion?: string;
}

export interface MarketingOptions {
  /** Smallest group shown (default 10, never below 5). */
  minCohort?: number;
  /** Fewest contacts for any recommendation (default 30). */
  minSample?: number;
  /** Older sources count as stale (default 180 days). */
  staleDays?: number;
  /** Current day, `YYYY-MM-DD`. */
  today: string;
}

export type Confidence = 'low' | 'medium' | 'high';

export interface Finding {
  id: string;
  projectId: string;
  dimension: Dimension;
  value: string;
  /** Contacts in the group whose fit is known. */
  sample: number;
  /** Share with a strong fit, in steps of 5 percent, and the same share for everyone. */
  strongShare: number;
  overallShare: number;
  /** Lower end of the 95 % interval of `strongShare`. */
  lowerBound: number;
  confidence: Confidence;
  sourceMonths: { from: string; to: string };
  /** The group fits another project about as well. */
  contestedBy: string[];
  /** Its share of new contacts changed between the older and the newer half. */
  changing: boolean;
}

export interface Distribution {
  dimension: Dimension;
  groups: { value: string; count: number }[];
  /** Memberships in withheld groups. A contact can have multiple needs. */
  hidden?: number;
  /** Share without a value, in percent, when both non-empty groups meet the minimum. */
  unknownRate?: number;
}

export interface ProjectReport {
  projectId: string;
  name: string;
  status: 'ready' | 'insufficient_data';
  /** Why there is no recommendation. */
  reason?: string;
  ruleVersion: string;
  sample: number;
  /** Exclusion groups large enough to show. */
  excluded: { reason: ExclusionReason; count: number }[];
  corrected?: number;
  unknownFitRate?: number;
  staleRate?: number;
  sourceMonths?: { from: string; to: string };
  distributions: Distribution[];
  findings: Finding[];
  /** Contacts that are a strong fit for this project and another one. */
  overlap: { projectId: string; count?: number }[];
}

export interface MarketingReport {
  minCohort: number;
  minSample: number;
  createdOn: string;
  projects: ProjectReport[];
}

/** One statement of a proposal: resting on findings, or an assumption nobody has tested. */
export interface Statement {
  text: string;
  basis: string[] | 'assumption';
}

export interface Opportunity {
  rank: number;
  projectId: string;
  findingId: string;
  rationale: string;
  message: Statement;
  channel: Statement;
  landingPage: Statement;
  callToAction: Statement;
  metric: string;
  comparison: string;
  falsifiedIf: string;
  cautions: string[];
}

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);
const disclose = (count: number, min: number) => count === 0 || count >= min;
const discloseRate = (count: number, total: number, min: number) => disclose(count, min) && disclose(total - count, min);
const step5 = (share: number) => Math.round(share * 20) * 5;
const month = (d: string) => d.slice(0, 7);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** E-mail, web address, handle or phone number: such a value is treated as missing. */
const PERSONAL = /[^\s@]+@[^\s@]+|https?:|www\.|(?:^|\s)@\w|(?:\+|\b)\d[\d\s().-]{6,}\d/i;
function label(v: string | undefined): string | undefined {
  const s = v?.normalize('NFKC').replace(/[\p{C}\s]+/gu, ' ').trim();
  return s && s.length <= 60 && !PERSONAL.test(s) ? s : undefined;
}

function wilson(k: number, n: number): { low: number; high: number } {
  if (!n) return { low: 0, high: 1 };
  const z = 1.96;
  const p = k / n;
  const mid = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const d = 1 + (z * z) / n;
  return { low: (mid - half) / d, high: (mid + half) / d };
}

const valuesOf = (r: FitRecord, d: Dimension): string[] => {
  const raw = d === 'needs' ? (r.needs ?? []) : [r[d]];
  return [...new Map(raw.flatMap((v) => { const l = label(v); return l ? [[l.toLowerCase(), l] as const] : []; })).values()];
};

function applyCorrections(records: readonly FitRecord[], corrections: readonly Correction[]): { records: FitRecord[]; touched: Set<string> } {
  const by = new Map<string, Correction[]>();
  for (const c of corrections) {
    if (c.field === 'fit' && !['strong', 'possible', 'none'].includes(c.value)) throw new AgentError('INVALID_ACTION', 'A corrected fit is strong, possible or none.', false);
    const k = `${c.contactId}\n${c.projectId}`;
    by.set(k, [...(by.get(k) ?? []), c]);
  }
  const touched = new Set<string>();
  const out = records.map((r) => {
    const k = `${r.contactId}\n${r.projectId}`;
    const mine = by.get(k);
    if (!mine) return r;
    touched.add(k);
    return Object.assign({ ...r }, Object.fromEntries(mine.map((c) => [c.field, c.value]))) as FitRecord;
  });
  return { records: out, touched };
}

/** The newest record per contact for one project and rule version. */
function latest(records: readonly FitRecord[], projectId: string, ruleVersion: string): FitRecord[] {
  const by = new Map<string, FitRecord>();
  for (const r of records) {
    if (r.projectId !== projectId || r.ruleVersion !== ruleVersion) continue;
    const old = by.get(r.contactId);
    if (!old || r.sourceDate >= old.sourceDate) by.set(r.contactId, r);
  }
  return [...by.values()];
}

/** Groups by value (spelling variants in case only are one). */
function groupBy(records: readonly FitRecord[], d: Dimension): Map<string, { value: string; members: FitRecord[] }> {
  const out = new Map<string, { value: string; members: FitRecord[] }>();
  for (const r of records) for (const v of valuesOf(r, d)) {
    const k = v.toLowerCase();
    const g = out.get(k) ?? { value: v, members: [] };
    g.members.push(r);
    out.set(k, g);
  }
  return out;
}

/** Hides small groups, and one more when the hidden rest would itself be small enough to work out. */
function distribution(records: readonly FitRecord[], d: Dimension, min: number): Distribution {
  const groups = [...groupBy(records, d).values()].map((g) => ({ value: g.value, count: g.members.length })).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
  const shown = groups.filter((g) => g.count >= min);
  let hidden = groups.slice(shown.length).reduce((n, g) => n + g.count, 0);
  const unknown = records.filter((r) => !valuesOf(r, d).length).length;
  // With the full sample visible, suppress a visible group if it would let the
  // reader infer a tiny hidden or unknown group by subtraction.
  const showUnknown = discloseRate(unknown, records.length, min);
  if ((!disclose(hidden, min) || !showUnknown) && shown.length) hidden += shown.pop()!.count;
  return {
    dimension: d, groups: shown,
    ...(showUnknown && disclose(hidden, min) && { hidden }),
    ...(showUnknown && { unknownRate: pct(unknown, records.length) }),
  };
}

const months = (records: readonly FitRecord[]) => {
  const all = records.map((r) => r.sourceDate).sort();
  return { from: month(all[0]!), to: month(all[all.length - 1]!) };
};

const strong = (records: readonly FitRecord[]) => records.filter((r) => r.fit === 'strong').length;
const known = (records: readonly FitRecord[]) => records.filter((r) => r.fit);

/** Whether the group's share of contacts differs between the older and newer half beyond chance. */
function isChanging(all: readonly FitRecord[], members: readonly FitRecord[]): boolean {
  const dates = all.map((r) => r.sourceDate).sort();
  const split = dates[Math.floor(dates.length / 2)]!;
  const old = all.filter((r) => r.sourceDate < split).length;
  const oldMembers = members.filter((r) => r.sourceDate < split).length;
  if (old < 10 || all.length - old < 10) return false;
  const a = wilson(oldMembers, old);
  const b = wilson(members.length - oldMembers, all.length - old);
  return a.high < b.low || b.high < a.low;
}

/**
 * The report for one rule version. Every number is a count or share of a
 * group; it is also the only input a model may get (see `modelInput`).
 */
export function buildMarketingReport(input: { records: readonly FitRecord[]; projects: readonly MarketingProject[]; ruleVersion: string; corrections?: readonly Correction[] }, options: MarketingOptions): MarketingReport {
  const minCohort = Math.max(5, Math.floor(options.minCohort ?? 10));
  const minSample = Math.max(minCohort, Math.floor(options.minSample ?? 30));
  if (!DAY.test(options.today) || input.records.some((r) => !DAY.test(r.sourceDate))) throw new AgentError('INVALID_ACTION', 'Dates must be written as YYYY-MM-DD.', false);
  const staleBefore = new Date(Date.parse(options.today) - (options.staleDays ?? 180) * 86_400_000).toISOString().slice(0, 10);
  const { records, touched } = applyCorrections(input.records, input.corrections ?? []);
  const shown = (n: number) => (disclose(n, minCohort) ? { count: n } : {});

  const eligible = new Map(input.projects.map((p) => [p.id, latest(records, p.id, p.ruleVersion ?? input.ruleVersion)] as const));
  const active = new Map([...eligible].map(([id, rs]) => [id, rs.filter((r) => !r.excluded)] as const));
  const groupCache = new Map([...active].map(([id, rs]) => {
    const judged = known(rs);
    return [id, new Map(DIMENSIONS.map((dimension) => [dimension, groupBy(judged, dimension)]))] as const;
  }));
  const strongIds = new Map([...active].map(([id, rs]) => [id, new Set(rs.filter((r) => r.fit === 'strong').map((r) => r.contactId))] as const));

  const projects = input.projects.map((p): ProjectReport => {
    const all = active.get(p.id)!;
    const judged = known(all);
    const reasons = new Map<ExclusionReason, number>();
    for (const r of eligible.get(p.id)!) if (r.excluded) reasons.set(r.excluded, (reasons.get(r.excluded) ?? 0) + 1);
    const corrected = all.filter((r) => touched.has(`${r.contactId}\n${p.id}`)).length;
    const unknown = all.length - judged.length;
    const stale = all.filter((r) => r.sourceDate < staleBefore).length;
    const unknownFitRate = pct(unknown, all.length);
    const report: ProjectReport = {
      projectId: p.id, name: p.name, status: 'ready', ruleVersion: p.ruleVersion ?? input.ruleVersion, sample: all.length >= minCohort ? all.length : 0,
      excluded: all.length >= minCohort ? [...reasons].filter(([, count]) => count >= minCohort).map(([reason, count]) => ({ reason, count })) : [],
      ...(corrected >= minCohort && disclose(all.length - corrected, minCohort) && { corrected }),
      ...(all.length >= minCohort && discloseRate(unknown, all.length, minCohort) && { unknownFitRate }),
      ...(all.length >= minCohort && discloseRate(stale, all.length, minCohort) && { staleRate: pct(stale, all.length) }),
      distributions: [], findings: [], overlap: [],
    };
    if (all.length < minCohort) return { ...report, status: 'insufficient_data', reason: `Fewer than ${minCohort} contacts: nothing is shown.` };
    report.sourceMonths = months(all);
    report.distributions = DIMENSIONS.map((d) => distribution(all, d, minCohort));
    report.overlap = input.projects.filter((o) => o.id !== p.id).map((o) => ({ projectId: o.id, ...shown([...strongIds.get(p.id)!].filter((id) => strongIds.get(o.id)!.has(id)).length) }));
    if (judged.length < minSample) return { ...report, status: 'insufficient_data', reason: `${minSample} contacts with reviewed fit are needed for recommendations.` };

    const overall = strong(judged) / judged.length;
    for (const { dimension, groups } of report.distributions) {
      const members = groupCache.get(p.id)!.get(dimension)!;
      for (const g of groups) {
        const m = members.get(g.value.toLowerCase())?.members ?? [];
        if (m.length < minCohort) continue;
        const share = strong(m) / m.length;
        const bounds = wilson(strong(m), m.length);
        const contestedBy = input.projects.filter((o) => {
          if (o.id === p.id) return false;
          const other = groupCache.get(o.id)?.get(dimension)?.get(g.value.toLowerCase())?.members ?? [];
          return other.length >= minCohort && strong(other) / other.length >= bounds.low;
        }).map((o) => o.id);
        const stale = m.filter((r) => r.sourceDate < staleBefore).length / m.length;
        const width = bounds.high - bounds.low;
        report.findings.push({
          id: `${p.id}:${dimension}:${g.value.toLowerCase()}`, projectId: p.id, dimension, value: g.value, sample: m.length, strongShare: step5(share), overallShare: step5(overall), lowerBound: Math.round(bounds.low * 100),
          confidence: width > 0.4 || stale > 0.5 || unknownFitRate > 40 ? 'low' : width > 0.25 || stale > 0.25 || unknownFitRate > 20 ? 'medium' : 'high',
          sourceMonths: months(m), contestedBy, changing: isChanging(all, all.filter((r) => valuesOf(r, dimension).some((v) => v.toLowerCase() === g.value.toLowerCase()))),
        });
      }
    }
    return report;
  });
  return { minCohort, minSample, createdOn: options.today, projects };
}

/** The only text a model may receive: the aggregated report, checked once more for contact details. */
export function modelInput(report: MarketingReport): string {
  const text = JSON.stringify(report);
  const strings: string[] = [];
  JSON.stringify(report, (_k, v: unknown) => (typeof v === 'string' && !/^\d{4}-\d{2}(?:-\d{2})?$/.test(v) && strings.push(v), v));
  if (strings.some((s) => PERSONAL.test(s))) throw new AgentError('POLICY_BLOCKED', 'The report contains something that looks like contact details.', false);
  return text;
}

const NOUN: Record<Dimension, string> = { role: 'role', industry: 'industry', companySize: 'company size', region: 'region', needs: 'need' };

/**
 * Tests to run, best supported first: groups whose strong share is above
 * everyone's even at the low end of the interval. At most `limit` per project.
 */
export function rankOpportunities(report: MarketingReport, projects: readonly MarketingProject[], limit = 3): Opportunity[] {
  const chosen = report.projects.filter((p) => p.status === 'ready').flatMap((r) => r.findings.filter((f) => f.lowerBound > f.overallShare).sort((a, b) => b.lowerBound - a.lowerBound || b.sample - a.sample || (a.id < b.id ? -1 : 1)).slice(0, limit).map((f) => ({ r, f })));
  return chosen.sort((a, b) => b.f.lowerBound - a.f.lowerBound || b.f.sample - a.f.sample || (a.f.id < b.f.id ? -1 : 1)).map(({ r, f }, i) => {
    const project = projects.find((p) => p.id === f.projectId)!;
    // The most common need shown for this project. It describes the project's contacts, not this group.
    const need = f.dimension === 'needs' ? f.value : r.distributions.find((d) => d.dimension === 'needs')?.groups[0]?.value;
    const needFinding = f.dimension === 'needs' ? f : r.findings.find((x) => x.dimension === 'needs' && x.value === need);
    const basis = [f.id, ...(needFinding && needFinding !== f ? [needFinding.id] : [])];
    const who = `${NOUN[f.dimension]} “${f.value}”`;
    const cautions = [
      ...(f.confidence === 'low' ? ['Low confidence: treat as a guess.'] : []),
      ...(f.changing ? ['The share of this group is changing. Check again before spending effort.'] : []),
      ...f.contestedBy.map((id) => `Fits ${projects.find((p) => p.id === id)?.name ?? id} about as well. Decide which project speaks to this group first.`),
      'The contacts were not chosen at random, so the shares describe your list, not the market.',
    ];
    return {
      rank: i + 1, projectId: f.projectId, findingId: f.id,
      rationale: `${f.strongShare} % of ${f.sample} contacts with ${who} are a strong fit for ${project.name}, against ${f.overallShare} % of all. Even the cautious estimate is ${f.lowerBound} %.`,
      message: need ? { text: `Lead with “${need}” and how ${project.offer} answers it.`, basis } : { text: `Lead with ${project.offer} in the words of ${who}.`, basis: 'assumption' },
      channel: { text: `Where you already reach ${who}, one channel at a time.`, basis: 'assumption' },
      landingPage: { text: `${project.landingPage ? 'On the current landing page' : 'On a landing page'}, name ${who} in the first heading${need ? ` and answer “${need}” above the form` : ''}.`, basis: 'assumption' },
      callToAction: { text: 'Offer one short call about their own case.', basis: 'assumption' },
      metric: 'Qualified replies or bookings per 100 visitors or contacts reached.',
      comparison: 'The same channel and effort for four weeks with the current version and four weeks with the new one.',
      falsifiedIf: 'After both periods, with at least 100 reached in each, the new version does no better. Then drop this idea. A better result is a reason to test again, not proof of the cause.',
      cautions,
    };
  });
}

export interface VersionComparison {
  from: string;
  to: string;
  /** People judged under both versions. */
  sample?: number;
  /** Shares in percent. Absent when too few to show. */
  same?: number;
  stricter?: number;
  looser?: number;
}

/** How a new rule version changes the fit of the same people. */
export function compareRuleVersions(records: readonly FitRecord[], projectId: string, from: string, to: string, minCohort = 10): VersionComparison {
  const min = Math.max(5, minCohort);
  const before = new Map(known(latest(records, projectId, from).filter((r) => !r.excluded)).map((r) => [r.contactId, r.fit!]));
  const both = known(latest(records, projectId, to).filter((r) => !r.excluded)).filter((r) => before.has(r.contactId));
  if (both.length < min) return { from, to };
  const order: Record<Fit, number> = { none: 0, possible: 1, strong: 2 };
  const moved = both.map((r) => Math.sign(order[r.fit!] - order[before.get(r.contactId)!]));
  const [same, stricter, looser] = [0, -1, 1].map((n) => moved.filter((m) => m === n).length) as [number, number, number];
  if ([same, stricter, looser].some((count) => !disclose(count, min))) return { from, to, sample: both.length };
  const share = (n: number) => step5(n / both.length);
  return { from, to, sample: both.length, same: share(same), stricter: share(stricter), looser: share(looser) };
}

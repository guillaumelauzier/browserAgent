import { AgentError } from '../shared/types/results';
import type { QaRun } from '../qa/report/run';
import type { ProjectProfile } from '../projects/types';
import { evaluateFit, ruleVersionOf, screenEvidence, type FitCriterion, type FitStatus } from './fitRules';
import { identityKeys } from './identity';
import {
  buildMarketingReport, compareRuleVersions, rankOpportunities,
  type Fit, type FitRecord, type MarketingProject, type MarketingReport, type Opportunity, type VersionComparison,
} from './marketing';
import { evidenceOf, type ProjectAttribute } from './projectIcp';
import type { CrmState } from './store';

const MAX_COHORT = 1_000;
const DAY_MS = 86_400_000;
const QA_AGE_MS = 90 * DAY_MS;
const FIT: Partial<Record<FitStatus, Fit>> = { match: 'strong', weak: 'none' };
const DIMENSION_BY_ATTRIBUTE = { role: 'role', industry: 'industry', companySize: 'companySize', location: 'region', needs: 'needs' } as const;

const FRICTION: Record<string, { label: string; retest: string }> = {
  'a11y-label-field': { label: 'A form field lacked a usable label.', retest: 'Label form controls and verify their names before testing the call to action.' },
  'a11y-name-control': { label: 'A control lacked an accessible name.', retest: 'Name the control and check that its purpose is clear before testing revised copy.' },
  'a11y-error-text': { label: 'A form error lacked usable text.', retest: 'Use an inline error that tells the visitor how to correct the input.' },
  'a11y-keyboard-reachable': { label: 'A control could not be reached with the keyboard.', retest: 'Verify the full path by keyboard before measuring form completion.' },
  'visual-hit-target': { label: 'A page control was covered.', retest: 'Retest that the primary control stays reachable at the same viewport.' },
  'visual-clipped': { label: 'Content was clipped.', retest: 'Retest the offer and its call to action at the same viewport before comparing versions.' },
  'visual-overflow': { label: 'The page overflowed horizontally.', retest: 'Retest the primary content and form without horizontal scrolling.' },
};

export interface ConversionFinding {
  runId: string;
  fingerprint: string;
  label: string;
  retest: string;
  state: 'confirmed' | 'intermittent';
  observedOn: string;
}

export interface MarketingView {
  report: MarketingReport;
  opportunities: Opportunity[];
  friction: Record<string, ConversionFinding[]>;
  comparisons: Record<string, VersionComparison[]>;
}

interface OwnedQa {
  run: QaRun;
  projectKey: string;
}
export interface MarketingQaPort {
  profiles(): Promise<ProjectProfile[]>;
  latestOwnedRun(projectId: string): Promise<OwnedQa | undefined>;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Link through the exact current ICP version. An ambiguous match supplies no QA scope. */
async function conversionFindings(
  qa: MarketingQaPort, profiles: readonly ProjectProfile[], project: MarketingProject, now: number,
): Promise<ConversionFinding[]> {
  const links = profiles.filter((p) => p.active && p.config.icp.some(({ id, version }) => id === project.id && version === project.ruleVersion));
  if (links.length !== 1) return [];
  const owned = await qa.latestOwnedRun(links[0]!.id);
  if (!owned || owned.run.facts.status !== 'completed') return [];
  const { run, projectKey } = owned;
  const ended = run.facts.endedAt;
  if (ended === undefined || ended > now || now - ended > QA_AGE_MS) return [];
  return run.snapshot.defects.flatMap((f): ConversionFinding[] => {
    const copy = Object.hasOwn(FRICTION, f.rule) ? FRICTION[f.rule] : undefined;
    if (!copy || f.projectKey !== projectKey || (f.state !== 'confirmed' && f.state !== 'intermittent')) return [];
    if (!f.occurrences.some((o) => o.runId === run.facts.id && o.projectKey === projectKey &&
        o.basis === 'observed' && o.failures > 0 && o.observedAt <= now && now - o.observedAt <= QA_AGE_MS)) return [];
    return [{ runId: run.facts.id, fingerprint: f.fingerprint, ...copy, state: f.state, observedOn: day(ended) }];
  }).slice(0, 3);
}

export async function buildCrmMarketingView(state: CrmState, now: number, minCohort: number, qa?: MarketingQaPort): Promise<MarketingView> {
  if (!Number.isSafeInteger(minCohort) || minCohort < 5 || minCohort > MAX_COHORT) {
    throw new AgentError('INVALID_ACTION', 'Use a minimum cohort from 5 to 1000 contacts.', false);
  }
  const { taxonomy } = state.config;
  const rules = taxonomy.version === 2 ? taxonomy.projects ?? [] : [];
  const projects: MarketingProject[] = rules.map((p) => ({
    id: p.id, name: p.label, offer: 'your offer', ruleVersion: ruleVersionOf(p),
  }));
  const categories = new Map<string, FitCriterion<ProjectAttribute>>();
  for (const project of rules) for (const rule of project.include) {
    if (!Object.hasOwn(DIMENSION_BY_ATTRIBUTE, rule.attribute)) continue;
    categories.set(JSON.stringify([rule.attribute, rule.match]), { attribute: rule.attribute, match: rule.match });
  }
  const allCategories = { include: [...categories.values()] };
  const captures = new Map(state.captures.filter((c) => c.expiresAt > now).map((c) => [c.contactId, c]));
  const reviews = new Map(state.assessments.map((r) => [`${r.contactId}\n${r.projectId}`, r]));
  const aliasCounts = new Map<string, number>();
  for (const item of state.queue) for (const key of identityKeys(item.crmId, item.profileUrl)) aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1);
  const records: FitRecord[] = [];
  const compared: FitRecord[] = [];
  const cutoff = day(now - state.config.retention.days * DAY_MS);
  for (const item of state.queue) {
    const capture = captures.get(item.id);
    const duplicate = identityKeys(item.crmId, item.profileUrl).some((key) => (aliasCounts.get(key) ?? 0) > 1);
    const contactEvidence = screenEvidence(evidenceOf(state.inputs[item.id], capture?.fields));
    // Bucket labels are the configured criteria that matched, never values from contact fields.
    const labels = new Map<string, Set<string>>();
    if (!duplicate && item.status !== 'skipped' && item.status !== 'unavailable') {
      for (const reason of evaluateFit(allCategories, contactEvidence).reasons) {
        if (reason.code !== 'CRITERION_MATCHED' || !reason.attribute || !reason.rule) continue;
        const dimension = DIMENSION_BY_ATTRIBUTE[reason.attribute as keyof typeof DIMENSION_BY_ATTRIBUTE];
        const value = reason.rule.startsWith('contains "') ? reason.rule.slice(10, -1) : reason.rule.slice(3);
        if (!dimension || !value) continue;
        if (!labels.has(dimension)) labels.set(dimension, new Set());
        labels.get(dimension)!.add(value);
      }
    }
    const only = (key: string) => labels.get(key)?.size === 1 ? [...labels.get(key)!][0] : undefined;
    for (const project of rules) {
      const review = reviews.get(`${item.id}\n${project.id}`);
      const reviewedOn = review && day(review.reviewedAt);
      const sourceDate = capture?.provenance.capturedOn ?? item.verifiedOn ?? reviewedOn ?? day(item.updatedAt);
      const base = { contactId: item.id, projectId: project.id, ruleVersion: ruleVersionOf(project), sourceDate };
      const excluded = duplicate ? 'duplicate' : item.status === 'skipped' ? 'opted_out'
        : sourceDate < cutoff ? 'outdated'
        : item.status === 'unavailable' || (item.status !== 'reviewed' && !capture && !review) ? 'not_reviewed' : undefined;
      if (excluded) {
        records.push({ ...base, excluded });
        continue;
      }
      const evaluated = evaluateFit(project, contactEvidence);
      const stale = review && review.ruleVersion !== base.ruleVersion;
      const fit = stale ? undefined : FIT[review?.status ?? evaluated.status];
      const role = only('role'), industry = only('industry'), companySize = only('companySize'), region = only('region');
      const needs = [...(labels.get('needs') ?? [])];
      records.push({ ...base, ...(fit && { fit }), ...(role && { role }), ...(industry && { industry }),
        ...(companySize && { companySize }), ...(region && { region }), ...(needs.length && { needs }) });
      // These are paired comparisons of a prior owner decision with the current rule result.
      // An old approval is never treated as approval under the new version.
      if (stale && review && FIT[review.status] && FIT[evaluated.status] && reviewedOn! >= cutoff) {
        compared.push({ ...base, ruleVersion: review.ruleVersion, fit: FIT[review.status]! }, { ...base, fit: FIT[evaluated.status]! });
      }
    }
  }

  const report = buildMarketingReport({ records, projects, ruleVersion: '', corrections: [] }, { today: day(now), minCohort });
  const opportunities = rankOpportunities(report, projects);
  const profiles = qa ? await qa.profiles() : [];
  const friction: MarketingView['friction'] = {};
  const comparisons: MarketingView['comparisons'] = {};
  for (const project of projects) {
    if (qa) friction[project.id] = await conversionFindings(qa, profiles, project, now);
    const version = project.ruleVersion!;
    const prior = new Set(compared.filter((record) => record.projectId === project.id && record.ruleVersion !== version).map((record) => record.ruleVersion));
    comparisons[project.id] = [...prior].map((from) => compareRuleVersions(compared, project.id, from, version, minCohort)).filter((change) => change.sample !== undefined);
  }
  return { report, opportunities, friction, comparisons };
}

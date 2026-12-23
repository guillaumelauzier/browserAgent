/**
 * Per-project ideal customer profiles (#339) next to the ICP segments of #74.
 *
 * Three things stay apart: the audience a project's pages serve
 * (`PageAudience`, a description that is never scored), one contact's fit to
 * the project (`ContactFit`) and a job's fit to an applicant (jobPreferences.ts).
 *
 * Segments saved earlier are read as they are: `segmentContact` still decides
 * them, and their result is only shown in the same shape as a project's.
 */
import { rationale, segmentContact, validateTaxonomy, type IcpSegment, type IcpSubject, type IcpTaxonomy, type SegmentResult, type TaxonomyProblem } from './icp';
import { evaluateFit, fitRuleProblems, FIT_STATUSES, ruleVersionOf, screenEvidence, unknownKeys, versionOnce, type FitEvidence, type FitReason, type FitResult, type FitRules, type FitStatus } from './fitRules';
import { rowHash } from './plan';
import { describeRefusal, refuseForFit } from './sensitive';
import type { ContactFields } from './types';

/** What a project criterion may look at. No contact value (email, phone, link, name) is on the list. */
export const PROJECT_ATTRIBUTES = ['role', 'company', 'location', 'industry', 'companySize', 'investmentFocus', 'companyStage', 'needs', 'languages', 'decisionContext', 'objections', 'goals'] as const;
export type ProjectAttribute = (typeof PROJECT_ATTRIBUTES)[number];

/** ICP inputs of one contact, as read from the mapped columns. */
export type ContactInputs = Partial<Record<ProjectAttribute, string>>;

const AUDIENCE_FIELDS = ['roles', 'industries', 'needs', 'goals', 'objections', 'languages', 'decisionContexts'] as const;

/** Who a project's pages are for, in the owner's words. Says nothing about any contact. */
export type PageAudience = Partial<Record<(typeof AUDIENCE_FIELDS)[number], string[]>>;

export interface ProjectIcp extends FitRules<ProjectAttribute> {
  id: string;
  label: string;
  audience?: PageAudience;
}

export interface ReviewedAssessment {
  contactId: string;
  projectId: string;
  status: FitStatus;
  reviewedAt: number;
  /** Rules in force when the owner decided. */
  ruleVersion: string;
}

export interface ContactFit extends FitResult<ProjectAttribute> {
  kind: 'contact_fit';
  projectId: string;
  label: string;
  /** Who decided `status`. */
  decidedBy: 'rules' | 'owner';
  /** What the rules say, also when the owner decided otherwise. */
  ruleStatus: FitStatus;
}

/** Projects this version can read. Settings of a later version keep their segments; their projects are not guessed at. */
const projectsOf = (t: IcpTaxonomy): ProjectIcp[] => (t.version === 2 && Array.isArray(t.projects) ? t.projects : []);

/** The audience a project's pages serve, as the owner described it. Takes no contact. */
export const pageAudience = (p: ProjectIcp): PageAudience => p.audience ?? {};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function projectProblems(p: unknown, i: number): TaxonomyProblem[] {
  if (!isRecord(p)) return [{ segmentId: `project #${i + 1}`, message: 'Each project must be an object.' }];
  const out = unknownKeys(p, ['id', 'label', 'include', 'exclude', 'thresholds', 'audience']);
  const refuse = (text: string) => {
    const r = refuseForFit(text);
    if (r) out.push(describeRefusal(r));
  };
  if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(p.id)) out.push('Project id must be letters, digits, - or _.');
  else refuse(p.id.replace(/[-_]/g, ' '));
  if (typeof p.label !== 'string' || !p.label.trim() || p.label.length > 80) out.push('Label must be 1–80 characters.');
  else refuse(p.label);
  out.push(...fitRuleProblems(p, PROJECT_ATTRIBUTES));
  // Turning people away for the language they speak stands in for national origin; asking for a language does not.
  if (Array.isArray(p.exclude) && p.exclude.some((c) => isRecord(c) && c.attribute === 'languages')) out.push('A language can be included, not excluded (it stands in for national origin).');
  if (p.audience !== undefined && !isRecord(p.audience)) out.push('"audience" must be an object.');
  else if (p.audience) {
    out.push(...unknownKeys(p.audience, AUDIENCE_FIELDS));
    for (const list of Object.values(p.audience)) {
      if (!Array.isArray(list) || list.length > 100 || list.some((x) => typeof x !== 'string' || !x.trim() || x.length > 200)) out.push('Each audience field must be a list of texts of 1–200 characters.');
      else list.forEach((x: string) => refuse(x));
    }
  }
  return out.map((message) => ({ segmentId: typeof p.id === 'string' && p.id ? p.id.slice(0, 64) : `project #${i + 1}`, message }));
}

/**
 * Validates the whole ICP settings JSON. `stored` holds the settings already
 * saved: a segment that is still exactly as stored keeps the check it was
 * saved under, a new or edited one also goes through the wider list.
 */
export function validateIcpSettings(input: unknown, stored?: IcpTaxonomy): TaxonomyProblem[] {
  const out = validateTaxonomy(input);
  if (!isRecord(input) || !Array.isArray(input.segments)) return out;
  const { version, segments, projects } = input;
  if (version !== undefined && version !== 2) return [...out, { segmentId: '', message: 'Unknown ICP settings version. Use "version": 2, or leave it out for segments only.' }];
  if (!out.length) {
    const kept = new Set((stored?.segments ?? []).map((s) => JSON.stringify(s)));
    for (const s of segments as IcpTaxonomy['segments']) {
      if (kept.has(JSON.stringify(s))) continue;
      for (const text of [s.id.replace(/[-_]/g, ' '), s.label, ...s.criteria.flatMap((c) => ('anyOf' in c.match ? c.match.anyOf : []))]) {
        const r = refuseForFit(text);
        if (r) out.push({ segmentId: s.id, message: describeRefusal(r) });
      }
    }
  }
  if (projects === undefined) return out;
  if (version !== 2) out.push({ segmentId: '', message: 'Projects need "version": 2.' });
  if (!Array.isArray(projects) || projects.length > 50) return [...out, { segmentId: '', message: '"projects" must be a list of at most 50 projects.' }];
  out.push(...projects.flatMap(projectProblems));
  // Tags and project worksheets go by label, reviews by id: both must name one thing.
  const seen = new Set<string>();
  for (const x of [...segments, ...projects] as unknown[]) {
    if (!isRecord(x)) continue;
    for (const key of ['id', 'label'] as const) {
      const name = `${key}:${String(x[key]).trim().toLowerCase()}`;
      if (seen.has(name) && projects.includes(x)) out.push({ segmentId: String(x.id).slice(0, 64), message: `Duplicate ${key}: segments and projects need different names.` });
      seen.add(name);
    }
  }
  return out;
}

/** The segment subject of #74: a captured value replaces the sheet's. */
export const subjectOf = (inputs: ContactInputs | undefined, captured?: ContactFields): ContactInputs => ({
  ...inputs,
  ...(captured?.role && { role: captured.role }),
  ...(captured?.company && { company: captured.company }),
  ...(captured?.location && { location: captured.location }),
});

/** Evidence for projects: sheet and captured values side by side, so a disagreement shows. */
export function evidenceOf(inputs: ContactInputs | undefined, captured?: ContactFields, professional?: string): FitEvidence<ProjectAttribute>[] {
  const out: FitEvidence<ProjectAttribute>[] = [];
  for (const attribute of PROJECT_ATTRIBUTES) if (inputs?.[attribute]) out.push({ ref: `sheet:${attribute}`, attribute, value: inputs[attribute] });
  for (const attribute of ['role', 'company', 'location'] as const) if (captured?.[attribute]) out.push({ ref: `capture:${attribute}`, attribute, value: captured[attribute] });
  if (professional) out.push({ ref: 'profile:sections', attribute: 'role', value: professional, narrative: true });
  return out;
}

const SEGMENT_STATUS = { match: 'match', no_match: 'weak', unknown: 'unknown' } as const;
const SEGMENT_REASON = { matched: 'CRITERION_MATCHED', not_matched: 'CRITERION_NOT_MATCHED', unknown: 'EVIDENCE_MISSING' } as const;

const segmentVersion = (s: IcpSegment): string => versionOnce(s, () => `segment-${rowHash([JSON.stringify(s)])}`);

/** An earlier segment's own result in the shape of a project fit. Nothing is evaluated again. */
function fitOfSegment(r: SegmentResult, ruleVersion: string): Omit<ContactFit, 'decidedBy' | 'ruleStatus'> {
  const reasons = r.evidence.map((e): FitReason<ProjectAttribute> => ({ code: SEGMENT_REASON[e.result], attribute: e.attribute, ...(e.rule && { rule: e.rule }), refs: e.result === 'unknown' ? [] : [`contact:${e.attribute}`] }));
  const known = r.evidence.filter((e) => e.result !== 'unknown').length;
  return { kind: 'contact_fit', projectId: r.segmentId, label: r.label, status: SEGMENT_STATUS[r.status], score: r.confidence, coverage: Math.round((known / (r.evidence.length || 1)) * 100) / 100, reasons, ruleVersion };
}

/** An owner's decision stands until the owner changes it; rules edited since are pointed out, not applied. */
function withReview(fit: Omit<ContactFit, 'decidedBy' | 'ruleStatus'>, review: ReviewedAssessment | undefined): ContactFit {
  if (!review) return { ...fit, decidedBy: 'rules', ruleStatus: fit.status };
  const reasons: FitReason<ProjectAttribute>[] = [{ code: 'OWNER_REVIEWED', refs: [] }];
  if (review.ruleVersion !== fit.ruleVersion) reasons.push({ code: 'RULES_CHANGED_SINCE_REVIEW', refs: [] });
  return { ...fit, status: review.status, decidedBy: 'owner', ruleStatus: fit.status, reasons: [...reasons, ...fit.reasons] };
}

export interface ContactAssessment {
  fits: ContactFit[];
  /** Labels of every match, segments first. */
  tags: string[];
  /** Text for the rationale column. */
  rationale: string;
  /** Whether there is more to say than "no fit" (a match, a conflict or missing data). */
  notable: boolean;
}

/** Assesses one contact against every segment and project. `subject` is what the segments look at. */
export function assessContact(t: IcpTaxonomy, subject: IcpSubject, evidence: readonly FitEvidence<ProjectAttribute>[], reviews: readonly ReviewedAssessment[] = []): ContactAssessment {
  const review = (id: string) => reviews.find((r) => r.projectId === id);
  const { results } = segmentContact(t, subject);
  const projects = projectsOf(t);
  const usable = projects.length ? screenEvidence(evidence) : [];
  const fits = [
    ...results.map((r, i) => withReview(fitOfSegment(r, segmentVersion(t.segments[i]!)), review(r.segmentId))),
    ...projects.map((p) => withReview({ kind: 'contact_fit', projectId: p.id, label: p.label, ...evaluateFit(p, usable) }, review(p.id))),
  ];
  // Segments the owner has not reviewed keep the wording of #74 word for word.
  const plain = results.filter((_, i) => fits[i]!.decidedBy === 'rules');
  const rest = fits.filter((f, i) => (i >= results.length || f.decidedBy === 'owner') && f.status !== 'weak');
  const lines = [...(plain.some((r) => r.status !== 'no_match') || !rest.length ? [rationale(plain)] : []), ...rest.map(describeFit)];
  return {
    fits,
    tags: fits.filter((f) => f.status === 'match').map((f) => f.label),
    rationale: lines.join('; ').slice(0, 1_000),
    notable: fits.some((f) => f.status !== 'weak'),
  };
}

const ATTRIBUTE_LABEL: Record<ProjectAttribute, string> = {
  role: 'role', company: 'company', location: 'location', industry: 'industry', companySize: 'company size', investmentFocus: 'investment focus',
  companyStage: 'company stage', needs: 'needs', languages: 'languages', decisionContext: 'decision context', objections: 'objections', goals: 'goals',
};

/** One readable line per fit: the owner's rules and attribute names, never a value read from the contact. */
export function describeFit(f: ContactFit): string {
  if (f.decidedBy === 'owner') return `${f.label}: ${f.status} — reviewed by owner${f.ruleStatus === f.status ? '' : `, rules say ${f.ruleStatus}`}${f.reasons.some((r) => r.code === 'RULES_CHANGED_SINCE_REVIEW') ? ', rules changed since' : ''}`;
  const names = (...codes: FitReason['code'][]) => f.reasons.filter((r) => codes.includes(r.code)).map((r) => [r.attribute ? ATTRIBUTE_LABEL[r.attribute] : '', r.rule].filter(Boolean).join(' '));
  const part = (title: string, xs: string[]) => (xs.length ? ` — ${title} ${[...new Set(xs)].join(', ')}` : '');
  return `${f.label}: ${f.status} (${Math.round(f.score * 100)}%)${part('excluded by', names('EXCLUSION_MATCHED'))}${part('sources disagree on', names('EVIDENCE_DISAGREES'))}${part('matched', names('CRITERION_MATCHED'))}${part('not matched', names('CRITERION_NOT_MATCHED'))}${part('missing', names('EVIDENCE_MISSING'))}${part('not usable', names('EVIDENCE_REFUSED'))}${part('exclusion not checked', names('EXCLUSION_NOT_CHECKED'))}`;
}

/** The rule version a review of `projectId` is recorded under, or undefined when there is no such segment or project. */
export function currentRuleVersion(t: IcpTaxonomy, projectId: string): string | undefined {
  const s = t.segments.find((x) => x.id === projectId);
  if (s) return segmentVersion(s);
  const p = projectsOf(t).find((x) => x.id === projectId);
  return p && ruleVersionOf(p);
}

export const isFitStatus = (v: unknown): v is FitStatus => FIT_STATUSES.includes(v as FitStatus);

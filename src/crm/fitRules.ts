/**
 * Deterministic fit rules (#339), shared by a contact's fit to a project
 * (projectIcp.ts) and a job's fit to the applicant's preferences
 * (jobPreferences.ts). No model, no network, no clock.
 *
 * Missing evidence never counts against anyone: a criterion without evidence
 * could still go either way, so a result is only `match` when what is known is
 * enough, only `weak` when even the best case would not be, and `unknown` in
 * between. `conflict` needs evidence: an exclusion that matched, or two
 * sources that disagree on a single-valued attribute.
 */
import { keywordHit, parseCompanySize, type IcpMatcher } from './icp';
import { rowHash } from './plan';
import { describeRefusal, refuseForFit, usableEvidence } from './sensitive';

/** Raised whenever the evaluation below changes meaning; part of every `ruleVersion`. */
export const FIT_ENGINE_VERSION = 1;

export type FitStatus = 'match' | 'weak' | 'conflict' | 'unknown';
export const FIT_STATUSES: readonly FitStatus[] = ['match', 'weak', 'conflict', 'unknown'];

export interface FitCriterion<A extends string = string> {
  attribute: A;
  match: IcpMatcher;
  /** Relative weight in (0, 10], default 1. Not used by exclusions. */
  weight?: number;
}

export interface FitRules<A extends string = string> {
  include: FitCriterion<A>[];
  /** One hit is a conflict, whatever else matches. */
  exclude?: FitCriterion<A>[];
  thresholds?: {
    /** Share of the weight that must match, in (0, 1]. Default 1: every criterion. */
    match?: number;
    /** Abstain (`unknown`) while less than this share of the weight has evidence, 0..1. Default 0. */
    minCoverage?: number;
  };
}

export interface FitEvidence<A extends string = string> {
  /** Where the value comes from (`sheet:role`). Results carry this reference, never the value. */
  ref: string;
  attribute: A;
  value: string;
  /** Free text that can support a criterion but whose silence says nothing (a profile's sections). */
  narrative?: boolean;
}

declare const screened: unique symbol;
/** Evidence that went through {@link screenEvidence}; the evaluator accepts nothing else. */
export type ScreenedEvidence<A extends string = string> = readonly (FitEvidence<A> & { refused: boolean; [screened]: true })[];

/** Drops sensitive traits, stand-ins for them and contact values. A value with nothing left is refused: it counts as missing. */
export const screenEvidence = <A extends string>(evidence: readonly FitEvidence<A>[]): ScreenedEvidence<A> =>
  evidence.filter((e) => e.value.trim()).map((e) => {
    const { text, refused } = usableEvidence(e.value, { size: e.attribute === 'companySize' });
    return { ...e, value: text, refused } as ScreenedEvidence<A>[number];
  });

export type FitReasonCode =
  | 'CRITERION_MATCHED'
  | 'CRITERION_NOT_MATCHED'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_REFUSED'
  | 'EVIDENCE_DISAGREES'
  | 'EXCLUSION_MATCHED'
  | 'EXCLUSION_NOT_CHECKED'
  | 'LOW_COVERAGE'
  | 'OWNER_REVIEWED'
  | 'RULES_CHANGED_SINCE_REVIEW';

export interface FitReason<A extends string = string> {
  code: FitReasonCode;
  attribute?: A;
  /** The owner's own keyword or range that matched. */
  rule?: string;
  /** Evidence references. */
  refs: string[];
}

export interface FitResult<A extends string = string> {
  status: FitStatus;
  /** Matched weight / total weight, 0..1. */
  score: number;
  /** Weight with usable evidence / total weight, 0..1. */
  coverage: number;
  reasons: FitReason<A>[];
  ruleVersion: string;
}

/** Attributes with one true value at a time: two sources that differ contradict each other. */
const SINGLE_VALUED: ReadonlySet<string> = new Set(['role', 'company', 'location', 'companySize', 'companyStage']);

const round = (n: number) => Math.round(n * 100) / 100;
const EPS = 1e-9;

const versions = new WeakMap<object, string>();
/** Hashes a rules object once, not once per contact. Saved rules are replaced as a whole, never edited in place. */
export function versionOnce(rules: object, make: () => string): string {
  const known = versions.get(rules) ?? make();
  versions.set(rules, known);
  return known;
}

/** Engine version plus a hash of the rules, so any edit gives a new version. */
export const ruleVersionOf = (r: FitRules): string => versionOnce(r, () => `${FIT_ENGINE_VERSION}-${rowHash([JSON.stringify([r.include, r.exclude ?? [], r.thresholds ?? {}])])}`);

type Hit = { ref: string; rule?: string; narrative?: boolean };
interface Checked { result: 'matched' | 'not_matched' | 'missing' | 'refused' | 'disagrees'; rule?: string; refs: string[] }

function check(c: FitCriterion, evidence: ScreenedEvidence): Checked {
  const hits: Hit[] = [];
  const misses: Hit[] = [];
  const refused: string[] = [];
  for (const e of evidence) {
    if (e.attribute !== c.attribute) continue;
    if (!e.value) {
      refused.push(e.ref);
      continue;
    }
    let rule: string | undefined;
    if ('anyOf' in c.match) {
      const k = keywordHit(e.value, c.match.anyOf);
      if (k) rule = `contains "${k}"`;
    } else {
      const n = parseCompanySize(e.value);
      if (n === undefined) continue;
      const { min, max } = c.match.range;
      if ((min === undefined || n >= min) && (max === undefined || n <= max)) rule = `in ${min ?? 0}–${max ?? '∞'}`;
    }
    (rule ? hits : misses).push({ ref: e.ref, rule, narrative: e.narrative });
  }
  const refs = (xs: Hit[]) => xs.map((x) => x.ref);
  const against = misses.filter((m) => !m.narrative);
  if (SINGLE_VALUED.has(c.attribute) && hits.some((h) => !h.narrative) && against.length) return { result: 'disagrees', refs: refs([...hits, ...against]) };
  if (hits.length) return { result: 'matched', rule: hits[0]!.rule, refs: refs(hits) };
  if (against.length) return { result: 'not_matched', refs: refs(against) };
  return refused.length ? { result: 'refused', refs: refused } : { result: 'missing', refs: [] };
}

const REASON = { matched: 'CRITERION_MATCHED', not_matched: 'CRITERION_NOT_MATCHED', missing: 'EVIDENCE_MISSING', refused: 'EVIDENCE_REFUSED', disagrees: 'EVIDENCE_DISAGREES' } as const;

/** Evaluates validated rules over screened evidence. */
export function evaluateFit<A extends string>(rules: FitRules<A>, evidence: ScreenedEvidence<A>): FitResult<A> {
  const reasons: FitReason<A>[] = [];
  let conflict = false;
  for (const c of rules.exclude ?? []) {
    const r = check(c, evidence);
    // For an exclusion a disagreement is a hit too: one source rules the contact out.
    if (r.result === 'matched' || r.result === 'disagrees') {
      conflict = true;
      reasons.push({ code: 'EXCLUSION_MATCHED', attribute: c.attribute, ...(r.rule && { rule: r.rule }), refs: r.refs });
    } else if (r.result !== 'not_matched') reasons.push({ code: 'EXCLUSION_NOT_CHECKED', attribute: c.attribute, refs: r.refs });
  }
  let total = 0;
  let matched = 0;
  let known = 0;
  for (const c of rules.include) {
    const w = c.weight ?? 1;
    const r = check(c, evidence);
    total += w;
    if (r.result === 'matched') matched += w;
    if (r.result !== 'missing' && r.result !== 'refused') known += w;
    if (r.result === 'disagrees') conflict = true;
    reasons.push({ code: REASON[r.result], attribute: c.attribute, ...(r.rule && { rule: r.rule }), refs: r.refs });
  }
  const score = total ? matched / total : 0;
  const coverage = total ? known / total : 0;
  const best = total ? (matched + total - known) / total : 1;
  const need = rules.thresholds?.match ?? 1;
  let status: FitStatus;
  if (conflict) status = 'conflict';
  else if (coverage + EPS < (rules.thresholds?.minCoverage ?? 0)) {
    status = 'unknown';
    reasons.push({ code: 'LOW_COVERAGE', refs: [] });
  } else status = score + EPS >= need ? 'match' : best + EPS >= need ? 'unknown' : 'weak';
  return { status, score: round(score), coverage: round(coverage), reasons, ruleVersion: ruleVersionOf(rules) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const inRange = (v: unknown, min: number, max: number) => typeof v === 'number' && v >= min && v <= max;

/** Keys outside `allowed` are refused, so a field nobody evaluates (`"age"`) cannot sit in the rules unnoticed. */
export function unknownKeys(v: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(v).filter((k) => !allowed.includes(k)).map((k) => `Unknown field "${k.slice(0, 40)}".`);
}

function criterionProblems(c: unknown, attributes: readonly string[]): string[] {
  if (!isRecord(c)) return ['Each criterion must be an object.'];
  const out = unknownKeys(c, ['attribute', 'match', 'weight']);
  if (typeof c.attribute !== 'string' || !attributes.includes(c.attribute)) out.push(`Unknown attribute "${String(c.attribute)}".`);
  if (c.weight !== undefined && !(typeof c.weight === 'number' && c.weight > 0 && c.weight <= 10)) out.push('Weight must be in (0, 10].');
  const m = c.match;
  if (!isRecord(m) || Object.keys(m).length !== 1 || !(Array.isArray(m.anyOf) || isRecord(m.range))) return [...out, 'A criterion needs "match" with "anyOf" (keywords) or "range".'];
  if (Array.isArray(m.anyOf)) {
    if (!m.anyOf.length || m.anyOf.length > 100 || m.anyOf.some((k) => typeof k !== 'string' || !/[\p{L}\p{N}]/u.test(k) || k.length > 80)) return [...out, 'Keywords must be 1–80 characters, at most 100 per criterion.'];
    for (const k of m.anyOf as string[]) {
      const r = refuseForFit(k);
      if (r) out.push(describeRefusal(r));
    }
    return out;
  }
  const { min, max } = m.range as { min?: unknown; max?: unknown };
  if ([min, max].some((x) => x !== undefined && !(typeof x === 'number' && Number.isFinite(x)))) out.push('Range min and max must be numbers.');
  else if (min === undefined && max === undefined) out.push('A range needs min or max.');
  else if (typeof min === 'number' && typeof max === 'number' && min > max) out.push('Range min is above max.');
  if (c.attribute !== 'companySize') out.push('Ranges apply to company size only.');
  return [...out, ...unknownKeys(m.range as Record<string, unknown>, ['min', 'max'])];
}

/** Problems in the rules part of untrusted JSON. Never throws. */
export function fitRuleProblems(r: Record<string, unknown>, attributes: readonly string[]): string[] {
  const out: string[] = [];
  if (!Array.isArray(r.include) || !r.include.length || r.include.length > 50) out.push('"include" needs 1–50 criteria.');
  else out.push(...r.include.flatMap((c: unknown) => criterionProblems(c, attributes)));
  if (r.exclude !== undefined) {
    if (!Array.isArray(r.exclude) || r.exclude.length > 50) out.push('"exclude" must be a list of at most 50 criteria.');
    else out.push(...r.exclude.flatMap((c: unknown) => criterionProblems(c, attributes)));
  }
  const t = r.thresholds;
  if (t === undefined) return out;
  if (!isRecord(t)) return [...out, '"thresholds" must be an object.'];
  out.push(...unknownKeys(t, ['match', 'minCoverage']));
  if (t.match !== undefined && !(inRange(t.match, 0, 1) && t.match !== 0)) out.push('thresholds.match must be in (0, 1].');
  if (t.minCoverage !== undefined && !inRange(t.minCoverage, 0, 1)) out.push('thresholds.minCoverage must be between 0 and 1.');
  return out;
}

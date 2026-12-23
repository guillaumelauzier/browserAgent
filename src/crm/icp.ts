/**
 * Owner-defined ICP taxonomy and explainable segmentation (#74).
 *
 * Segments are built only from professional criteria (role, industry,
 * seniority, company size, geography, investment focus) over values the
 * owner already holds. Every label carries its evidence (which attribute and
 * rule matched) and a confidence; missing data yields an explicit `unknown`,
 * never a guess. Criteria about sensitive traits are refused by
 * `validateTaxonomy` and nothing here infers them.
 */

import type { ProjectIcp } from './projectIcp';

export const ICP_DIMENSIONS = ['role', 'industry', 'seniority', 'companySize', 'geography', 'investmentFocus'] as const;
export type IcpDimension = (typeof ICP_DIMENSIONS)[number];

/** Contact attributes a criterion may look at. */
export const ICP_ATTRIBUTES = ['role', 'company', 'location', 'industry', 'companySize', 'investmentFocus'] as const;
export type IcpAttribute = (typeof ICP_ATTRIBUTES)[number];

export type IcpMatcher = { anyOf: string[] } | { range: { min?: number; max?: number } };

export interface IcpCriterion {
  dimension: IcpDimension;
  attribute: IcpAttribute;
  match: IcpMatcher;
  /** Relative weight in the confidence (default 1). */
  weight?: number;
}

export interface IcpSegment {
  id: string;
  label: string;
  criteria: IcpCriterion[];
  /** Criteria that must match (default: all). */
  minMatches?: number;
}

export interface IcpTaxonomy {
  /** Absent on settings saved before per-project ICPs (#339): segments only. */
  version?: 2;
  segments: IcpSegment[];
  /** Per-project ICPs, evaluated by projectIcp.ts. Only read when `version` is 2. */
  projects?: ProjectIcp[];
}

export type IcpSubject = Partial<Record<IcpAttribute, string>>;

export interface IcpEvidence {
  dimension: IcpDimension;
  attribute: IcpAttribute;
  result: 'matched' | 'not_matched' | 'unknown';
  /** The rule that matched (keyword or range), when it matched. */
  rule?: string;
}

export interface SegmentResult {
  segmentId: string;
  label: string;
  status: 'match' | 'no_match' | 'unknown';
  /** Matched weight / total weight, 0..1, rounded to 2 decimals. */
  confidence: number;
  evidence: IcpEvidence[];
}

export interface Segmentation {
  /** Labels of matching segments (multi-label). */
  tags: string[];
  /** Segments that could match but lack data. */
  unknown: string[];
  results: SegmentResult[];
  rationale: string;
}

/**
 * Terms that would make a criterion about a protected or sensitive trait
 * (age, gender, ethnicity, religion, health, sexual orientation, political or
 * union affiliation, family status, nationality). Matched as whole words.
 * Deliberately specific: industry or geography words that merely overlap a
 * trait (for example "healthcare", "United Arab Emirates") stay allowed.
 */
export const SENSITIVE_TERMS = [
  'age', 'aged', 'elderly', 'senior citizen', 'retiree', 'birth', 'birthday', 'date of birth', 'years old', 'millennial', 'millennials', 'boomer', 'boomers', 'gen z', 'gen x',
  'gender', 'sex', 'male', 'female', 'woman', 'women', 'transgender', 'nonbinary', 'non-binary',
  'ethnicity', 'ethnic', 'race', 'racial', 'caucasian',
  'religion', 'religious', 'christian', 'muslim', 'jewish', 'hindu', 'buddhist', 'sikh', 'catholic', 'atheist',
  'disability', 'disabled', 'illness', 'pregnant', 'pregnancy', 'diagnosis', 'mental health', 'health status', 'medical condition',
  'sexual orientation', 'sexuality', 'gay', 'lesbian', 'bisexual', 'queer', 'lgbt', 'lgbtq', 'heterosexual', 'homosexual',
  'political', 'politics', 'democrat', 'republican', 'left-wing', 'right-wing', 'union member', 'trade union',
  'marital', 'married', 'divorced', 'family status',
  'nationality', 'citizenship', 'immigrant', 'immigration status', 'genetic', 'biometric',
] as const;

const SENSITIVE_RE = new RegExp(`(^|[^\\p{L}\\p{N}])(${SENSITIVE_TERMS.map((t) => t.replace(/[-\s]/g, '[-\\s]?')).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu');

export function mentionsSensitiveTrait(text: string): string | undefined {
  return text.normalize('NFKC').match(SENSITIVE_RE)?.[2]?.toLowerCase();
}

export interface TaxonomyProblem {
  segmentId: string;
  message: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOptionalNumber = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v));

/**
 * Runtime shape check (#76, P5): the taxonomy arrives as JSON the owner typed
 * in the panel, so its TypeScript type cannot be trusted. Returns problems
 * instead of throwing on a missing array or a wrong type.
 */
function shapeProblems(t: unknown): TaxonomyProblem[] {
  if (!isRecord(t) || !Array.isArray(t.segments)) return [{ segmentId: '', message: 'The ICP segments must be an object with a "segments" list.' }];
  const out: TaxonomyProblem[] = [];
  t.segments.forEach((s: unknown, i) => {
    if (!isRecord(s)) {
      out.push({ segmentId: `#${i + 1}`, message: 'Each segment must be an object.' });
      return;
    }
    const id = typeof s.id === 'string' && s.id ? s.id : `#${i + 1}`;
    if (typeof s.id !== 'string') out.push({ segmentId: id, message: 'Segment id must be text.' });
    if (typeof s.label !== 'string') out.push({ segmentId: id, message: 'Segment label must be text.' });
    if (s.minMatches !== undefined && typeof s.minMatches !== 'number') out.push({ segmentId: id, message: 'minMatches must be a number.' });
    if (!Array.isArray(s.criteria)) {
      out.push({ segmentId: id, message: 'A segment needs a "criteria" list.' });
      return;
    }
    for (const c of s.criteria as unknown[]) {
      if (!isRecord(c)) {
        out.push({ segmentId: id, message: 'Each criterion must be an object.' });
        continue;
      }
      if (c.weight !== undefined && typeof c.weight !== 'number') out.push({ segmentId: id, message: 'Weight must be a number.' });
      const m = c.match;
      if (isRecord(m) && Array.isArray(m.anyOf)) {
        if (m.anyOf.some((k) => typeof k !== 'string')) out.push({ segmentId: id, message: 'Keywords must be text.' });
      } else if (isRecord(m) && isRecord(m.range)) {
        if (!isOptionalNumber(m.range.min) || !isOptionalNumber(m.range.max)) out.push({ segmentId: id, message: 'Range min and max must be numbers.' });
      } else out.push({ segmentId: id, message: 'A criterion needs "match" with "anyOf" (keywords) or "range".' });
    }
  });
  return out;
}

/** Rejects malformed taxonomies and any criterion or label about a sensitive trait. */
export function validateTaxonomy(input: unknown): TaxonomyProblem[] {
  const shape = shapeProblems(input);
  if (shape.length) return shape;
  const t = input as IcpTaxonomy;
  const out: TaxonomyProblem[] = [];
  const ids = new Set<string>();
  if (t.segments.length > 100) out.push({ segmentId: '', message: 'At most 100 segments.' });
  for (const s of t.segments) {
    const id = s.id || '(no id)';
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(s.id)) out.push({ segmentId: id, message: 'Segment id must be letters, digits, - or _.' });
    if (ids.has(s.id)) out.push({ segmentId: id, message: 'Duplicate segment id.' });
    ids.add(s.id);
    if (!s.label.trim() || s.label.length > 80) out.push({ segmentId: id, message: 'Label must be 1–80 characters.' });
    const term = mentionsSensitiveTrait(`${s.id.replace(/[-_]/g, ' ')} ${s.label}`);
    if (term) out.push({ segmentId: id, message: `Segments may not target sensitive traits ("${term}").` });
    if (!s.criteria.length) out.push({ segmentId: id, message: 'A segment needs at least one criterion.' });
    if (s.minMatches !== undefined && (!Number.isInteger(s.minMatches) || s.minMatches < 1 || s.minMatches > s.criteria.length)) out.push({ segmentId: id, message: 'minMatches must be between 1 and the number of criteria.' });
    for (const c of s.criteria) {
      if (!ICP_DIMENSIONS.includes(c.dimension)) out.push({ segmentId: id, message: `Unknown dimension "${String(c.dimension)}".` });
      if (!ICP_ATTRIBUTES.includes(c.attribute)) out.push({ segmentId: id, message: `Unknown attribute "${String(c.attribute)}".` });
      if (c.weight !== undefined && !(c.weight > 0 && c.weight <= 10)) out.push({ segmentId: id, message: 'Weight must be in (0, 10].' });
      if ('anyOf' in c.match) {
        if (!c.match.anyOf.length || c.match.anyOf.some((k) => !k.trim() || k.length > 80)) out.push({ segmentId: id, message: 'Keywords must be 1–80 characters.' });
        for (const k of c.match.anyOf) {
          const bad = mentionsSensitiveTrait(k);
          if (bad) out.push({ segmentId: id, message: `Criteria may not target sensitive traits ("${bad}").` });
        }
      } else {
        const { min, max } = c.match.range;
        if (min === undefined && max === undefined) out.push({ segmentId: id, message: 'A range needs min or max.' });
        if (min !== undefined && max !== undefined && min > max) out.push({ segmentId: id, message: 'Range min is above max.' });
        if (c.attribute !== 'companySize') out.push({ segmentId: id, message: 'Ranges apply to company size only.' });
      }
    }
  }
  return out;
}

const fold = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** The first keyword found as whole words, accents and case ignored. */
export function keywordHit(value: string, keywords: readonly string[]): string | undefined {
  const v = ` ${fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return keywords.find((k) => v.includes(` ${fold(k).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `));
}

/** "51-200", "200+", "1,000 employees", "10k" → a representative number (the lower bound). */
export function parseCompanySize(value: string): number | undefined {
  const m = value.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(k)?/i);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) ? n : undefined;
}

function evaluate(c: IcpCriterion, subject: IcpSubject): IcpEvidence {
  const base = { dimension: c.dimension, attribute: c.attribute };
  const value = (subject[c.attribute] ?? '').trim();
  if (!value) return { ...base, result: 'unknown' };
  if ('anyOf' in c.match) {
    const hit = keywordHit(value, c.match.anyOf);
    return hit ? { ...base, result: 'matched', rule: `contains "${hit}"` } : { ...base, result: 'not_matched' };
  }
  const n = parseCompanySize(value);
  if (n === undefined) return { ...base, result: 'unknown' };
  const { min, max } = c.match.range;
  const ok = (min === undefined || n >= min) && (max === undefined || n <= max);
  const rule = `${min ?? 0}–${max ?? '∞'}`;
  return ok ? { ...base, result: 'matched', rule: `in ${rule}` } : { ...base, result: 'not_matched' };
}

/** Segments one contact against a validated taxonomy. Deterministic; no model involved. */
export function segmentContact(taxonomy: IcpTaxonomy, subject: IcpSubject): Segmentation {
  const results: SegmentResult[] = taxonomy.segments.map((s) => {
    const evidence = s.criteria.map((c) => evaluate(c, subject));
    const need = s.minMatches ?? s.criteria.length;
    const weightOf = (i: number) => s.criteria[i]!.weight ?? 1;
    let total = 0;
    let matchedW = 0;
    let matched = 0;
    let unknown = 0;
    evidence.forEach((e, i) => {
      total += weightOf(i);
      if (e.result === 'matched') {
        matched++;
        matchedW += weightOf(i);
      } else if (e.result === 'unknown') unknown++;
    });
    const status: SegmentResult['status'] = matched >= need ? 'match' : matched + unknown >= need ? 'unknown' : 'no_match';
    return { segmentId: s.id, label: s.label, status, confidence: total ? Math.round((matchedW / total) * 100) / 100 : 0, evidence };
  });
  const tags = results.filter((r) => r.status === 'match').map((r) => r.label);
  const unknown = results.filter((r) => r.status === 'unknown').map((r) => r.label);
  return { tags, unknown, results, rationale: rationale(results) };
}

const ATTR_LABEL: Record<IcpAttribute, string> = { role: 'role', company: 'company', location: 'location', industry: 'industry', companySize: 'company size', investmentFocus: 'investment focus' };

/** Short text for the CRM rationale column: which rules matched, per segment. */
export function rationale(results: readonly SegmentResult[]): string {
  const parts = results
    .filter((r) => r.status !== 'no_match')
    .map((r) => {
      const why = r.evidence.filter((e) => e.result === 'matched').map((e) => `${ATTR_LABEL[e.attribute]} ${e.rule}`);
      const missing = r.evidence.filter((e) => e.result === 'unknown').map((e) => ATTR_LABEL[e.attribute]);
      const head = r.status === 'match' ? `${r.label} (${Math.round(r.confidence * 100)}%)` : `${r.label}: unknown`;
      return [head, why.length ? `matched ${why.join(', ')}` : '', missing.length ? `missing ${[...new Set(missing)].join(', ')}` : ''].filter(Boolean).join(' — ');
    });
  return parts.length ? parts.join('; ').slice(0, 1_000) : 'No segment matched';
}

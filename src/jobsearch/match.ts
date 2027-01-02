/**
 * Compares a job with the owner's own facts and preferences (#362).
 * Deterministic, local, no model. "No evidence" means the profile does not
 * mention it, never that the owner lacks it. Work eligibility is not decided.
 */
import { fold, yearly, type Salary } from './locale';
import { employerKey, languagesOf, type JobListing } from './listing';
import type { JobGroup } from './duplicates';

/** What matching reads of a candidate fact. The profile (#342) is turned into this by the Applications page. */
export interface MatchFact {
  id: string;
  kind: 'skill' | 'experience' | 'language' | 'qualification' | 'work_authorization' | 'location';
  value: string;
  /** Other names for the same thing, also in other languages. */
  aliases?: string[];
  /** Significant words of a longer statement. They only suggest a look, never that a requirement is met. */
  keywords?: readonly string[];
  /** The owner confirmed it. Unconfirmed facts never count as evidence. */
  verified: boolean;
  years?: number;
  /** CEFR level of a language, or `native`. */
  level?: string;
}

export interface JobPreferences {
  titles?: string[];
  locations?: string[];
  remote?: ('remote' | 'hybrid' | 'onsite')[];
  minSalary?: { amount: number; currency: string; period: 'year' };
  excludeEmployers?: string[];
  excludeTitles?: string[];
}

export type RequirementStatus = 'met' | 'no_evidence' | 'uncertain';
export interface RequirementResult {
  text: string;
  kind: 'mandatory' | 'preferred' | 'unclear';
  status: RequirementStatus;
  /** IDs of the candidate facts that support it. */
  evidence: string[];
  note?: string;
}

export interface PreferenceResult {
  preference: 'title' | 'location' | 'remote' | 'salary';
  status: 'met' | 'not_met' | 'unknown';
  note: string;
}

export interface JobMatch {
  fit: 'strong' | 'possible' | 'gaps' | 'uncertain';
  score: number;
  requirements: RequirementResult[];
  preferences: PreferenceResult[];
  missing: string[];
  /** What the owner has to settle: eligibility, unknown salary, unread requirements. */
  open: string[];
}

const LANGUAGES: Record<string, string> = { en: 'English', fr: 'French', de: 'German', it: 'Italian', ar: 'Arabic' };
const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const levelOf = (l: string | undefined) => (l && /native|mutter|matern|madre/i.test(fold(l)) ? 6 : l ? LEVELS.indexOf(l.toUpperCase()) + 1 : 0);

const boundary = (term: string) => new RegExp(`(?<![\\p{L}\\p{N}])${fold(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}+#])`, 'u');

interface Term {
  fact: MatchFact;
  re: RegExp;
  keyword?: string;
}

/** Prepares the profile once, so ranking many jobs does not compile the same patterns again. */
export function prepareProfile(facts: readonly MatchFact[]): Term[] {
  return facts.flatMap((fact) => [
    ...[fact.value, ...(fact.aliases ?? [])].filter((t) => fold(t).length > 0).map((t) => ({ fact, re: boundary(t) })),
    ...(fact.verified ? fact.keywords ?? [] : []).map((k) => ({ fact, re: boundary(k), keyword: k })),
  ]);
}

const YEARS = /(\d{1,2})\s*\+?\s*(?:years?|yrs?|jahren?|ans?|annees?|anni)(?![\p{L}])|(\d{1,2})\s*(?:سنوات|سنة)/gu;
const ALTERNATIVE = /\b(?:or|oder|ou|o|bzw)\b|\//;
const NEGATIVE = /\b(?:no|not|without|kein\w*|nicht|ohne|pas|sans|non|senza)\b/;

function checkRequirement(text: string, kind: RequirementResult['kind'], all: readonly Term[]): RequirementResult {
  const flat = fold(text);
  const terms = all.filter((t) => t.keyword === undefined);
  const hits = [...new Set(terms.filter((t) => t.fact.kind !== 'work_authorization' && t.re.test(flat)).map((t) => t.fact))];
  const verified = hits.filter((f) => f.verified);
  const evidence = verified.map((f) => f.id);
  const result = (status: RequirementStatus, note?: string): RequirementResult => ({ text, kind, status, evidence, ...(note && { note }) });
  if (AUTHORIZATION.test(flat)) return result('uncertain', 'Work eligibility is yours to confirm.');
  if (!hits.length) {
    const near = all.filter((t) => t.keyword !== undefined && t.re.test(flat));
    if (!near.length) return result('no_evidence');
    return { ...result('uncertain', `Your facts mention ${[...new Set(near.map((t) => `“${t.keyword}”`))].slice(0, 3).join(', ')}. Check whether that covers it.`), evidence: [...new Set(near.map((t) => t.fact.id))] };
  }
  if (!verified.length) return result('uncertain', 'Only facts you have not confirmed mention this.');
  if (NEGATIVE.test(flat)) return result('uncertain', 'The requirement is phrased with a negation.');
  const durations = [...flat.matchAll(YEARS)].map((hit) => Number(hit.slice(1).find(Boolean)));
  const levels = [...flat.matchAll(/\b([abc][12])\b/g)].map((hit) => hit[1]!);
  if (new Set(durations).size > 1 || new Set(levels).size > 1) {
    return result('uncertain', 'Several durations or levels appear. Check which requirement each one qualifies.');
  }
  if ((durations.length || levels.length) && ALTERNATIVE.test(flat)) {
    return result('uncertain', 'Check which duration or level applies to each alternative.');
  }
  const years = durations[0];
  if (years) {
    const experience = verified.filter((f) => f.kind === 'skill' || f.kind === 'experience');
    // Which one the duration is about matters only when they do not all reach it.
    if (experience.length > 1 && !experience.every((f) => (f.years ?? 0) >= years)) return result('uncertain', 'Check which skill or experience the duration applies to.');
    const own = experience[0]?.years ?? 0;
    if (!own) return result('uncertain', `Asks for ${years} years; your profile states no duration.`);
    if (own < years) return result('no_evidence', `Asks for ${years} years; your profile shows ${own}.`);
  }
  const language = verified.find((f) => f.kind === 'language');
  const wanted = levels[0];
  if (wanted && !language) return result('uncertain', 'No verified language fact establishes the requested level.');
  if (language && wanted) {
    if (!levelOf(language.level)) return result('uncertain', `Asks for ${wanted.toUpperCase()}; your profile states no level.`);
    if (levelOf(language.level) < levelOf(wanted)) return result('no_evidence', `Asks for ${wanted.toUpperCase()}; your profile shows ${language.level}.`);
  }
  // "Python and Kubernetes": one hit does not cover a list of things.
  const parts = flat.split(/,|;|\band\b|\bund\b|\bet\b|\be\b|\+ /).filter((p) => /\p{L}{2}/u.test(p));
  if (parts.length > 1 && !ALTERNATIVE.test(flat) && parts.some((p) => !verified.some((f) => terms.some((t) => t.fact === f && t.re.test(p))))) return result('uncertain', 'Your profile covers part of this.');
  return result('met');
}
const AUTHORIZATION = /\b(?:work (?:permit|authori[sz]ation|visa)|right to work|eligible to work|citizen\w*|sponsor\w*|visa|arbeitsbewilligung|arbeitserlaubnis|permis de (?:travail|sejour)|autorise a travailler|permesso di (?:lavoro|soggiorno)|security clearance)\b|ت[اأإآ]شيرة|كفالة|الاقامة|تصريح عمل/;

function salaryPreference(salary: Salary | undefined, min: NonNullable<JobPreferences['minSalary']>): PreferenceResult {
  const y = yearly(salary);
  const as = (status: PreferenceResult['status'], note: string): PreferenceResult => ({ preference: 'salary', status, note });
  if (!y) return as('unknown', salary ? `Published as “${salary.raw}”: not comparable.` : 'No salary published.');
  if (y.currency !== min.currency) return as('unknown', `Published in ${y.currency}; your minimum is in ${min.currency}.`);
  const top = y.max ?? undefined;
  const note = `${y.currency} ${y.min ?? '?'} to ${y.max ?? '?'} a year${y.assumed ? ' (currency or 12 payments assumed)' : ''}`;
  if ((y.min ?? 0) >= min.amount) return as(y.assumed ? 'unknown' : 'met', note);
  if (top === undefined) return as('unknown', note);
  if (top < min.amount) return as(y.assumed ? 'unknown' : 'not_met', note);
  return as('unknown', `${note}: your minimum lies inside the range.`);
}

function preferencesOf(l: JobListing, p: JobPreferences): PreferenceResult[] {
  const out: PreferenceResult[] = [];
  const any = (wanted: readonly string[], text: string) => wanted.find((w) => boundary(w).test(fold(text)));
  if (p.titles?.length) {
    const hit = any(p.titles, l.title);
    out.push({ preference: 'title', status: hit ? 'met' : 'not_met', note: hit ? `Title contains “${hit}”.` : `Title is “${l.title}”.` });
  }
  if (p.locations?.length) {
    const text = [l.location.raw, l.location.country].filter(Boolean).join(', ');
    const hit = any(p.locations, text);
    out.push({ preference: 'location', status: hit ? 'met' : text ? (l.remote === 'remote' ? 'unknown' : 'not_met') : 'unknown', note: text || 'No location published.' });
  }
  if (p.remote?.length) out.push({ preference: 'remote', status: l.remote === 'unknown' ? 'unknown' : p.remote.includes(l.remote) ? 'met' : 'not_met', note: l.remote === 'unknown' ? 'The listing does not say.' : l.remoteNote ?? l.remote });
  if (p.minSalary) out.push(salaryPreference(l.salary, p.minSalary));
  return out;
}

/** The owner's exclusions: a job that hits one is filtered, with the reason. */
export function exclusion(l: JobListing, p: JobPreferences): string | undefined {
  if (p.excludeEmployers?.some((e) => employerKey(e) === employerKey(l.employer))) return `Employer excluded: ${l.employer}`;
  const title = p.excludeTitles?.find((t) => boundary(t).test(fold(l.title)));
  return title && `Title excluded: “${title}”`;
}

export function matchJob(group: JobGroup, terms: readonly Term[], preferences: JobPreferences): JobMatch {
  const l = group.primary;
  // Entries in two languages repeat the requirements; those of the richest entry are used.
  const requirements = l.requirements.map((r) => checkRequirement(r.text, r.kind, terms));
  for (const language of l.languages) {
    if (l.requirements.some((r) => languagesOf(r.text).some((item) => item.code === language.code))) continue;
    const label = LANGUAGES[language.code];
    if (label) requirements.push(checkRequirement([label, language.level].filter(Boolean).join(' '), 'unclear', terms));
  }
  const covered = fold(l.requirements.map((r) => r.text).join('\n'));
  for (const skill of l.skills) if (!boundary(skill).test(covered)) requirements.push({ ...checkRequirement(skill, 'unclear', terms) });
  const prefs = preferencesOf(l, preferences);
  const must = requirements.filter((r) => r.kind === 'mandatory');
  const count = (list: readonly RequirementResult[], s: RequirementStatus) => list.filter((r) => r.status === s).length;
  const missing = must.filter((r) => r.status === 'no_evidence').map((r) => r.text);
  const open = [
    ...(l.sponsorship === 'unknown' ? ['The listing does not mention visa sponsorship or work permits.'] : l.sponsorship === 'not_offered' ? ['The listing offers no visa sponsorship. Check your own eligibility.'] : []),
    ...must.filter((r) => r.status === 'uncertain').map((r) => `${r.text}: ${r.note ?? 'uncertain'}`),
    ...prefs.filter((p) => p.status === 'unknown').map((p) => `${p.preference}: ${p.note}`),
    ...group.conflicts.map((c) => `The sources disagree on ${c.field}: ${c.values.join(' / ')}`),
  ];
  const share = (list: readonly RequirementResult[]) => (list.length ? (count(list, 'met') + count(list, 'uncertain') * 0.4) / list.length : 0.5);
  const liked = prefs.length ? prefs.reduce((s, p) => s + (p.status === 'met' ? 1 : p.status === 'unknown' ? 0.4 : 0), 0) / prefs.length : 0.5;
  const score = Math.round(100 * (0.6 * share(must.length ? must : requirements) + 0.1 * share(requirements.filter((r) => r.kind === 'preferred')) + 0.3 * liked));
  const fit: JobMatch['fit'] = !requirements.length ? 'uncertain'
    : missing.length ? 'gaps'
      : must.length && count(must, 'met') === must.length && !prefs.some((p) => p.status === 'not_met') ? 'strong'
        : must.length && count(must, 'met') === 0 ? 'uncertain' : 'possible';
  return { fit, score, requirements, preferences: prefs, missing, open };
}

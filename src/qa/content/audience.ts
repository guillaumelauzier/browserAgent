/**
 * The audience a page is reviewed for (#353). This file is the adapter
 * boundary: the versioned ICP (#339) is not merged yet. When it lands, map its
 * records to `AudienceProfile` here; no other module in this folder reads one.
 */
import { STAGES, TOPICS, type AudienceNeed, type AudienceProfile } from './contract';
import type { PageAudience } from '../../crm/projectIcp';

const MAX_NEEDS = 10;
const MAX_WORDS = 30;

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
/** Words to look for or to propose. No digits: a number in proposed copy would be a claim nobody checked. */
const isWord = (v: unknown): v is string => isText(v, 60) && /^\p{L}[\p{L}\s’'-]*$/u.test(v);
const list = (v: unknown, max: number): v is unknown[] => Array.isArray(v) && v.length <= max;

function needProblems(v: unknown, what: string): string[] {
  if (!list(v, MAX_NEEDS)) return [`The ${what}s must be a list of at most ${MAX_NEEDS}.`];
  return v.flatMap((entry) => {
    const n = (entry ?? {}) as Partial<AudienceNeed>;
    if (typeof n !== 'object' || Object.keys(n).some((key) => !['id', 'text', 'topic', 'terms'].includes(key))) return [`A ${what} contains an unsupported field.`];
    if (!isText(n.id, 60) || !isText(n.text, 300) || !TOPICS.includes(n.topic!) || !list(n.terms, MAX_WORDS) || !n.terms.every(isWord)) return [`A ${what} needs an ID, a text, a known topic and a list of plain words.`];
    return n.topic === 'capability' && !n.terms.length ? [`The ${what} about a capability needs the words that would answer it.`] : [];
  });
}

/** What is wrong with a profile; empty when it can be used. */
export function audienceProblems(input: unknown): string[] {
  const a = (input ?? {}) as Partial<AudienceProfile>;
  const problems: string[] = [];
  if (typeof a !== 'object' || Object.keys(a).some((key) => !['id', 'label', 'version', 'locale', 'stage', 'goals', 'objections', 'vocabulary'].includes(key))) return ['The audience contains an unsupported field.'];
  if (!isText(a.id, 60) || !isText(a.label, 120)) problems.push('The audience needs an ID and a name.');
  if (a.version !== undefined && !isText(a.version, 60)) problems.push('The version must be a short text.');
  if (typeof a.locale !== 'string' || !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(a.locale)) problems.push('The locale must be a language tag such as en-GB.');
  if (!STAGES.includes(a.stage!)) problems.push(`The stage must be one of: ${STAGES.join(', ')}.`);
  problems.push(...needProblems(a.goals, 'goal'), ...needProblems(a.objections, 'objection'));
  if (Array.isArray(a.goals) && !a.goals.length) problems.push('The audience needs at least one goal.');
  const v = a.vocabulary;
  if (!v || Object.keys(v).some((key) => !['uses', 'avoids'].includes(key)) || !list(v.uses, MAX_WORDS) || !v.uses.every(isWord) || !list(v.avoids, MAX_WORDS) ||
    !v.avoids.every((w) => isWord(w?.word) && Object.keys(w).every((key) => ['word', 'instead'].includes(key)) && (w.instead === undefined || isWord(w.instead)))) problems.push('The vocabulary must be lists of plain words.');
  return problems;
}

export interface IcpAudienceChoice {
  readonly id: string;
  readonly version: string;
  readonly locale: string;
  readonly stage: AudienceProfile['stage'];
}

export function isIcpAudienceChoice(value: unknown): value is IcpAudienceChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Partial<IcpAudienceChoice>;
  return Object.keys(c).every((key) => ['id', 'version', 'locale', 'stage'].includes(key)) &&
    isText(c.id, 60) && isText(c.version, 60) && typeof c.locale === 'string' &&
    /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(c.locale) && STAGES.includes(c.stage!);
}

/** Map only explicit, usable phrases. Contact scores and CRM rows are never inputs. */
export function audienceFromIcp(choice: IcpAudienceChoice, label: string, value: PageAudience): AudienceProfile | undefined {
  const needs = (texts: string[], kind: string): AudienceNeed[] => [...new Set(texts.map((t) => t.trim()).filter(isWord))]
    .slice(0, MAX_NEEDS)
    .map((text, i) => ({ id: `${kind}-${i + 1}`, text, terms: [text], topic: 'capability' }));
  const goals = needs([...(value.goals ?? []), ...(value.needs ?? [])], 'goal');
  if (!goals.length) return undefined;
  return { ...choice, label, goals, objections: needs(value.objections ?? [], 'objection'), vocabulary: { uses: [], avoids: [] } };
}

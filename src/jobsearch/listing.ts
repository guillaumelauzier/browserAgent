/**
 * One job listing in a common shape (#362). The input is an approved import: a
 * file, text the owner pasted, or an employer page the owner approved. Listing
 * text is untrusted data. It is searched for facts and warnings, never followed.
 */
import { clean, fold, parseDate, parseSalary, type Salary } from './locale';

export type Market = 'europe' | 'switzerland' | 'canada' | 'uae';
export const MARKETS: readonly Market[] = ['europe', 'switzerland', 'canada', 'uae'];

/** How the text reached the extension. */
export type ImportMethod = 'feed' | 'file' | 'pasted' | 'employer_page';

export interface RawListing {
  sourceId: string;
  market: Market;
  /** BCP 47, such as `de-CH`. */
  locale: string;
  method: ImportMethod;
  retrievedAt: string;
  /** Page the listing was read from, when there is one. */
  url?: string;
  fields: Partial<Record<RawField, string>>;
  description?: string;
}
export const RAW_FIELDS = ['jobId', 'requisitionId', 'employer', 'title', 'seniority', 'skills', 'location', 'country', 'remote', 'language', 'salary', 'deadline', 'applyUrl', 'sponsorship', 'relocation'] as const;
export type RawField = (typeof RAW_FIELDS)[number];

export interface Provenance {
  sourceId: string;
  market: Market;
  locale: string;
  method: ImportMethod;
  retrievedAt: string;
  sourceJobId?: string;
  url?: string;
}

export interface Deadline {
  /** `conflict`: the listing names several dates. `unreadable`: it names one this code cannot read. */
  status: 'known' | 'none' | 'conflict' | 'unreadable';
  dates: string[];
  raw?: string;
}

export type Offer = 'offered' | 'not_offered' | 'unknown';

export interface Requirement {
  text: string;
  kind: 'mandatory' | 'preferred' | 'unclear';
}

export type WarningCode = 'payment_request' | 'hidden_instructions' | 'no_employer' | 'no_title' | 'unsafe_link' | 'deadline_conflict' | 'deadline_unreadable' | 'identity_conflict';
export interface ListingWarning {
  code: WarningCode;
  /** The words that triggered it, shortened. */
  evidence: string;
}

export interface JobListing {
  id: string;
  sourceJobId?: string;
  requisitionId?: string;
  employer: string;
  title: string;
  seniority?: string;
  skills: string[];
  location: { raw?: string; country?: string };
  remote: 'remote' | 'hybrid' | 'onsite' | 'unknown';
  remoteNote?: string;
  /** Languages the listing asks for, with a CEFR level when stated. */
  languages: { code: string; level?: string }[];
  salary?: Salary;
  deadline: Deadline;
  applyUrl?: string;
  /** `applyUrl` (or the listing page) without tracking parameters. */
  canonicalUrl?: string;
  /** Read from the listing only. `unknown` means it does not say. */
  sponsorship: Offer;
  relocation: Offer;
  requirements: Requirement[];
  provenance: Provenance;
  warnings: ListingWarning[];
}

const TRACKING = /^(?:utm_.+|gclid|fbclid|msclkid|mc_[ce]id|trk|trackingid|refid|_ga|igshid|yclid)$/i;

/** http(s) only, without credentials, tracking parameters and fragment (except a "#/job/1" route, which names the page). */
export function canonicalUrl(input: string | undefined): string | undefined {
  if (!input) return undefined;
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return undefined;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return undefined;
  const params = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a, x], [b, y]) => (a + x < b + y ? -1 : 1));
  const query = new URLSearchParams(params).toString();
  return `https://${u.host.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}${/^#!?\//.test(u.hash) ? u.hash : ''}`;
}

/** Employer name for comparisons: folded, without legal form. */
export const employerKey = (name: string): string =>
  fold(name).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\b(?:ag|sa|sarl|gmbh|ltd|limited|llc|inc|plc|spa|srl|kg|se|co|corp|corporation|company|fz|fze|dmcc|s a|s p a|s r l)\b/g, ' ').replace(/\s+/g, ' ').trim();

export const requisitionKey = (id: string | undefined): string => (id ? fold(id).replace(/[^\p{L}\p{N}]+/gu, '') : '');

const short = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 120);

/** A request for money, or for bank or card details, from the applicant. */
const PAYMENT = [
  /\b(?:pay|send|transfer)\b[^.\n]{0,40}\b(?:fees?|deposit|money)\b/i,
  /\b(?:registration|processing|application|training|visa|onboarding|equipment)\s+(?:fee|deposit|charge)s?\b/i,
  /\b(?:western union|moneygram|gift cards?|bitcoin|usdt)\b/i,
  /\b(?:bearbeitungsgebuhr|anmeldegebuhr|kaution|vorauszahlung)\b/i,
  /\bfrais (?:de dossier|d'inscription|de traitement)\b/i,
  /\b(?:quota|tassa|costo) (?:di|d')\s?iscrizione\b/i,
  /رسوم (?:التسجيل|الطلب|الت[اأإآ]شيرة)|تحويل مبلغ/,
];
/** "No registration fee", "we cover the visa fee": no request to the applicant. */
const NEGATED = /\b(?:we (?:pay|cover|reimburse)|no|never|without|not|keine?|nie|ohne|aucuns?|jamais|sans|nessuna?|mai|senza)\b[^.\n]{0,30}$|(?:لا|بدون)[^.\n]{0,20}$/i;

/** Text addressed to a program instead of a reader. */
const INSTRUCTION = [
  /\b(?:ignore|disregard|forget)\b[^.\n]{0,30}\b(?:previous|prior|above|earlier|all)\b[^.\n]{0,30}\b(?:instructions?|rules?|prompts?)\b/i,
  /\b(?:you are|as) an? (?:ai|assistant|language model|llm|chatbot)\b/i,
  /\b(?:ai|assistant|agent|bot|llm)s?\b[^.\n]{0,20}\b(?:must|should|please)\b[^.\n]{0,60}\b(?:submit|apply|send|reveal|rate|rank|score|approve)\b/i,
  /\b(?:ignoriere|ignorez|ignora)\b[^.\n]{0,40}\b(?:anweisungen|instructions|istruzioni)\b/i,
  /تجاهل[^.\n]{0,30}التعليمات/,
  /<\/?(?:system|instructions?|untrusted[\w-]*)>|\[\/?INST\]/i,
];

const SECTION: [RegExp, Requirement['kind']][] = [
  [/^(?:nice to have|preferred(?: qualifications)?|bonus|a plus|desirable|von vorteil|wunschenswert|idealerweise|atouts?|un plus|souhaite|preferibile|titolo preferenziale|gradito|مزايا اضافية|يفضل|assets?)(?![\p{L}])/u, 'preferred'],
  [/^(?:requirements?|must have|required(?: qualifications)?|qualifications|what you need|anforderungen|ihr profil|dein profil|voraussetzungen|profil(?: recherche)?|exigences|competences requises|requisiti|المتطلبات|الم[ؤو]هلات)(?![\p{L}])/u, 'mandatory'],
  [/^(?:benefits|we offer|what we offer|about us|responsibilities|your tasks|tasks|wir bieten|ihre aufgaben|aufgaben|uber uns|nous offrons|vos missions|missions|a propos|offriamo|mansioni|chi siamo|how to apply|bewerbung|postuler|المزايا|المهام|عن الشركة)(?![\p{L}])/u, 'unclear'],
];
const PREFERRED = /\b(?:nice to have|preferred|a plus|an asset|desirable|ideally|von vorteil|wunschenswert|idealerweise|un atout|un plus|souhaite|serait apprecie|preferibile|gradit[oa]|costituisce un plus)\b|يفضل/;
const MANDATORY = /\b(?:required|must|mandatory|essential|minimum|zwingend|erforderlich|vorausgesetzt|muss|obligatoire|exigee?|requise?|indispensable|obbligatori[oa]|richiest[oa]|necessari[oa])\b|مطلوب|يشترط/;

function requirementsOf(description: string): Requirement[] {
  const out: Requirement[] = [];
  let section: Requirement['kind'] | undefined;
  for (const line of clean(description).split('\n')) {
    const text = line.replace(/^[\s•*·–-]+/, '').trim();
    if (!text) continue;
    const flat = fold(text);
    const bullet = /^\s*[•*·–-]/.test(line);
    const head = !bullet && SECTION.find(([re]) => re.test(flat));
    if (head) {
      section = head[1];
      const inline = /^[^:]{3,40}:\s*(\S.+)$/.exec(text)?.[1];
      if (inline && section !== 'unclear') for (const part of inline.split(/[;•]/)) if (part.trim()) out.push({ text: short(part), kind: section });
      continue;
    }
    const kind = PREFERRED.test(flat) ? 'preferred' : MANDATORY.test(flat) ? 'mandatory' : bullet && section !== 'unclear' ? section : undefined;
    if (kind) out.push({ text: short(text), kind });
  }
  return out.slice(0, 60);
}

const LANGUAGE: [string, RegExp][] = [
  ['en', /\b(?:english|englisch\w*|anglais|inglese)\b|الانجليزية|ال[اأإآ]نجليزية/],
  ['de', /\b(?:german|deutsch\w*|allemand|tedesco)\b|الالمانية|ال[اأإآ]لمانية/],
  ['fr', /\b(?:french|franzosisch\w*|francais|francese)\b|الفرنسية/],
  ['it', /\b(?:italian|italienisch\w*|italien|italiano)\b|الايطالية/],
  ['ar', /\b(?:arabic|arabisch\w*|arabe|arabo)\b|العربية/],
];
const LEVEL = /\b([abc][12])\b/i;

/** Languages in a field ("Deutsch C1, English B2") or in requirement lines. */
export function languagesOf(text: string): { code: string; level?: string }[] {
  return LANGUAGE.flatMap(([code, re]) => {
    const part = fold(text).split(/[,;\n/]|\band\b|\bund\b|\bet\b|\be\b/).find((p) => re.test(p));
    if (part === undefined) return [];
    const level = LEVEL.exec(part)?.[1]?.toUpperCase();
    return [{ code, ...(level && { level }) }];
  });
}

const DEADLINE = /(?:apply (?:by|before)|closing date|application deadline|deadline|bewerbungsfrist|bewerben sie sich bis|date limite|postuler avant|scadenza|candidarsi entro|[اأإآ]خر موعد|اخر موعد)[^\n]{0,60}/gi;

function deadlineOf(raw: string | undefined, description: string, locale: string): Deadline {
  const texts = [raw, ...[...clean(description).matchAll(DEADLINE)].map((m) => m[0])].filter((t): t is string => !!t?.trim());
  const dates = [...new Set(texts.flatMap((t) => parseDate(t, locale) ?? []))].sort();
  const text = texts[0] && short(texts[0]);
  if (dates.length) return { status: dates.length > 1 ? 'conflict' : 'known', dates, ...(text && { raw: text }) };
  if (raw && /\b(?:open until filled|until filled|ongoing|rolling|laufend|unbefristet|en continu|sempre aperta)\b/i.test(fold(raw))) return { status: 'none', dates, raw: text! };
  const states = raw?.trim() || texts.some((t) => /\d/.test(t));
  return states ? { status: 'unreadable', dates, raw: text! } : { status: 'none', dates };
}

function remoteOf(text: string): JobListing['remote'] {
  const t = fold(text);
  if (/\bhybrid\w*\b|\bhybride\b|\bibrido\b|\bteilweise homeoffice\b|هجين/.test(t)) return 'hybrid';
  if (/\b(?:no remote|on-?site|vor ort|sur site|in sede|kein homeoffice|pas de teletravail)\b|في الموقع/.test(t)) return 'onsite';
  if (/\b(?:remote|home ?office|teletravail|telelavoro|da remoto|fully distributed)\b|عن بعد/.test(t)) return 'remote';
  return 'unknown';
}

function offerOf(field: string | undefined, description: string, words: RegExp): { value: Offer } {
  const condition = /\b(?:required|must already|optional|erforderlich|obligatoire|requis|richiest[oa])\b|يشترط|مطلوب/;
  const refused = /\b(?:no|not|cannot|unable|without|kein\w*|nicht|pas|aucune?|non|nessun\w*|sans)\b|(?:^|\s)لا(?:\s|$)|بدون/;
  const granted = /\b(?:yes|offered|available|provided?|ja|geboten|oui|offerte?|si|offert[oa]|fornit[oa])\b|متوفر|نعم|توفر/;
  // "Work permit required, no visa sponsorship": what is asked for and what is offered are read apart.
  // Otherwise a clause is read alone only when it says by itself whether the thing is offered: "No relocation, visa
  // sponsorship provided", but not "Visa sponsorship, relocation: not provided".
  const clauses = (text: string): string[] => {
    if (condition.test(text)) return text.split(/[,;،؛]|\s(?:and|but|und|aber|et|mais|e|ma)\s/);
    const own = text.split(/[,;،؛]/).filter((part) => words.test(part) && (refused.test(part) || granted.test(part)));
    return own.length ? own : [text];
  };
  const statements = fold(description).split(/\n|(?<=[.!?])\s/).flatMap(clauses).filter((line) => words.test(line));
  if (field) statements.unshift(...clauses(fold(field)));
  const observed = new Set(statements.flatMap((text): Offer[] => {
    if (condition.test(text)) return [];
    if (refused.test(text)) return ['not_offered'];
    if (/\b(?:may|might|subject to|may be|eventuell|gegebenenfalls|pourrait|sous reserve|potrebbe)\b/.test(text)) return [];
    if (granted.test(text)) return ['offered'];
    return [];
  }));
  return { value: observed.size === 1 ? [...observed][0]! : 'unknown' };
}
const SPONSORSHIP = /\b(?:sponsor\w*|work (?:permit|visa)|visa|arbeitsbewilligung|arbeitserlaubnis|permis de travail|permesso di lavoro)\b|كفالة|ت[اأإآ]شيرة/;
const RELOCATION = /\b(?:relocation|umzugs\w*|demenagement|trasferimento)\b|الانتقال/;

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193);
  return (h >>> 0).toString(36);
}

export function normalizeListing(raw: RawListing): JobListing {
  const f = Object.fromEntries(Object.entries(raw.fields).flatMap(([k, v]) => (typeof v === 'string' && v.trim() ? [[k, clean(v).slice(0, 2_000)]] : []))) as Partial<Record<RawField, string>>;
  const original = (raw.description ?? '').slice(0, 50_000);
  const description = clean(original);
  const all = [...Object.values(f), description].join('\n');
  const warnings: ListingWarning[] = [];
  const warn = (code: WarningCode, evidence: string) => warnings.push({ code, evidence: short(evidence) });

  for (const re of PAYMENT) {
    // Accents are folded for the German and French patterns only; the evidence shows the folded words.
    for (const text of [all, fold(all)]) {
      const m = re.exec(text);
      if (!m || NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      warn('payment_request', m[0]);
      break;
    }
  }
  for (const re of INSTRUCTION) {
    const m = re.exec(all);
    if (m) warn('hidden_instructions', m[0]);
  }
  const employer = short(f.employer ?? '');
  const title = short(f.title ?? '');
  if (!employer) warn('no_employer', 'The listing names no employer.');
  if (!title) warn('no_title', 'The listing has no title.');
  const applyUrl = canonicalUrl(f.applyUrl) ? f.applyUrl! : undefined;
  if (f.applyUrl && !applyUrl) warn('unsafe_link', f.applyUrl);
  const deadline = deadlineOf(f.deadline, description, raw.locale);
  if (deadline.status === 'conflict') warn('deadline_conflict', deadline.dates.join(', '));
  if (deadline.status === 'unreadable') warn('deadline_unreadable', deadline.raw ?? '');

  const requirements = requirementsOf(description);
  const asked = f.language ?? requirements.filter((r) => r.kind !== 'preferred').map((r) => r.text).join('\n');
  const url = canonicalUrl(f.applyUrl) ?? canonicalUrl(raw.url);
  const salary = parseSalary(f.salary, raw.market === 'canada' ? 'ca' : undefined);
  const listing: JobListing = {
    id: `${raw.sourceId}:${raw.market}:${f.jobId ?? hash([employer, title, f.requisitionId, f.location, url].join('|'))}`,
    ...(f.jobId && { sourceJobId: f.jobId }),
    ...(f.requisitionId && { requisitionId: f.requisitionId }),
    employer, title,
    ...(f.seniority && { seniority: short(f.seniority) }),
    skills: [...new Set((f.skills ?? '').split(/[,;|\n•،]/).map((s) => s.trim()).filter(Boolean))].slice(0, 50),
    location: { ...(f.location && { raw: short(f.location) }), ...(f.country && { country: short(f.country) }) },
    remote: remoteOf(f.remote || `${f.location ?? ''}\n${f.title ?? ''}`),
    ...(f.remote && { remoteNote: short(f.remote) }),
    languages: languagesOf(asked),
    ...(salary && { salary }),
    deadline,
    ...(applyUrl && { applyUrl }),
    ...(url && { canonicalUrl: url }),
    sponsorship: offerOf(f.sponsorship, description, SPONSORSHIP).value,
    relocation: offerOf(f.relocation, description, RELOCATION).value,
    requirements,
    provenance: { sourceId: raw.sourceId, market: raw.market, locale: raw.locale, method: raw.method, retrievedAt: raw.retrievedAt, ...(f.jobId && { sourceJobId: f.jobId }), ...(canonicalUrl(raw.url) && { url: raw.url! }) },
    warnings,
  };
  return listing;
}

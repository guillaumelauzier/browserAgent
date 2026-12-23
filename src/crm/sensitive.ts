/**
 * What may never be a fit criterion or fit evidence (#339): sensitive traits,
 * wording that stands in for one (a graduation year says an age) and personal
 * contact values.
 *
 * This is a word list. It covers the listed terms in English, French, German,
 * Spanish, Italian, Portuguese, Dutch, Arabic, Chinese and Japanese and cannot
 * catch every phrasing, language or proxy. The owner stays responsible for
 * what a criterion really selects.
 *
 * Segments saved before #339 keep the shorter English list in icp.ts, so they
 * still load; new and changed ones go through this one.
 */
import { redactContactData } from '../shared/privacy/redaction';
import { withoutDates } from './capture';
import { mentionsSensitiveTrait } from './icp';

export type RefusalKind = 'sensitive' | 'proxy' | 'personal';
export interface Refusal {
  kind: RefusalKind;
  /** The listed term that matched. For contact data only its kind, never the value. */
  term: string;
}

/** Accents and invisible characters removed, lowercase: the form every term below is written in. */
const fold = (s: string) => s.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();

/** Traits themselves, beyond the English list in icp.ts. */
const TRAITS = [
  // English
  'men', 'mothers', 'fathers', 'pregnancies', 'islam', 'islamic', 'christians', 'muslims', 'jews', 'hindus', 'black people', 'white people', 'latino', 'latina', 'hispanic', 'skin colou?r', 'chronic disease', 'autistic', 'autism', 'wheelchair', 'refugees?', 'asylum',
  // French
  'femmes?', 'hommes?', 'sexe', 'genre feminin', 'genre masculin', 'handicapee?s?', 'enceintes?', 'grossesse', 'maladie', 'juifs?', 'juives?', 'musulmane?s?', 'chretiens?', 'chretiennes?', 'catholiques?', 'religieuse?s?', 'homosexuele?s?', 'homosexuelles?', 'lesbiennes?', 'origine ethnique', 'nationalite', 'syndiquee?s?', 'opinions? politiques?', 'divorcee?s?', 'retraitee?s?', 'personnes agees', "tranche d['’]age", 'immigree?s?',
  // German
  'frauen', 'weiblich', 'mannlich', 'geschlecht', 'altersgruppe', 'schwanger(?:e|schaft)?', 'behinder(?:t|te|ung)', 'schwerbehindert', 'krankheit', 'juden', 'judisch', 'muslimisch', 'muslime', 'katholisch', 'evangelisch', 'schwule?', 'lesbisch', 'ethnische herkunft', 'staatsangehorigkeit', 'gewerkschaftsmitglied', 'verheiratet', 'geschieden', 'rentner(?:in)?', 'migrationshintergrund',
  // Spanish and Portuguese
  'mujer(?:es)?', 'hombres?', 'mulher(?:es)?', 'homens?', 'embarazadas?', 'gravidas?', 'edad', 'idade', 'discapacidad', 'discapacitad[oa]s?', 'deficiencia fisica', 'judi[oa]s?', 'musulman(?:es|as?)?', 'muculman[oa]s?', 'catolic[oa]s?', 'raza', 'etnia', 'nacionalidade?', 'casad[oa]s?', 'divorciad[oa]s?', 'jubilad[oa]s?', 'aposentad[oa]s?', 'orientacion sexual', 'orientacao sexual', 'inmigrantes?',
  // Italian
  'donn[ae]', 'uomini', "fascia d['’]eta", 'incinta', 'disabili(?:ta)?', 'ebre[oi]', 'ebraic[oa]', 'musulman[oi]', 'cattolic[oi]', 'nazionalita', 'cittadinanza', 'sposat[oa]', 'pensionat[oi]', 'orientamento sessuale',
  // Dutch
  'vrouw(?:en)?', 'mannen', 'geslacht', 'leeftijd', 'zwanger', 'gehandicapt', 'joods', 'moslims?', 'nationaliteit', 'gepensioneerd',
  // Arabic (with or without an attached conjunction, preposition or article)
  ...['امراة', 'نساء', 'رجال', 'عمر', 'دين', 'ديانة', 'مسلم', 'مسيحي', 'يهودي', 'جنسية', 'اعاقة', 'حامل'].map((w) => `(?:و|ب|ل)?(?:ال|لل)?${w}`),
];

/** Wording that reveals or narrows a trait without naming it. */
const PROXIES = [
  // Age through dates of study, birth or retirement
  'graduat(?:ion|ed|ing) (?:year|date|in|between|before|after|since)', '(?:year|date) of graduation', 'class of \\d+', 'recent graduates?', 'new graduates?', 'years since graduat\\w*', 'born (?:in|on|before|after)', 'digital natives?', 'young (?:people|professionals?|adults?|talents?)', 'youthful', 'near(?:ing)? retirement', 'retired', '(?:over|under) \\d0s',
  'annee (?:de|du) (?:diplome|promotion|naissance)', 'promotion (?:19|20)\\d\\d', 'diplomee? en', 'nee? (?:en|le|avant|apres) \\d+', 'jeunes? diplomee?s?', 'abschlussjahr', 'abschlussjahrgang', 'jahrgang', 'geboren', 'berufseinsteiger', 'ano de (?:graduacion|nacimiento|nascimento|formatura)', 'recien graduad[oa]s?', 'anno di (?:laurea|nascita)', 'afstudeerjaar', 'geboortejaar', 'سنة التخرج', 'سنة الميلاد',
  '\\d{1,2}(?:\\s?(?:-|–|a|bis|to|und)\\s?\\d{1,2})?\\s?(?:jahre alt|anos de edad|anni di eta|jaar oud|ans(?! d\\W?experience))',
  // Origin, ethnicity
  'native (?:\\w+ )?speakers?', 'mother tongue', 'first language', 'langue maternelle', 'muttersprach(?:e|ler|lerin|lich)', 'lengua materna', 'madrelingua', 'moedertaal', 'surnames?', 'last names?', 'maiden names?', 'nom de famille', 'nachname', 'apellidos?', 'country of birth', 'place of birth', 'birthplace', 'pays de naissance', 'geburtsland', 'passports?', 'visa status', 'work permits?', 'residence permits?', 'foreign accent',
  // Family, health, belief
  'maternity', 'paternity', 'parental leave', 'conge (?:maternite|parental)', 'elternzeit', 'mutterschutz', 'childless', 'single (?:mothers?|parents?)', 'sick leave', 'medical leave', 'arret maladie', 'church(?:es)?', 'mosques?', 'synagogues?', 'halal', 'kosher', 'ramadan', 'party member(?:ship)?', 'voters?', 'profile (?:photo|picture)', 'pronouns',
];

const words = (terms: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(${terms.map((t) => t.replace(/ /g, '[-\\s]+')).join('|')})(?![\\p{L}\\p{N}])`, 'u');
const TRAIT_RE = words(TRAITS);
const PROXY_RE = words(PROXIES);
/** Matched on the text as written: scripts without spaces, and words that only an accent sets apart (Männer/manner, marié/Marie). */
const RAW_TRAIT_RE = /(?<!\p{L})(?:männern?|mariée?s?)(?!\p{L})|女性|男性|年龄|年齢|宗教|国籍|民族|种族|種族|人種|怀孕|懷孕|妊娠|残疾|障害者|性取向|性的指向|已婚|既婚/iu;
const RAW_PROXY_RE = /毕业年份|畢業年份|卒業年|生年月日|出生|产假|育児休暇/u;
/** A year standing alone selects people by a date in their life. */
const BARE_YEAR_RE = /^\D{0,3}(?:19|20)\d{2}(?:\s*(?:-|–|to|à|bis)\s*(?:19|20)\d{2})?\D{0,2}$/u;
/** A year next to a word for studies. */
const STUDY_YEAR_RE = /(?:universit|college|school|ecole|hochschule|degree|diplom|bachelor|master|licen[cs]e|b\.?sc|m\.?sc|mba|ph\.?d|abitur|baccalaureat|education)[^\n]{0,80}(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)(?:19|20)\d{2}(?!\d)[^\n]{0,40}(?:graduat|diplom|degree|bachelor|master)/u;
const LINK_RE = /https?:\/\/|(?:^|[^\p{L}\p{N}])(?:linkedin\.com|wa\.me|t\.me)\/|(?:^|\s)@[\w.]{2,}/iu;

/** Why `text` may not be used for fit, or undefined. `size`: a head count, whose digits are not a phone number or a year. */
export function refuseForFit(text: string, opts: { size?: boolean } = {}): Refusal | undefined {
  const t = fold(text);
  const listed = mentionsSensitiveTrait(t);
  if (listed) return { kind: 'sensitive', term: listed };
  const raw = text.normalize('NFKC');
  const trait = t.match(TRAIT_RE)?.[1] ?? raw.match(RAW_TRAIT_RE)?.[0];
  if (trait) return { kind: 'sensitive', term: trait };
  const proxy = t.match(PROXY_RE)?.[1] ?? raw.match(RAW_PROXY_RE)?.[0];
  if (proxy) return { kind: 'proxy', term: proxy };
  if (!opts.size && BARE_YEAR_RE.test(t.trim())) return { kind: 'proxy', term: 'year' };
  if (STUDY_YEAR_RE.test(t)) return { kind: 'proxy', term: 'year of studies' };
  if (LINK_RE.test(text)) return { kind: 'personal', term: 'link or handle' };
  const plain = withoutDates(text);
  const masked = redactContactData(plain);
  if (masked.includes('[email]') && !plain.includes('[email]')) return { kind: 'personal', term: 'email' };
  if (!opts.size && masked !== plain) return { kind: 'personal', term: 'phone' };
  return undefined;
}

export const describeRefusal = (r: Refusal): string =>
  r.kind === 'sensitive' ? `Criteria may not target sensitive traits ("${r.term}").` : r.kind === 'proxy' ? `Criteria may not use a stand-in for a sensitive trait ("${r.term}").` : `Criteria may not contain personal contact values (${r.term}).`;

/**
 * The part of an evidence value that may be used: the whole value, or, when
 * something in it is refused, only its clean lines and list items.
 */
export function usableEvidence(value: string, opts: { size?: boolean } = {}): { text: string; refused: boolean } {
  if (!refuseForFit(value, opts)) return { text: value, refused: false };
  const kept = value.split(/[\n;|•]+/).map((p) => p.trim()).filter((p) => p && !refuseForFit(p, opts));
  return { text: kept.join('; '), refused: true };
}

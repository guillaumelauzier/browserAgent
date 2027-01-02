/**
 * What an application form field asks for (#363), from its role, label, section
 * and options in English, German, French, Italian and Arabic. A field this code
 * does not recognize belongs to the owner.
 */
import { languagesOf } from '../listing';
import { fold } from '../locale';

/** A form control as read from the page (untrusted text). */
export interface FormField {
  /** Valid for one read of the page only. */
  ref: string;
  /** Stays the same when the page replaces the element: kind, section, label and position among equals. */
  key: string;
  kind: 'text' | 'select' | 'checkbox' | 'radio' | 'file';
  inputType?: string;
  label: string;
  section?: string;
  value: string;
  checked?: boolean;
  options?: string[];
  required: boolean;
  /** Password, one-time code or payment field: its value is never read. */
  sensitive?: boolean;
  truncated?: boolean;
  radioGroup?: string;
  files?: readonly { name: string; sha256: string }[];
}

/** Check value syntax exposed by the native control before offering to type it. */
export function validFieldValue(f: Pick<FormField, 'inputType'>, value: string): boolean {
  switch (f.inputType) {
    case 'email': return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value);
    case 'url': {
      try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
      } catch {
        return false;
      }
    }
    case 'number': return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
    case 'date': {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
      return Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === value;
    }
    default: return true;
  }
}

export const FACT_KEYS = [
  'first_name', 'last_name', 'full_name', 'email', 'phone', 'street', 'postal_code', 'city', 'region', 'country', 'linkedin', 'github', 'website',
  'current_employer', 'current_title', 'years_experience', 'notice_period', 'start_date', 'highest_degree', 'university', 'language_level', 'referral_source',
] as const;
export type FactKey = (typeof FACT_KEYS)[number];

/** Why a field is left to the owner, whatever the profile holds. */
export type OwnerOnly = 'eligibility' | 'salary' | 'legal' | 'demographic' | 'credentials' | 'signature' | 'third_party';

const OWNER_ONLY: [OwnerOnly, RegExp][] = [
  ['credentials', /\b(?:password|passwort|kennwort|mot de passe|one[- ]time code|passport|reisepass|passeport|passaporto|social security|ssn|ahv|avs|national id|emirates id|codice fiscale|tax id|steuer-?id|iban|bank account|credit card)\b|كلمة المرور|رقم الهوية|جواز السفر/],
  ['signature', /\b(?:signature|sign here|unterschrift|e-?sign|firma digitale|la tua firma)\b|توقيع/],
  ['third_party', /\b(?:references?|referees?|emergency contact|line manager|supervisor|referenzen|referenzperson|notfallkontakt|vorgesetzte\w*|personne de reference|contact d'urgence|referenze|contatto di emergenza)\b|جهة اتصال للطوار[ئي]|المراجع/],
  ['eligibility', /\b(?:authori[sz]ed to work|work authori[sz]ation|right to work|eligib\w+|work permit|visa|sponsor\w*|citizen\w*|nationality|residence permit|arbeitsbewilligung|arbeitserlaubnis|aufenthalts\w*|staatsangehorigkeit|nationalitat|permis de (?:travail|sejour)|nationalite|permesso di (?:lavoro|soggiorno)|cittadinanza|nazionalita|relocat\w*|umzug\w*)\b|ت[اأإآ]شيرة|تصريح عمل|الجنسية|الاقامة/],
  ['salary', /\b(?:salary|compensation|pay expectations?|desired pay|gehalt\w*|lohn\w*|salaire|pretentions salariales|remuneration|stipendio|retribuzione|ral)\b|الراتب/],
  ['demographic', /\b(?:gender|sex|pronouns?|ethnic\w*|race|racial|disabilit\w+|veteran|religion|date of birth|birth ?date|birthday|age|marital|sexual orientation|geschlecht|anrede|geburtsdatum|behinderung|familienstand|sexe|civilite|date de naissance|handicap|sesso|data di nascita|disabilita|stato civile)\b|الجنس|تاريخ الميلاد|الحالة الاجتماعية|الديانة/],
  ['legal', /\b(?:i (?:certify|declare|agree|confirm|consent|accept|acknowledge)|terms|privacy|consent|criminal|convict\w*|background check|non-?compete|conflict of interest|datenschutz\w*|einwillig\w*|ich (?:bestatige|stimme|erklare)|vorstrafen|j'accepte|je (?:certifie|declare|consens)|confidentialite|casier judiciaire|acconsento|dichiaro|accetto|autorizzo)\b|[اأإآ]وافق|اوافق|[اأإآ]قر|الخصوصية|الشروط/],
];

const LABELS: [FactKey, RegExp][] = [
  ['email', /\b(?:e-?mail(?:[- ]?adresse| address)?|courriel|adresse (?:e-?mail|electronique)|posta elettronica)\b|البريد الالكتروني|البريد ال[اأإآ]لكتروني/],
  ['phone', /\b(?:phone|telephone|mobile|cell|telefon\w*|handy\w*|mobilnummer|portable|telefono|cellulare)\b|الهاتف|الجوال/],
  ['linkedin', /\blinked ?in\b/],
  ['github', /\bgit ?hub\b/],
  ['website', /\b(?:website|portfolio|personal site|webseite|site (?:web|internet)|sito web)\b|الموقع الالكتروني/],
  ['first_name', /\b(?:first name|given name|forename|vorname|prenom|nome di battesimo)\b|الاسم الاول|الاسم ال[اأإآ]ول/],
  ['last_name', /\b(?:last name|surname|family name|nachname|familienname|nom de famille|cognome)\b|اسم العا[ئي]لة|اللقب/],
  ['full_name', /\b(?:full name|your name|vollstandiger name|vor- und nachname|nom complet|nom et prenom|nome e cognome|nome completo)\b|الاسم الكامل|^name$/],
  ['postal_code', /\b(?:postal code|post ?code|zip(?: code)?|plz|postleitzahl|code postal|cap|codice postale|npa)\b|الرمز البريدي/],
  ['street', /\b(?:street(?: address)?|address line 1|strasse\w*|rue|adresse postale|indirizzo|via)\b|عنوان الشارع/],
  ['city', /\b(?:city|town|ort|wohnort|stadt|ville|localite|citta)\b|المدينة/],
  ['region', /\b(?:state|province|region|kanton|canton|cantone|bundesland|provincia|emirate)\b|الامارة|ال[اأإآ]مارة/],
  ['country', /\b(?:country|land|pays|paese|nazione)\b|الدولة|البلد/],
  ['current_employer', /\b(?:current (?:employer|company)|aktueller arbeitgeber|employeur actuel|entreprise actuelle|datore di lavoro attuale|azienda attuale)\b|جهة العمل الحالية/],
  ['current_title', /\b(?:current (?:job )?(?:title|position|role)|aktuelle position|poste actuel|posizione attuale)\b|المسمى الوظيفي الحالي/],
  ['years_experience', /\b(?:years of (?:professional |work )?experience|berufsjahre|jahre berufserfahrung|annees d'experience|anni di esperienza)\b|سنوات الخبرة/],
  ['notice_period', /\b(?:notice period|kundigungsfrist|preavis|preavviso)\b|فترة الاشعار|فترة ال[اأإآ]شعار/],
  ['start_date', /\b(?:earliest start(?: date)?|start date|available from|availability|eintrittsdatum|fruhester eintritt\w*|verfugbar ab|date de debut|disponibilite|data di inizio|disponibilita)\b|تاريخ البدء/],
  ['highest_degree', /\b(?:highest (?:degree|qualification)|hochster abschluss|diplome le plus eleve|titolo di studio)\b|[اأإآ]على م[ؤو]هل/],
  ['university', /\b(?:university|college|school|hochschule|universitat|universite|ecole|universita)\b|الجامعة/],
  ['language_level', /\b(?:(?:english|german|french|italian|arabic) (?:level|proficiency)|deutschkenntnisse|englischkenntnisse|niveau d'(?:anglais|allemand)|livello di (?:inglese|tedesco|francese|italiano))\b|مستوى (?:اللغة )?(?:الإنجليزية|الانجليزية|الألمانية|الالمانية|الفرنسية|العربية|الإيطالية)/],
  ['referral_source', /\b(?:how did you hear|wie haben sie von|comment avez-vous (?:connu|entendu)|come hai saputo)\b|كيف سمعت/],
];

const strip = (label: string) => fold(label).replace(/\s*(?:\*|\((?:required|optional|pflichtfeld|obligatoire|facultatif|obbligatorio|facoltativo)\)|:)\s*$/g, '').trim();

/** Owner-only topics are looked for in the label and in the section ("References" → "Email"). */
export function ownerOnly(f: Pick<FormField, 'label' | 'section' | 'sensitive' | 'kind'>): OwnerOnly | undefined {
  if (f.sensitive) return 'credentials';
  const text = `${strip(f.label)}\n${strip(f.section ?? '')}`;
  return OWNER_ONLY.find(([, re]) => re.test(text))?.[0];
}

export interface QuestionFact {
  key?: FactKey;
  /** Questions this answers, word for word, for anything outside `FACT_KEYS`. */
  questions?: string[];
}

/** The fact a field asks for. For a radio button the question is its group. Several different facts: undefined. */
export function factFor<T extends QuestionFact>(f: Pick<FormField, 'label' | 'section' | 'kind'>, facts: readonly T[]): T[] {
  const question = strip(f.kind === 'radio' ? (f.section ?? '') : f.label);
  if (!question) return [];
  const exact = facts.filter((x) => x.questions?.some((q) => strip(q) === question));
  if (exact.length) return exact;
  const key = keyOf(question);
  if (key === 'language_level') {
    const wanted = languagesOf(question);
    if (wanted.length !== 1) return [];
    return facts.filter((fact) => fact.key === key && fact.questions?.some((q) => {
      const language = languagesOf(q);
      return language.length === 1 && language[0]!.code === wanted[0]!.code;
    }));
  }
  return key ? facts.filter((x) => x.key === key) : [];
}

/** The fact a label asks for, when it is one of the usual ones. */
export const keyForLabel = (label: string): FactKey | undefined => keyOf(strip(label));

function keyOf(question: string): FactKey | undefined {
  // A long question that merely mentions a word ("Which city would you like to work in, and why?") is not that field.
  if (question.split(/\s+/).length > 7) return undefined;
  const hits = LABELS.filter(([, re]) => re.test(question)).map(([k]) => k);
  if (!hits.length && /^(?:nom|name|nome)$/.test(question)) return question === 'nom' ? 'last_name' : 'full_name';
  if (hits.length === 2 && hits.includes('email') && /^(?:e-?mail|adresse)/.test(question)) return 'email';
  return hits.length === 1 ? hits[0] : undefined;
}

export type DocumentKind = 'cv' | 'cover_letter' | 'certificate' | 'portfolio';
const DOCUMENTS: [DocumentKind, RegExp][] = [
  ['cover_letter', /\b(?:cover letter|motivation\w*|anschreiben|lettre de motivation|lettera (?:di presentazione|motivazionale))\b|خطاب التقديم/],
  ['cv', /\b(?:cv|resume|curriculum(?: vitae)?|lebenslauf)\b|السيرة الذاتية/],
  ['certificate', /\b(?:certificates?|diploma|zeugnis\w*|certificats?|diplomes?|certificati)\b|الشهادات/],
  ['portfolio', /\b(?:portfolio|work samples?|arbeitsproben)\b/],
];
export function documentFor(f: Pick<FormField, 'label' | 'section'>): DocumentKind | undefined {
  const at = (text: string) => DOCUMENTS.filter(([, re]) => re.test(strip(text))).map(([k]) => k);
  const hits = at(f.label);
  const used = hits.length ? hits : at(f.section ?? '');
  return used.length === 1 ? used[0] : undefined;
}

const NEXT = /^(?:(?:save (?:and|&) )?(?:next|continue)(?: step)?|weiter|speichern und weiter|suivant|continuer|enregistrer et continuer|avanti|continua|salva e continua)(?:\s*[›»→>])?$|^(?:التالي|متابعة)$/;
const FINAL = /\b(?:submit|apply|send|absenden|abschicken|bewerben|einreichen|envoyer|postuler|soumettre|invia|candidati|inoltra)\b|تقديم|[اأإآ]رسال|ارسال/;
export const isFinalSubmit = (name: string): boolean => FINAL.test(fold(name));
/** Moves to the next step without words of submission. */
export const isNextStep = (name: string): boolean => NEXT.test(strip(name)) && !isFinalSubmit(name);

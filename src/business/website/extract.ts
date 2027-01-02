/**
 * Business facts a company states about itself on one page (#367).
 *
 * Deterministic and local: no model, no request. Visible text comes first,
 * JSON-LD second, and each fact keeps where it was read. A fact is always the
 * company's own claim: nothing here confirms an entity, and a page that calls
 * itself verified or certified changes nothing. What is not stated is not
 * guessed: no e-mail patterns, no currency behind "$", no country from a
 * language. Names of people, personal mailboxes and mobile numbers are never
 * returned.
 */
import { domainMatches } from '../../shared/util/url';
import { hostKey } from './address';
import type { CapturedLine, PageCapture } from './capture';
import { words, type PageKind } from './pages';

import { businessModel } from '../models';

export type FactField = 'registered_name' | 'trading_name' | 'registration_number' | 'vat_number' | 'address' | 'email' | 'phone' | 'offering' | 'industry' | 'market' | 'business_model' | 'price';

/** Fields with one true value per entity: two different values are a contradiction, and both are kept. */
export const SINGLE_VALUED: ReadonlySet<FactField> = new Set(['registered_name', 'registration_number', 'vat_number', 'address']);

export interface WebsiteFact {
  field: FactField;
  /** As written on the page. */
  value: string;
  /** For comparison only. */
  normalized: string;
  method: 'visible_text' | 'link' | 'structured_data';
  url: string;
  page: PageKind;
  /** Line number and the matched words, or the JSON-LD path. */
  locator: { line: number; quote: string } | { path: string };
  observedAt: string;
  /** Always the company's own statement. */
  source: 'company_website';
  /** `registration_number`: which register, as the page names it. */
  authority?: string;
  /** ISO country the value itself names (a register, a VAT prefix, an address line). Never inferred from the language or domain. */
  country?: string;
  /** Set when the page belongs to an approved subsidiary. */
  subsidiary?: string;
  /** `price`: what is charged for, and how. `unit` is absent when the page does not say. */
  price?: { amount: number; currency: string; unit?: string; item?: string; /** "From …": the lowest price, not the price. */ from?: true };
}

export interface ExtractContext {
  page: PageKind;
  /** Approved domains of this company, for mailboxes. */
  domains: readonly string[];
  observedAt: string;
  subsidiary?: string;
}

export interface Extraction {
  facts: WebsiteFact[];
  /** Counts only: contact details that were seen and left out, by reason. */
  withheld: { personalEmail: number; foreignEmail: number; mobilePhone: number };
}

const LEGAL_FORMS = [
  'GmbH & Co\\. KG', 'gGmbH', 'GmbH', 'UG \\(haftungsbeschränkt\\)', 'AG', 'KG', 'OHG', 'SE', 'e\\.K\\.', 'Limited', 'Ltd\\.?', 'PLC', 'plc', 'LLP', 'LLC', 'L\\.L\\.C\\.', 'Inc\\.?', 'Incorporated', 'Corp\\.?', 'Corporation',
  'S\\.?A\\.?R\\.?L\\.?', 'Sàrl', 'SAS', 'S\\.A\\.S\\.', 'SA', 'S\\.A\\.', 'S\\.r\\.l\\.', 'Srl', 'SRL', 'S\\.p\\.A\\.', 'SpA', 'S\\.L\\.U?\\.?', 'SL', 'B\\.V\\.', 'BV', 'N\\.V\\.', 'NV', 'ApS', 'A/S', 'AB', 'AS', 'Oy', 'Lda\\.?', 'sp\\. z o\\.o\\.', 'Pty Ltd', 'FZ-LLC', 'FZE',
];
const FORM_RE = new RegExp(`(?<=[\\p{L}\\d.)&,] )(?:${LEGAL_FORMS.join('|')})(?![\\p{L}\\d])`, 'gu');
const CONNECTOR = new Set(['&', '+', 'and', 'und', 'et', 'y', 'e', 'en', 'of', 'de', 'du', 'des', 'la', 'le', 'di', 'del', 'della', 'der', 'die', 'van', 'von', 'für', 'for']);
/** Words that start a sentence or a label and are not part of a name. */
const NOT_NAME = words('copyright|the|by|der|die|das|la|le|les|il|company|firma|société|società|provider|anbieter|operator|betreiber|herausgeber|éditeur|titolare|welcome|contact');

/** Other companies are named under these headings (host, agency, customers), so nothing there describes this one. */
const THIRD_PARTY = words('host(?:ing|er|ed)?(?: by| provider)?|hébergeur|hébergement|webdesign|web design|web agency|website by|design(?:ed)? by|realisation|réalisation|realizzazione|umsetzung|agentur|agency|image credits?|photo credits?|bildnachweise?|crédits?(?: photos?)?|crediti|customers?|clients?|kunden|referenzen|references|testimonials?|partners?|partner|investors?|data protection authority|aufsichtsbehörde|dispute resolution|streitschlichtung');
/** Wording that says the named company runs this site. */
const OPERATOR = words("trading name of|operated by|run by|registered (?:in|office|as|name|company)|company name|legal name|legal entity|incorporated in|betreiber(?:in)?|betrieben von|anbieter(?:in)?|herausgeber(?:in)?|firmenname|firma|angaben gemäß|éditeur|édité par|exploité par|dénomination(?: sociale)?|raison sociale|société|ragione sociale|denominazione(?: sociale)?|titolare del sito|denominación(?: social)?|razón social|titular|handelsnaam|bedrijfsnaam|statutaire naam");
/** A previous or planned state is not a current fact. */
const NOT_CURRENT = words('formerly|former|previously|until \\d{4}|früher|ehemals|vormals|bis \\d{4}|anciennement|jusqu.en \\d{4}|già|in precedenza|anteriormente|voorheen');
/** A company that was bought is another company. */
const ACQUIRED = words('acquired|acquisition|übernommen|übernahme|rachat|racheté|acquisito|adquirido|overgenomen');

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
const plain = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export const normName = (s: string) => plain(s).replace(/ß/g, 'ss').replace(/[^\p{L}\d]+/gu, '');

/* ---------------------------------------------------------------- names */

/** Company names with a legal form in a line: the capitalised words right before the form. */
export function namesIn(line: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (const m of line.matchAll(FORM_RE)) {
    const before = line.slice(from, m.index).trimEnd().split(' ');
    const taken: string[] = [];
    for (let i = before.length - 1; i >= 0 && taken.length < 8; i--) {
      const t = before[i]!;
      if (!t || (/,$/.test(t) && i < before.length - 1) || /[:;|©()–—•"“”„]$/.test(t) || (/\.$/.test(t) && !/^(?:[\p{Lu}\p{Ll}]{1,3}\.)+$/u.test(t)) || /^(?:19|20)\d\d(?:[-–](?:19|20)?\d\d)?$/.test(t)) break;
      if (!CONNECTOR.has(t) && !/^[(„“"]?[\p{Lu}\d]/u.test(t)) break;
      taken.unshift(t);
      if (/^[(„“"]/.test(t)) break;
    }
    while (taken.length && (CONNECTOR.has(taken[0]!) || NOT_NAME.test(taken[0]!))) taken.shift();
    const name = collapse(`${taken.join(' ').replace(/^[(„“"]/, '')} ${m[0]}`);
    if (/\p{L}/u.test(taken.join(''))) out.push(name);
    from = m.index + m[0].length;
  }
  return [...new Set(out)];
}

/* -------------------------------------------------------------- numbers */

interface NumberRule {
  authority: string;
  country?: string;
  re: RegExp;
}
/** Official registers with a label of their own. The label must be on the page; a bare number is never taken. */
const REGISTERS: readonly NumberRule[] = [
  { authority: 'Handelsregister', country: 'DE', re: /(?<![\p{L}\d])(HR[AB]\s?\d{1,6}(?:\s?[A-Z]{1,2}(?![\p{L}\d]))?)/u },
  { authority: 'RCS', country: 'FR', re: /(?<![\p{L}\d])R\.?C\.?S\.?\s+[\p{L}' -]{0,40}?(?:[AB]\s)?(\d{3}[ .]?\d{3}[ .]?\d{3})(?!\d)/u },
  { authority: 'SIREN', country: 'FR', re: /(?<![\p{L}\d])SIREN\s*(?:n[°o]\s*)?:?\s*(\d{3}[ .]?\d{3}[ .]?\d{3})(?!\d)/iu },
  { authority: 'KvK', country: 'NL', re: /(?<![\p{L}\d])(?:KvK|Kamer van Koophandel)(?:[- ]?(?:nummer|nr\.?|number))?\s*:?\s*(\d{8})(?!\d)/iu },
  { authority: 'UID', country: 'CH', re: /(?<![\p{L}\d])(CHE-?\d{3}\.?\d{3}\.?\d{3})(?!\d)/u },
  { authority: 'REA', country: 'IT', re: /(?<![\p{L}\d])(?:n\.?\s*)?REA\s*:?\s*([A-Z]{2}\s?-?\s?\d{5,7})(?!\d)/u },
  { authority: 'CVR', country: 'DK', re: /(?<![\p{L}\d])CVR(?:[- ]?(?:nr\.?|no\.?))?\s*:?\s*(\d{8})(?!\d)/iu },
  { authority: 'KRS', country: 'PL', re: /(?<![\p{L}\d])KRS\s*:?\s*(\d{10})(?!\d)/iu },
  { authority: 'Firmenbuch', country: 'AT', re: /(?<![\p{L}\d])(?:FN|Firmenbuchnummer:?(?:\s*FN)?)\s?(\d{4,6}\s?[a-z])(?![\p{L}\d])/u },
  { authority: 'NIF', country: 'ES', re: /(?<![\p{L}\d])(?:NIF|CIF|C\.I\.F\.|N\.I\.F\.)\s*:?\s*([A-Z]-?\d{7}[\dA-J])(?![\p{L}\d])/u },
  { authority: 'company number', re: /(?<![\p{L}\d])(?:company|registered|registration|reg\.?|business)\s*(?:registration\s*)?(?:number|no\.?|nr\.?)\s*(?:is\s*)?:?\s*((?:[A-Z]{2})?\d{6,10})(?![\p{L}\d])/iu },
];
const UK_RE = /(?<![\p{L}\d])(?:England|Wales|Scotland|Northern Ireland|Companies House)(?![\p{L}\d])/u;
const VAT_RE = /(?<![\p{L}\d])(?:USt\.?-?\s?Id(?:Nr|ent(?:ifikations)?nummer)?\.?(?:-?Nr\.?)?|Umsatzsteuer-?(?:ID|Identifikationsnummer)(?:-?Nr\.?)?|VAT(?:\s*(?:ID|reg(?:istration)?|number|no\.?|identification))*|(?:N°\s*)?TVA(?:\s*intracommunautaire)?|(?:P\.?\s?IVA|Partita IVA)|UID-?Nr\.?|BTW(?:[- ]?(?:nummer|nr\.?|id))?|NIF-IVA|MwSt\.?-?Nr\.?)[^\p{L}\d]{0,6}([A-Z]{2}\s?[A-Z\d](?:[ .]?[A-Z\d]){6,11}|\d{11})(?![\p{L}\d])/iu;
const VAT_COUNTRIES = new Set('AT BE BG CY CZ DE DK EE EL ES FI FR GB HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK XI'.split(' '));

/* ------------------------------------------------------------ countries */

const COUNTRY_LANGS = ['en', 'de', 'fr', 'it', 'es', 'nl'];
let countryNames: Map<string, string> | undefined;
/** Country names in the supported languages → ISO code, from the browser's own data. */
function countries(): Map<string, string> {
  if (countryNames) return countryNames;
  countryNames = new Map([['uk', 'GB'], ['usa', 'US'], ['u.s.', 'US'], ['uae', 'AE'], ['england', 'GB'], ['scotland', 'GB'], ['wales', 'GB'], ['the netherlands', 'NL'], ['holland', 'NL']]);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const lang of COUNTRY_LANGS) {
    const names = new Intl.DisplayNames([lang], { type: 'region', fallback: 'none' });
    for (const a of letters)
      for (const b of letters) {
        const code = a + b;
        // Not countries, or a second code for one.
        if (['EU', 'EZ', 'UN', 'ZZ', 'XA', 'XB', 'UK', 'QO', 'DD', 'FX', 'SU', 'YU', 'CS', 'TP', 'ZR', 'BU', 'DY', 'HV', 'NH', 'RH', 'VD', 'YD', 'NT', 'AN'].includes(code)) continue;
        const n = names.of(code);
        // "Georgia" is also a US state: the text cannot say which.
        if (n && n.length > 3 && n !== 'Georgia' && !countryNames.has(plain(n))) countryNames.set(plain(n), code);
      }
  }
  return countryNames;
}

export function countriesIn(text: string): string[] {
  const found: { at: number; end: number; code: string }[] = [];
  const t = plain(text);
  for (const [name, code] of countries()) {
    for (let i = t.indexOf(name); i >= 0; i = t.indexOf(name, i + 1)) {
      const end = i + name.length;
      if (!/[\p{L}\d]/u.test(t[i - 1] ?? ' ') && !/[\p{L}\d]/u.test(t[end] ?? ' ')) found.push({ at: i, end, code });
    }
  }
  // "Guinea-Bissau" is not also "Guinea".
  const kept = found.filter((f) => !found.some((g) => g !== f && g.at <= f.at && g.end >= f.end && g.end - g.at > f.end - f.at));
  return [...new Set(kept.sort((a, b) => a.at - b.at).map((f) => f.code))];
}

/* -------------------------------------------------------------- address */

/** Postcode and town, by the shapes used in the supported countries. */
const POSTAL_LINE = [
  /(?<![\d-])(?:[A-Z]{1,2}-)?\d{4,5}\s+\p{Lu}[\p{L}.'’/() -]{1,40}/u, // 10115 Berlin, CH-8001 Zürich
  /(?<!\d)\d{4}\s?[A-Z]{2}\s+\p{Lu}[\p{L}.'’ -]{1,40}/u, // 1012 AB Amsterdam
  /(?<![\p{L}\d])[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}(?![\p{L}\d])/u, // EC1A 1BB
  /(?<![\p{L}\d])[A-Z]{2}\s+\d{5}(?:-\d{4})?(?!\d)/u, // CA 94107
];
const STREET_NAME = /(?:str\.|straße|strasse|platz|weg|allee|gasse|ring|damm|ufer|straat|gracht|plein|laan|kade|vej|gade)(?![\p{L}])|(?<![\p{L}])(?:street|st|road|rd|avenue|ave|lane|way|drive|square|house|floor|suite|broadway|rue|boulevard|bd|place|quai|via|viale|piazza|corso|calle|avenida|avda|carrer|plaza|paseo)(?![\p{L}])/iu;
const isStreet = (s: string): boolean => /\d/.test(s) && STREET_NAME.test(s) && s.length <= 120 && !/@|https?:/.test(s);
const ADDRESS_LABEL = /(?<![\p{L}])(?:registered office|registered address|head office|address|office|anschrift|adresse|sitz|siège social|sede legale|sede|indirizzo|domicilio(?: social)?|dirección|vestigingsadres|adres|located|gevestigd|situé|sita|sito)(?![\p{L}])(?:\s+(?:is|est|at|in|au|à|en|aan|situé|:))*\s*:?\s*/iu;
/** Lines that name a person in charge: their address is theirs, or repeats the company's. */
const PERSON = words('verantwortlich(?:er)?|redaktion|v\\.?\\s?i\\.?\\s?s\\.?\\s?d\\.?\\s?p\\.?|geschäftsführer(?:in)?|inhaber(?:in)?|vertreten durch|responsible|directors?|owner|managing director|directeur|directrice|gérante?|responsable|rappresentante|amministratore|administrador|bestuurder|directeur');

function addressAt(lines: readonly CapturedLine[], i: number): { value: string; from: number } | undefined {
  const line = lines[i]!.text;
  if (/©|copyright/i.test(line) || PERSON.test(line)) return undefined;
  const postal = POSTAL_LINE.map((re) => re.exec(line)).find((m) => m);
  if (!postal) return undefined;
  // Up to the end of the town; what precedes it starts at the street, never at a name.
  const end = postal.index + postal[0].split(/\s[-–]\s?/)[0]!.length;
  let head = line.slice(0, postal.index);
  const label = [...head.matchAll(new RegExp(ADDRESS_LABEL, 'giu'))].pop();
  if (label) head = head.slice(label.index + label[0].length);
  head = head.split(/[;:|]\s|\.\s(?=\p{Lu})/u).pop()!.replace(/^.*\s(?:at|unter|au|presso|bij|op)\s+(?=[\p{Lu}\d])/u, '');
  const parts: string[] = [];
  for (const x of head.split(/,|\s[-–]\s/).map((y) => y.trim()).filter(Boolean)) {
    // "Via Esempio, 7": the house number belongs to the street.
    if (/^\d{1,4}\s?[a-z]?$/i.test(x) && parts.length && STREET_NAME.test(parts[parts.length - 1]!)) parts.push(`${parts.pop()}, ${x}`);
    else parts.push(x);
  }
  const street = parts.findIndex(isStreet);
  let from = i;
  let before: string[];
  if (street >= 0) before = parts.slice(street);
  else {
    // The street is on the line above, or two above with a second address line between.
    const up = [1, 2].find((n) => lines[i - n] && !lines[i - n]!.heading && !PERSON.test(lines[i - n]!.text) && isStreet(lines[i - n]!.text.replace(ADDRESS_LABEL, '')));
    if (!up) return undefined;
    from = i - up;
    if (/^(?:unit|suite|floor|\d+(?:st|nd|rd|th) floor|building|etage|bâtiment)(?![\p{L}])/iu.test(lines[from - 1]?.text ?? '') && lines[from - 1]!.text.length <= 80) from--;
    before = [...lines.slice(from, i).map((l) => l.text.replace(ADDRESS_LABEL, '')), ...parts];
  }
  if (before.some((x) => x.length > 80)) return undefined;
  let value = [...before, line.slice(postal.index, end)].join(', ');
  const country = [/^[\s,;(–-]*([\p{L} .]{4,40})/u.exec(line.slice(end))?.[1], lines[i + 1] && !lines[i + 1]!.heading ? lines[i + 1]!.text : undefined].find((x) => x && x.length <= 40 && isCountry(x));
  if (country) value += `, ${country}`;
  value = collapse(value.replace(/^[\s,;:|–-]+|[\s,;|.(–-]+$/g, ''));
  return value ? { value, from } : undefined;
}

const isCountry = (s: string) => countries().has(plain(collapse(s)).replace(/[.,;]+$/, ''));

/* ------------------------------------------------------------- channels */

const ROLE_MAILBOX = /^(?:info|kontakt|contact|contacto|contatti|contatto|contacts|hello|hallo|hi|bonjour|ciao|mail|email|post|office|buero|büro|sales|vertrieb|verkauf|commercial|commerciale|ventes|ventas|verkoop|support|service|help|hilfe|aide|kundenservice|customerservice|customer-service|care|enquiries|inquiries|welcome|team|press|presse|media|marketing|partners?|partnerships|billing|accounts|orders|legal|privacy|datenschutz|dpo|jobs|careers|admin|zentrale|reception|secretariat|segreteria|administration|klantenservice)(?:[-_.+](?:[a-z]{2}|team|desk|office|eu|uk|us|emea))?$/i;
const EMAIL_RE = /(?<![\p{L}\d._%+-])([A-Z\d](?:[A-Z\d._%+-]{0,62}[A-Z\d])?)@((?:[A-Z\d](?:[A-Z\d-]{0,61}[A-Z\d])?\.)+[A-Z]{2,24})(?![\p{L}\d-])/giu;
/** A number counts only right after a label; an unlabelled one next to a name may be a person's. */
const PHONE_RE = /(?<![\p{L}\d])(?:(mobile|cell|handy|mobil|portable|cellulare|móvil|mobiel|whatsapp)|(?:tele)?fax|tel|phone|telephone|telefon|téléphone|telefono|teléfono|telefoon|call us|call)[^\p{L}\d+(]{0,4}((?:\+|00)?\(?\d[\d\s()/.-]{5,20}\d)(?!\d)/giu;
/** Mobile ranges of the supported countries. */
const MOBILE_NUMBER = /^\+(?:491[567]|447|33[67]|393|34[67]|316|417|436)/;

export function normPhone(raw: string): string | undefined {
  const s = raw.replace(/^(\s*(?:\+|00)[\d\s]{1,5})\(0\)/, '$1');
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  if (/^\s*\+/.test(s)) return `+${digits}`;
  return digits.startsWith('00') ? `+${digits.slice(2)}` : digits;
}

/* --------------------------------------------------------------- prices */

const CURRENCY: Record<string, string> = { '€': 'EUR', '£': 'GBP', EUR: 'EUR', GBP: 'GBP', USD: 'USD', CHF: 'CHF', DKK: 'DKK', PLN: 'PLN', AED: 'AED', US$: 'USD', $: '$' };
const CUR = 'US\\$|EUR|GBP|USD|CHF|DKK|PLN|AED|[€£$]';
const AMOUNT = "\\d{1,3}(?:[.,'’ \u00a0\u202f]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?";
const PRICE_RE = new RegExp(`(?<![\\p{L}\\d.,])(?:(${CUR})\\s?(${AMOUNT})|(${AMOUNT})\\s?(${CUR}))(?![\\d\\p{L}])`, 'u');
const UNITS: readonly [string, RegExp][] = [
  ['user', words('users?|seats?|nutzer|benutzer|utilisateurs?|utente|usuario|gebruiker')],
  ['month', words('months?|mo|monat|monatlich|monthly|mois|mese|mes|maand')],
  ['year', words('years?|yr|jahr|jährlich|yearly|annually|annum|an|année|anno|año|jaar')],
  ['day', words('days?|tag|jour|giorno|día|dag')],
  ['hour', words('hours?|hr|stunde|heure|ora|hora|uur')],
  ['item', words('items?|pieces?|stück|pièce|pezzo|unidad|stuk|kg')],
];
const PER = /(?:\/|(?<![\p{L}\d])(?:per|a|an|pro|je|par|al|por)(?![\p{L}\d])|(?<![\p{L}])(?:all|l)['’]an|monthly|yearly|annually|monatlich|jährlich)/iu;

const SAVING = words("save|saving|discount|instead of|was|sparen|rabatt|statt|économisez|remise|au lieu de|risparmia|sconto|ahorra|descuento|bespaar|korting");
const PRICE_WORD = words('price|preis|prix|prezzo|precio|prijs|costs?|kosten|only|nur|for|pay');
const FROM = words("from|starting at|ab|à partir de|dès|da|a partire da|desde|a partir de|vanaf");

export function parseAmount(raw: string): number | undefined {
  const s = raw.replace(/[\s'’\u00a0\u202f]/g, '');
  const m = /^(.*)[.,](\d{1,2})$/.exec(s);
  const n = Number(m ? `${m[1]!.replace(/[.,]/g, '')}.${m[2]}` : s.replace(/[.,]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/* -------------------------------------------------------------- markets */

const MARKET_RE = words("(?:serv(?:e|es|ing)|available|deliver(?:s|y|ing)?|ship(?:s|ping)?|operat(?:e|es|ing)|active|customers?|clients?|markets?)(?=.*(?:in|to|across|:))|kunden in|verfügbar in|liefer(?:n|t|ung)(?: wir)?(?: in| nach)|tätig in|aktiv in|märkte|disponible en|livr(?:ons|aison) en|clients en|présents? en|marchés|disponibile in|clienti in|presenti in|spediamo in|mercati|disponible en|clientes en|presentes en|mercados|beschikbaar in|klanten in|actief in|leveren in");
const NEGATED = words("not|no longer|except|excluding|soon|planned|nicht|kein(?:e|en)?|außer|demnächst|bald|geplant|pas|sauf|bientôt|prochainement|non|tranne|presto|prossimamente|no|excepto|próximamente|niet|behalve|binnenkort");

/* ------------------------------------------------------------ offerings */

const GENERIC_HEADING = words("products?|services?|solutions?|our .*|unsere? .*|nos .*|i nostri .*|nuestros .*|onze .*|produkte?|leistungen|lösungen|produits?|prodotti|servizi|productos|servicios|producten|diensten|contact|kontakt|why .*|warum .*|pourquoi .*|perché .*|por qué .*|waarom .*|faq.*|overview|übersicht|features?|newsletter|follow us|pricing|preise|tarifs|get started|learn more|menu|navigation|cookies?.*|testimonials?|customers?|legal|imprint|impressum|trusted by .*|what .* say|.* sagen|ils .*");

/* ------------------------------------------------------------ JSON-LD  */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? collapse(v).slice(0, 300) : undefined);
const types = (n: Json) => list(n['@type']).filter((t): t is string => typeof t === 'string').map((t) => t.replace(/^https?:\/\/schema\.org\//, ''));
const ORG = /(?:Organization|Corporation|Business|Store|Restaurant|Hotel|Agency|Service)$/;
const OFFERING_TYPES = new Set(['Product', 'Service', 'SoftwareApplication', 'ProductGroup']);

function jsonLdNodes(raw: readonly string[]): { node: Json; path: string }[] {
  const out: { node: Json; path: string }[] = [];
  raw.forEach((text, i) => {
    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch {
      return; // Unreadable markup states nothing.
    }
    const add = (v: unknown, path: string, depth: number) => {
      for (const [j, n] of list(v).entries()) {
        if (!isObj(n) || out.length >= 200 || depth > 3) continue;
        const p = Array.isArray(v) ? `${path}[${j}]` : path;
        out.push({ node: n, path: p });
        add(n['@graph'], `${p}.@graph`, depth + 1);
        add(n['mainEntity'], `${p}.mainEntity`, depth + 1);
        add(n['publisher'], `${p}.publisher`, depth + 1);
      }
    };
    add(root, `jsonld[${i}]`, 0);
  });
  return out;
}

/* ------------------------------------------------------------- extract  */

export function extractFacts(page: PageCapture, ctx: ExtractContext): Extraction {
  const facts: WebsiteFact[] = [];
  const withheld: Extraction['withheld'] = { personalEmail: 0, foreignEmail: 0, mobilePhone: 0 };
  const seen = new Set<string>();
  const add = (f: Pick<WebsiteFact, 'field' | 'value' | 'normalized' | 'method' | 'locator'> & Partial<WebsiteFact>) => {
    const key = `${f.field}\u0000${f.normalized}\u0000${f.method === 'structured_data'}`;
    if (!f.value || !f.normalized || seen.has(key)) return;
    seen.add(key);
    facts.push({ url: page.url, page: ctx.page, observedAt: ctx.observedAt, source: 'company_website', ...(ctx.subsidiary && { subsidiary: ctx.subsidiary }), ...f });
  };
  const own = (host: string) => ctx.domains.some((d) => domainMatches(host, hostKey(d)));
  const countedMail = new Set<string>();
  const addEmail = (raw: string, method: WebsiteFact['method'], locator: (v: string) => WebsiteFact['locator']) => {
    for (const m of raw.matchAll(EMAIL_RE)) {
      const value = m[0].toLowerCase();
      if (own(m[2]!) && ROLE_MAILBOX.test(m[1]!)) add({ field: 'email', value, normalized: value, method, locator: locator(value) });
      else if (!countedMail.has(value)) {
        countedMail.add(value);
        withheld[own(m[2]!) ? 'personalEmail' : 'foreignEmail']++;
      }
    }
  };

  const identity = ctx.page === 'legal' || ctx.page === 'contact' || ctx.page === 'about';
  const { lines } = page;
  /** Level of the heading that opened a section about others; 0 outside one. Deeper headings stay inside it. */
  let thirdParty = 0;
  let item: string | undefined;
  const mobiles = new Set<string>();

  lines.forEach(({ text, heading }, i) => {
    const at = (quote: string): WebsiteFact['locator'] => ({ line: i + 1, quote: quote.slice(0, 200) });
    if (heading) {
      if (!thirdParty || heading <= thirdParty) thirdParty = THIRD_PARTY.test(text) && !namesIn(text).length ? heading : 0;
      item = text.slice(0, 120);
    }
    const inlineThird = THIRD_PARTY.test(text.split(':')[0]!) && text.includes(':');
    const foreign = thirdParty > 0 || inlineThird;

    if (!foreign && !NOT_CURRENT.test(text)) {
      // Name: alone on its line, after wording that says who runs the site, beside a register number, or in the copyright line.
      const names = namesIn(text);
      const copyright = /©|\(c\)|copyright/i.test(text);
      const numbered = VAT_RE.test(text) || REGISTERS.some((r) => r.re.test(text));
      for (const name of ACQUIRED.test(text) ? [] : names) {
        const alone = collapse(text.replace(/^[^:]{1,40}:\s*/, '')).length <= name.length + 2;
        const beforeAddress = text.startsWith(name) && POSTAL_LINE.some((re) => re.test(text));
        const labelled = OPERATOR.test(text.slice(0, text.indexOf(name) + 1)) || (names.length === 1 && (numbered || OPERATOR.test(text)));
        if (copyright || (identity && (alone || labelled || beforeAddress)) || (!identity && names.length === 1 && OPERATOR.test(text.slice(0, text.indexOf(name) + 1)))) add({ field: 'registered_name', value: name, normalized: normName(name), method: 'visible_text', locator: at(name) });
      }

      for (const r of REGISTERS) {
        // "VAT registration number: …" is not a company number.
        const m = r.re.exec(r.country ? text : text.replace(VAT_RE, ' ')) ?? labelledAbove(r.re, lines, i);
        if (!m) continue;
        const country = r.country ?? (UK_RE.test(text) || UK_RE.test(lines[i - 1]?.text ?? '') ? 'GB' : undefined);
        // A Swiss UID with a VAT suffix, or a number a more specific register already gave, is not a second one.
        if (!r.country && REGISTERS.some((s) => s.country && s.re.test(text))) continue;
        add({ field: 'registration_number', value: collapse(m[1]!), normalized: m[1]!.toUpperCase().replace(/[^A-Z\d]/g, ''), method: 'visible_text', locator: at(m[0]), authority: r.authority, ...(country && { country }) });
      }
      const vat = VAT_RE.exec(text) ?? labelledAbove(VAT_RE, lines, i);
      if (vat) {
        const v = vat[1]!.toUpperCase().replace(/[^A-Z\d]/g, '');
        const country = VAT_COUNTRIES.has(v.slice(0, 2)) ? (v.startsWith('EL') ? 'GR' : v.startsWith('XI') ? 'GB' : v.slice(0, 2)) : undefined;
        if (country || /^\d{11}$/.test(v)) add({ field: 'vat_number', value: collapse(vat[1]!), normalized: v, method: 'visible_text', locator: at(vat[0]), ...(country && { country }) });
      }

      if (identity) {
        const a = addressAt(lines, i);
        if (a) {
          const c = countriesIn(a.value);
          add({ field: 'address', value: a.value, normalized: normAddress(a.value), method: 'visible_text', locator: { line: a.from + 1, quote: a.value.slice(0, 200) }, ...(c.length === 1 && { country: c[0] }) });
        }
      }

      addEmail(text, 'visible_text', at);

      for (const m of text.matchAll(PHONE_RE)) {
        const n = normPhone(m[2]!);
        if (!n || /fax/i.test(m[0])) continue;
        if (m[1] || MOBILE_NUMBER.test(n)) {
          if (!mobiles.has(n)) withheld.mobilePhone++;
          mobiles.add(n);
        } else if (identity) add({ field: 'phone', value: collapse(m[2]!), normalized: n, method: 'visible_text', locator: at(m[0]) });
      }

      const industry = /^(?:industry|industrie|branche|settore|sector|secteur)\s*:\s*([^:;]{2,100})$/iu.exec(text)?.[1]?.trim();
      if (industry) add({ field: 'industry', value: industry, normalized: normName(industry), method: 'visible_text', locator: at(industry) });
      const modelLabel = /^(?:business model|revenue model|modèle économique|modèle d’affaires|geschäftsmodell|ertragsmodell|modello di business|modello di ricavi|modelo de negocio)\s*:\s*([^:;]{2,100})$/iu.exec(text)?.[1];
      const model = modelLabel && businessModel(modelLabel);
      if (model) add({ field: 'business_model', value: model, normalized: model, method: 'visible_text', locator: at(text) });

      for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        if (MARKET_RE.test(sentence) && !NEGATED.test(sentence)) for (const code of countriesIn(sentence)) add({ field: 'market', value: code, normalized: code, method: 'visible_text', locator: at(sentence) });
      }

      if (ctx.page === 'products' && heading && !modelLabel && !industry && text.length <= 80 && !GENERIC_HEADING.exec(text)?.[0].includes(text) && !/[?!]$/.test(text) && !PRICE_RE.test(text) && !namesIn(text).length && i > firstHeading(lines)) add({ field: 'offering', value: text, normalized: normName(text), method: 'visible_text', locator: at(text) });
    }

    if (!foreign && (ctx.page === 'pricing' || ctx.page === 'products')) {
      const hit = PRICE_RE.exec(text);
      const m = hit && !SAVING.test(text.slice(0, hit.index)) ? hit : null;
      const amount = m ? parseAmount((m[2] ?? m[3])!) : undefined;
      if (m && amount !== undefined) {
        const symbol = (m[1] ?? m[4])!;
        const rest = text.slice(m.index + m[0].length).split(/[,;(]/)[0]!;
        const from = FROM.test(text.slice(0, m.index));
        // The unit follows the amount, or stands alone on the next line ("€29" / "per month").
        const next = lines[i + 1] && !lines[i + 1]!.heading && lines[i + 1]!.text.length <= 40 && !PRICE_RE.test(lines[i + 1]!.text) ? lines[i + 1]!.text : '';
        const tail = PER.test(rest) ? rest : !rest.trim() && PER.test(next) ? next : '';
        const unit = UNITS.filter(([, re]) => re.test(tail)).map(([u]) => u).join('/') || undefined;
        const currency = CURRENCY[symbol]!;
        // In a table the plan stands in the same row; otherwise it is the heading above.
        const row = collapse(text.slice(0, m.index).replace(FROM, ' ').replace(/[\s:–-]+$/, ''));
        const name = /\p{L}{2}/u.test(row) && row.length <= 60 && !PRICE_WORD.test(row) ? row : item && item !== text && !PRICE_RE.test(item) ? item : undefined;
        add({ field: 'price', value: collapse(`${from ? `${FROM.exec(text)![0]} ` : ''}${m[0]}${tail ? ` ${tail.trim()}` : ''}`), normalized: [normName(name ?? ''), amount, currency, unit ?? ''].join('|'), method: 'visible_text', locator: at(m[0]), price: { amount, currency, ...(unit && { unit }), ...(name && { item: name }), ...(from && { from: true as const }) } });
      }
    }
  });

  for (const l of page.links) {
    if (/^mailto:/i.test(l.href)) addEmail(safeDecode(l.href.slice(7)), 'link', () => ({ line: 0, quote: 'mailto link' }));
    else if (/^tel:/i.test(l.href) && identity) {
      const raw = safeDecode(l.href.slice(4));
      const n = normPhone(raw);
      if (n && MOBILE_NUMBER.test(n)) {
        if (!mobiles.has(n)) withheld.mobilePhone++;
        mobiles.add(n);
      } else if (n && !mobiles.has(n)) add({ field: 'phone', value: l.text && normPhone(l.text) ? l.text : raw, normalized: n, method: 'link', locator: { line: 0, quote: 'tel link' } });
    }
  }

  if (page.siteName) add({ field: 'trading_name', value: page.siteName, normalized: normName(page.siteName), method: 'structured_data', locator: { path: 'og:site_name' } });
  for (const { node, path } of jsonLdNodes(page.jsonLd)) {
    const t = types(node);
    const about = str(node['url']) ?? str(node['@id']);
    // Explicit links to another business identify third-party markup.
    if (about) {
      try {
        const address = new URL(about, page.url);
        if (/^https?:$/.test(address.protocol) && !own(address.hostname)) continue;
      } catch {
        continue;
      }
    }
    if (t.some((x) => OFFERING_TYPES.has(x))) {
      const name = str(node['name']);
      if (name) add({ field: 'offering', value: name, normalized: normName(name), method: 'structured_data', locator: { path: `${path}.name` } });
      continue;
    }
    if (!t.some((x) => ORG.test(x))) continue;
    const put = (field: FactField, value: string | undefined, norm: (v: string) => string | undefined, key: string, extra: Partial<WebsiteFact> = {}) => {
      const normalized = value && norm(value);
      if (value && normalized) add({ field, value, normalized, method: 'structured_data', locator: { path: `${path}.${key}` }, ...extra });
    };
    put('registered_name', str(node['legalName']), normName, 'legalName');
    put('trading_name', str(node['name']), normName, 'name');
    const vat = str(node['vatID']);
    const vc = vat?.slice(0, 2).toUpperCase();
    put('vat_number', vat, (v) => v.toUpperCase().replace(/[^A-Z\d]/g, ''), 'vatID', vc && VAT_COUNTRIES.has(vc) ? { country: vc === 'EL' ? 'GR' : vc } : {});
    for (const a of list(node['address'])) {
      if (typeof a === 'string') put('address', str(a), normAddress, 'address');
      else if (isObj(a)) {
        const c = isObj(a['addressCountry']) ? str(a['addressCountry']['name']) : str(a['addressCountry']);
        const code = c && (/^[A-Z]{2}$/.test(c) ? c : countriesIn(c)[0]);
        const town = [str(a['postalCode']), str(a['addressLocality'])].filter(Boolean).join(' ');
        const street = str(a['streetAddress']);
        if (street && town) put('address', [street, town, c].filter(Boolean).join(', '), normAddress, 'address', code ? { country: code } : {});
      }
    }
    const points = [node, ...list(node['contactPoint']).filter(isObj)];
    for (const p of points) {
      const key = p === node ? '' : 'contactPoint.';
      for (const e of list(p['email'])) if (str(e)) addEmail(str(e)!.replace(/^mailto:/i, ''), 'structured_data', () => ({ path: `${path}.${key}email` }));
      for (const x of list(p['telephone'])) put('phone', str(x), normPhone, `${key}telephone`);
    }
    for (const a of list(node['areaServed'])) {
      const v = isObj(a) ? str(a['name']) : str(a);
      for (const code of v ? (/^[A-Z]{2}$/.test(v) ? [v] : countriesIn(v)) : []) put('market', code, (x) => x, 'areaServed');
    }
  }
  return { facts, withheld };
}

/** A value whose label is the line above ("Company number" / "01234567"). */
function labelledAbove(re: RegExp, lines: readonly CapturedLine[], i: number): RegExpExecArray | null {
  const above = lines[i - 1];
  if (!above || above.text.length > 100 || !(above.heading || above.text.endsWith(':'))) return null;
  const m = re.exec(`${above.text} ${lines[i]!.text}`);
  return m && !re.test(above.text) && !lines[i]!.text.includes(m[0]) ? m : null;
}

const firstHeading = (lines: readonly CapturedLine[]) => lines.findIndex((l) => l.heading);

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Street, number, postcode and town, without the country, order-free punctuation or usual abbreviations. */
export function normAddress(s: string): string {
  let t = plain(s).replace(/ß/g, 'ss');
  for (const [name] of countries()) if (t.endsWith(name) && !/[\p{L}\d]/u.test(t[t.length - name.length - 1] ?? ' ')) t = t.slice(0, -name.length);
  t = t.replace(/[\s,]+(?:de|fr|it|es|nl|gb|ch|at|us|ae)$/, '');
  return t
    .replace(/(?<=\p{L})str(?:\.|(?![\p{L}]))/gu, 'strasse')
    .replace(/(?<![\p{L}])st\.?(?=\s*(?:,|$))/gu, 'street')
    .replace(/(?<![\p{L}])rd\.?(?![\p{L}])/gu, 'road')
    .replace(/(?<![\p{L}])ave\.?(?![\p{L}])/gu, 'avenue')
    .replace(/(?<![\p{L}\d])[a-z]{1,2}-(?=\d{4,5})/gu, '')
    .replace(/[^\p{L}\d]+/gu, '');
}

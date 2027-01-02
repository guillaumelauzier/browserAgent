/**
 * Dates and salaries as job boards write them (#362, #365, #366): English,
 * German, French, Italian and Arabic. Pure functions. Whatever cannot be read
 * with certainty stays unknown; nothing here fills a gap with a guess.
 */

export type SalaryPeriod = 'hour' | 'day' | 'week' | 'month' | 'year';

export interface Salary {
  /** The text as published. */
  raw: string;
  min?: number;
  max?: number;
  currency?: string;
  /** `market`: a bare "$" on a Canadian listing. Shown to the owner and never treated as certain. */
  currencyBasis?: 'stated' | 'market';
  period?: SalaryPeriod;
  /** Monthly salaries paid more than 12 times a year ("13 x"), when stated. */
  paymentsPerYear?: number;
}

const DIGITS: Record<string, string> = Object.fromEntries([...'٠١٢٣٤٥٦٧٨٩', ...'۰۱۲۳۴۵۶۷۸۹'].map((d, i) => [d, String(i % 10)]));

/** NFKC, Latin digits, Arabic separators as Latin ones, invisible characters removed, spaces collapsed. */
export function clean(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[٠-٩۰-۹]/g, (d) => DIGITS[d]!)
    .replace(/٬/g, ',')
    .replace(/٫/g, '.')
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
}

/** Lower case, without accents and Arabic hamza or vowel marks, with plain apostrophes. For comparisons only. */
export const fold = (text: string): string => clean(text).normalize('NFKD').replace(/[\u0300-\u036f\u064b-\u0655]/g, '').toLowerCase().replace(/ß/g, 'ss').replace(/[’‘`´]/g, "'");

const CURRENCY: [RegExp, string][] = [
  [/\bCHF\b|\bSFr\.?|\bFr\./i, 'CHF'],
  [/€|\bEUR\b|\beuros?\b/i, 'EUR'],
  [/£|\bGBP\b/i, 'GBP'],
  [/\bAED\b|\bDhs?\b|درهم|د\.إ/i, 'AED'],
  [/\bCAD\b|\bCA\$|\bC\$|\$\s?CA\b/i, 'CAD'],
  [/\bUSD\b|\bUS\$/i, 'USD'],
];

const PERIOD: [RegExp, SalaryPeriod][] = [
  [/\bper hour\b|\ban hour\b|\bhourly\b|\/\s?(?:h|hr|hour|heure|ora|std)\b|\bpro stunde\b|\bstundenlohn\b|\b(?:par|de l)[' ]?heure\b|\ball'?ora\b|في الساعة|بالساعة/i, 'hour'],
  [/\bper day\b|\ba day\b|\bdaily\b|\/\s?day\b|\bpro tag\b|\btagessatz\b|\bpar jour\b|\bal giorno\b/i, 'day'],
  [/\bper week\b|\ba week\b|\bweekly\b|\/\s?week\b|\bpro woche\b|\bpar semaine\b|\ba settimana\b/i, 'week'],
  [/\bper month\b|\ba month\b|\bmonthly\b|\/\s?(?:month|mois|monat|mese|mo)\b|\bpro monat\b|\bmonatlich\b|\bmonatslohn\b|\bpar mois\b|\bmensuel(?:le)?\b|\bal mese\b|\bmensil[ei]\b|شهري|في الشهر/i, 'month'],
  [/\bper (?:year|annum)\b|\ba year\b|\byearly\b|\bannual(?:ly)?\b|\/\s?(?:year|yr|an|jahr|anno)\b|\bp\.\s?a\.|\bpro jahr\b|\bjahrlich\b|\bjahresgehalt\b|\bjahreslohn\b|\bpar an\b|\bannuel(?:le)?\b|\ball'?anno\b|\bannu[ao]\b|\bannui\b|سنوي/i, 'year'],
];

/** "110'000", "45.000", "45 000", "80,000.50", "4,5k" → a number. Undefined when separators are ambiguous. */
export function parseAmount(text: string): number | undefined {
  const m = /^(\d[\d.,'’ ]*?)\s*(k)?$/i.exec(text.trim());
  if (!m) return undefined;
  let s = m[1]!.replace(/['’ ]/g, '');
  const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  if (last >= 0) {
    const sep = s[last]!;
    const other = sep === '.' ? ',' : '.';
    const decimals = s.length - last - 1;
    const grouped = new RegExp(`^\\d{1,3}(?:\\${sep}\\d{3})+$`).test(s);
    if (grouped && !m[2]) s = s.replaceAll(sep, '');
    else if (decimals <= 2 && s.indexOf(sep) === last) s = `${s.slice(0, last).replaceAll(other, '')}.${s.slice(last + 1)}`;
    else return undefined;
  }
  const n = Number(s) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const NUMBER = String.raw`\d{1,3}(?:[.,'’ ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const RANGE = new RegExp(String.raw`(${NUMBER})\s*(k)?(?:\s*(?:[€$£]|\b(?:CHF|EUR|GBP|AED|CAD|USD)\b)?\s*(?:[-–—]|\bto\b|\bbis\b|(?<=\s)à(?=\s)|\ba\b|إلى|الى)\s*[^\d\n]{0,8}?(${NUMBER})\s*(k)?)?`, 'gi');

/** Undefined when the text states no amount ("competitive", "n. V.", "à négocier"): never zero. */
export function parseSalary(input: string | undefined, market?: string): Salary | undefined {
  if (!input?.trim()) return undefined;
  const raw = clean(input).slice(0, 200);
  const flat = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  // "13 x", "x 13", "13 Monatslöhne", "sur 13 mois": how often it is paid, not an amount.
  const times = /\b(1[2-4])\s*(?:x\b|×|monatslohne?n?\b|mensilita\b|mensualites?\b|monatsgehalter\b)|\bsur (1[2-4]) mois\b|\s[x×]\s?(1[2-4])\b/i.exec(flat);
  const text = times ? raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(times[0], ' ') : raw;
  // Several numbers ("40 h/week, CHF 35 per hour"): the one written next to a currency.
  const found = [...text.matchAll(RANGE)];
  const near = found.filter((x) => /[$€£]|\b(?:CHF|EUR|GBP|AED|CAD|USD|SFr|Fr|Dhs?|euros?)\b|درهم/i.test(`${text.slice(Math.max(0, x.index - 5), x.index)} | ${text.slice(x.index + x[0].length, x.index + x[0].length + 6)}`));
  const m = near.length === 1 ? near[0] : found.length === 1 ? found[0] : undefined;
  const out: Salary = { raw };
  if (!m) return out;
  const k = m[2] || m[4] ? 'k' : '';
  const a = parseAmount(m[1]! + (m[3] ? k : (m[2] ?? '')));
  const b = m[3] ? parseAmount(m[3] + (m[4] ?? '')) : undefined;
  if (a === undefined || (m[3] && b === undefined) || (b !== undefined && b < a)) return out;
  const upTo = !m[3] && /\b(?:up to|bis zu|jusqu'?a|fino a)\b|حتى/i.test(flat);
  const from = !m[3] && /\b(?:from|ab|a partir de|des|a partire da|min(?:imum)?)\b/i.test(flat);
  if (!upTo) out.min = a;
  if (b !== undefined) out.max = b;
  else if (upTo || !from) out.max = a;
  const stated = CURRENCY.filter(([re]) => re.test(raw)).map(([, c]) => c);
  if (stated.length === 1) Object.assign(out, { currency: stated[0], currencyBasis: 'stated' });
  else if (!stated.length && raw.includes('$') && market === 'ca') Object.assign(out, { currency: 'CAD', currencyBasis: 'market' });
  const periods = [...new Set(PERIOD.filter(([re]) => re.test(flat) || re.test(raw)).map(([, p]) => p))];
  if (periods.length === 1) out.period = periods[0]!;
  if (times) out.paymentsPerYear = Number(times[1] ?? times[2] ?? times[3]);
  return out;
}

/**
 * Yearly amount, only when period and currency are certain. A monthly salary
 * without a stated number of payments counts 12 (`assumed`).
 */
export function yearly(s: Salary | undefined): { min?: number; max?: number; currency: string; assumed: boolean } | undefined {
  if (!s?.currency || !s.period || (s.min === undefined && s.max === undefined)) return undefined;
  const factor = s.period === 'year' ? 1 : s.period === 'month' ? (s.paymentsPerYear ?? 12) : undefined;
  // Hours, days and weeks depend on a workload the listing rarely states.
  if (!factor) return undefined;
  return {
    ...(s.min !== undefined && { min: s.min * factor }), ...(s.max !== undefined && { max: s.max * factor }),
    currency: s.currency, assumed: s.currencyBasis !== 'stated' || (s.period === 'month' && !s.paymentsPerYear),
  };
}

const MONTHS: string[][] = [
  ['january', 'jan', 'januar', 'janvier', 'janv', 'gennaio', 'gen', 'يناير'],
  ['february', 'feb', 'februar', 'fevrier', 'fevr', 'febbraio', 'فبراير'],
  ['march', 'mar', 'marz', 'maerz', 'mars', 'marzo', 'مارس'],
  ['april', 'apr', 'avril', 'avr', 'aprile', 'ابريل', 'أبريل'],
  ['may', 'mai', 'maggio', 'mag', 'مايو'],
  ['june', 'jun', 'juni', 'juin', 'giugno', 'giu', 'يونيو'],
  ['july', 'jul', 'juli', 'juillet', 'juil', 'luglio', 'lug', 'يوليو'],
  ['august', 'aug', 'aout', 'agosto', 'ago', 'اغسطس', 'أغسطس'],
  ['september', 'sep', 'sept', 'septembre', 'settembre', 'set', 'سبتمبر'],
  ['october', 'oct', 'oktober', 'okt', 'octobre', 'ottobre', 'ott', 'اكتوبر', 'أكتوبر'],
  ['november', 'nov', 'novembre', 'نوفمبر'],
  ['december', 'dec', 'dezember', 'dez', 'decembre', 'dicembre', 'dic', 'ديسمبر'],
].map((names) => names.map(fold));

const iso = (y: number, m: number, d: number): string | undefined => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y < 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : undefined;
};

/**
 * A calendar date (`YYYY-MM-DD`), or undefined. "03/04/2027" is read day first,
 * except in North American locales, where it is ambiguous and stays unread.
 */
export function parseDate(input: string | undefined, locale = ''): string | undefined {
  if (!input) return undefined;
  const text = fold(input);
  let m = /\b(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(text);
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!);
  m = /(?<!\d)(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})(?!\d)/.exec(text);
  if (m) return iso(+m[3]!, +m[2]!, +m[1]!);
  m = /(?<!\d)(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?!\d)/.exec(text);
  if (m) {
    const [a, b, y] = [+m[1]!, +m[2]!, +m[3]!];
    const northAmerican = /-(?:us|ca)(?:$|-)/i.test(locale);
    if (northAmerican && a !== b && a <= 12 && b <= 12) return undefined;
    return a > 12 || !northAmerican ? iso(y, b, a) : iso(y, a, b);
  }
  const month = (w: string) => MONTHS.findIndex((names) => names.includes(w)) + 1;
  m = /(?<!\d)(\d{1,2})(?:\.|st|nd|rd|th|er)?\s+(?:de\s+)?(\p{L}+)\.?,?\s+(\d{4})(?!\d)/u.exec(text);
  if (m && month(m[2]!)) return iso(+m[3]!, month(m[2]!), +m[1]!);
  m = /(\p{L}+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/u.exec(text);
  if (m && month(m[1]!)) return iso(+m[3]!, month(m[1]!), +m[2]!);
  return undefined;
}

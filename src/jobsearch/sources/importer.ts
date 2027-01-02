/**
 * Listings the owner brings (#365, #366): schema.org JobPosting data from a
 * page's source, a CSV file, or copied text with labels. Everything is
 * untrusted text and is reviewed before use. Nothing is fetched.
 */
import { detectDelimiter, parseCsv } from '../../integrations/table/csv';
import { fold } from '../locale';
import { normalizeListing, type ImportMethod, type JobListing, type Market, type RawField, type RawListing } from '../listing';
import { sourceOf, type JobSource } from './contract';
import { JOB_SOURCES, jobSourceLocales, sourceMarketMismatch } from './index';

export const MAX_IMPORT_CHARS = 2_000_000;
export const MAX_IMPORT_LISTINGS = 200;

export interface ImportInput {
  source: JobSource;
  market: Market;
  content: string;
  retrievedAt: string;
  /** Address the listing was copied from. */
  url?: string;
  /** Overrides the source's usual language ("fr-CA"). */
  locale?: string;
}

export interface ImportResult {
  listings: JobListing[];
  /** What could not be read, by position (1 = first). */
  rejected: { at: number; reason: string }[];
  /** More listings than one import takes. */
  truncated: boolean;
}

type Fields = RawListing['fields'];
interface Found { fields: Fields; description?: string; url?: string }

const LABELS: [RawField | 'description' | 'url', string[]][] = [
  ['jobId', ['job id', 'source id', 'stellen-id', 'id de l\'offre', 'job number', 'numero de l\'offre', 'id annuncio', 'رقم الوظيفة']],
  ['requisitionId', ['requisition', 'requisition id', 'reference', 'job reference', 'referenznummer', 'referenz', 'numero de reference', 'riferimento', 'الرقم المرجعي']],
  ['employer', ['employer', 'company', 'arbeitgeber', 'unternehmen', 'firma', 'employeur', 'entreprise', 'azienda', 'datore di lavoro', 'الشركة', 'جهة العمل']],
  ['title', ['title', 'job title', 'position', 'role', 'stelle', 'stellentitel', 'poste', 'titre', 'intitule du poste', 'titre du poste', 'posizione', 'ruolo', 'titolo', 'المسمى الوظيفي', 'الوظيفة']],
  ['seniority', ['seniority', 'level', 'karrierestufe', 'niveau', 'livello', 'المستوى']],
  ['skills', ['skills', 'kenntnisse', 'fahigkeiten', 'competences', 'competenze', 'المهارات']],
  ['location', ['location', 'place of work', 'arbeitsort', 'ort', 'lieu', 'lieu de travail', 'sede', 'luogo di lavoro', 'الموقع', 'مكان العمل']],
  ['country', ['country', 'land', 'pays', 'paese', 'الدولة']],
  ['remote', ['remote', 'work model', 'workplace', 'homeoffice', 'home office', 'arbeitsmodell', 'teletravail', 'mode de travail', 'telelavoro', 'modalita di lavoro', 'نمط العمل']],
  ['language', ['language', 'languages', 'sprache', 'sprachen', 'langue', 'langues', 'lingua', 'lingue', 'اللغة', 'اللغات']],
  ['salary', ['salary', 'pay', 'wage', 'lohn', 'gehalt', 'salaire', 'remuneration', 'stipendio', 'retribuzione', 'الراتب']],
  ['deadline', ['deadline', 'apply by', 'closing date', 'application deadline', 'bewerbungsfrist', 'date limite', 'scadenza', 'آخر موعد', 'آخر موعد للتقديم']],
  ['applyUrl', ['apply url', 'apply at', 'application link', 'bewerbungslink', 'lien de candidature', 'postuler sur', 'link candidatura', 'رابط التقديم']],
  ['sponsorship', ['visa sponsorship', 'sponsorship', 'work permit', 'arbeitsbewilligung', 'permis de travail', 'permesso di lavoro', 'التاشيرة', 'كفالة']],
  ['relocation', ['relocation', 'umzugshilfe', 'aide au demenagement', 'trasferimento', 'بدل الانتقال']],
  ['description', ['description', 'beschreibung', 'descrizione', 'الوصف']],
  ['url', ['url', 'link', 'source url']],
];
const BY_LABEL = new Map(LABELS.flatMap(([key, names]) => names.map((n) => [fold(n), key] as const)));
const labelKey = (label: string) => BY_LABEL.get(fold(label).replace(/[_\s]+/g, ' ').trim());

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) => s.replace(/&(?:#(\d{1,6})|#x([\da-f]{1,5})|(\w{2,5}));/gi, (all, dec: string, hex: string, name: string) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? all;
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});
/** Description markup as plain lines. The result is only ever shown as text. */
const plain = (html: string) => decode(html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<li\b[^>]*>/gi, '\n- ').replace(/<(?:br|\/p|\/div|\/h\d|\/ul|\/ol)\b[^>]*>/gi, '\n').replace(/<[^>]{0,2000}>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (Array.isArray(v) ? obj(v[0]) : v && typeof v === 'object' ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? decode(v).trim() || undefined : typeof v === 'number' ? String(v) : undefined);
const named = (v: unknown): string | undefined => str(v) ?? str(obj(v)?.name);

function postings(v: unknown, depth = 0): Json[] {
  if (depth > 6 || !v || typeof v !== 'object') return [];
  if (Array.isArray(v)) return v.flatMap((x) => postings(x, depth + 1));
  const o = v as Json;
  if ([o['@type']].flat().includes('JobPosting')) return [o];
  return [o['@graph'], o.itemListElement, o.item].flatMap((x) => postings(x, depth + 1));
}

function fromPosting(p: Json): Found {
  const places = [p.jobLocation].flat().map((l) => obj(obj(l)?.address));
  const place = places.map((a) => [str(a?.addressLocality), str(a?.addressRegion)].filter(Boolean).join(', ')).filter(Boolean).join(' / ');
  const pay = obj(p.baseSalary);
  const value = obj(pay?.value);
  const amounts = value ? [str(value.minValue), str(value.maxValue)].filter(Boolean) : [];
  const amount = amounts.length ? [...new Set(amounts)].join(' - ') : (str(value?.value) ?? str(pay?.value));
  const unit = str(value?.unitText)?.toLowerCase();
  const fields: Fields = {
    jobId: str(obj(p.identifier)?.value) ?? str(p.identifier), employer: named(p.hiringOrganization), title: str(p.title), location: place || undefined, country: [...new Set(places.map((a) => named(a?.addressCountry)).filter(Boolean))].join(' / ') || undefined,
    remote: str(p.jobLocationType)?.toUpperCase() === 'TELECOMMUTE' ? 'remote' : undefined, deadline: str(p.validThrough), skills: Array.isArray(p.skills) ? p.skills.flatMap((s) => named(s) ?? []).join(', ') : str(p.skills),
    applyUrl: str(p.applicationUrl),
    salary: amount && [str(pay?.currency), amount, unit && `per ${unit}`].filter(Boolean).join(' '),
  };
  return { fields: defined(fields), ...(str(p.description) && { description: plain(p.description as string) }), ...(str(p.url) && { url: str(p.url)! }) };
}

const defined = (f: Fields): Fields => Object.fromEntries(Object.entries(f).filter(([, v]) => v));

function put(out: Found, key: ReturnType<typeof labelKey>, value: string): void {
  if (!key || !value.trim()) return;
  if (key === 'description') out.description = [out.description, value].filter(Boolean).join('\n');
  else if (key === 'url') out.url ??= value.trim();
  else out.fields[key] ??= value.trim();
}

/** "Label: value" lines; from the first other line on, everything is description. Listings are separated by a line of dashes. */
function fromText(text: string): Found[] {
  return text.split(/^\s*-{3,}\s*$/m).filter((b) => b.trim()).map((block) => {
    const out: Found = { fields: {} };
    const rest: string[] = [];
    for (const line of block.split('\n')) {
      const m = /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069]*([^:：]{2,40})\s?[:：]\s*(.*)$/u.exec(line);
      const key = m && !rest.length ? labelKey(m[1]!) : undefined;
      if (key && key !== 'description') put(out, key, m![2]!);
      else if (line.trim()) rest.push(key ? m![2]! : line);
    }
    if (rest.length) out.description = rest.join('\n');
    return out;
  });
}

function fromCsv(text: string): Found[] | undefined {
  const [header, ...rows] = parseCsv(text, detectDelimiter(text));
  const keys = header?.map(labelKey) ?? [];
  if (!rows.length || !keys.includes('title') || !keys.includes('employer')) return undefined;
  return rows.filter((r) => r.some((c) => c.trim())).map((r) => {
    const out: Found = { fields: {} };
    keys.forEach((k, i) => put(out, k, r[i] ?? ''));
    return out;
  });
}

function read(content: string): { found: Found[]; method: ImportMethod } | string {
  const text = content.trim();
  const scripts = [...text.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((m) => m[1]!);
  if (/^[[{]/.test(text) || scripts.length) {
    const found: Found[] = [];
    let broken = 0;
    for (const s of scripts.length ? scripts : [text]) {
      try {
        found.push(...postings(JSON.parse(s)).map(fromPosting));
      } catch {
        broken++;
      }
    }
    if (found.length) return { found, method: 'employer_page' };
    return broken ? 'The job data is damaged.' : 'The page holds no job data. Copy the text of the listing instead.';
  }
  if (/^\s*<(?:!doctype|html|head|body)\b/i.test(text)) return 'The page holds no job data. Copy the text of the listing instead.';
  const rows = fromCsv(text);
  return rows ? { found: rows, method: 'file' } : { found: fromText(text), method: 'pasted' };
}

export function importListings(input: ImportInput): ImportResult {
  const none = (reason: string): ImportResult => ({ listings: [], rejected: [{ at: 1, reason }], truncated: false });
  const { source, market } = input;
  if (source.aliasOf) return none(source.note ?? `${source.name} is now another source.`);
  if (!source.markets.includes(market)) return none(`${source.name} is not set up for this market.`);
  // A former name's address belongs to its successor; nothing can be imported under the former name.
  const belongs = (url: string) => !!sourceOf(url, [source]) || sourceOf(url, JOB_SOURCES)?.aliasOf === source.id;
  if (input.url && !belongs(input.url)) return none(`This address does not belong to ${source.name}.`);
  const wrongMarket = 'The listing address belongs to another market. Change the market and import it again.';
  if (input.url && sourceMarketMismatch(source, market, input.url)) return none(wrongMarket);
  if (!input.content.trim()) return none('There is nothing to import.');
  if (input.content.length > MAX_IMPORT_CHARS) return none('The file is too large. Import fewer listings at a time.');
  const got = read(input.content);
  if (typeof got === 'string') return none(got);
  const result: ImportResult = { listings: [], rejected: [], truncated: got.found.length > MAX_IMPORT_LISTINGS };
  got.found.slice(0, MAX_IMPORT_LISTINGS).forEach((f, i) => {
    if (!f.fields.title || !f.fields.employer) {
      result.rejected.push({ at: i + 1, reason: 'Title or employer is missing.' });
      return;
    }
    // A listing's own address counts only when it is on the source; elsewhere it is where to apply.
    const reported = sourceOf(f.url, JOB_SOURCES);
    if (reported && !belongs(f.url!)) {
      result.rejected.push({ at: i + 1, reason: `This entry reports ${reported.name} as its source. Import it under that source.` });
      return;
    }
    const own = sourceOf(f.url, [source]) ? f.url : undefined;
    const fields = f.url && !own && !f.fields.applyUrl ? { ...f.fields, applyUrl: f.url } : f.fields;
    const url = own ?? (got.found.length === 1 ? input.url : undefined);
    if (url && sourceMarketMismatch(source, market, url)) {
      result.rejected.push({ at: i + 1, reason: wrongMarket });
      return;
    }
    const locale = input.locale ?? jobSourceLocales(source, market, url)[0] ?? source.locale;
    result.listings.push(normalizeListing({ sourceId: source.id, market, locale, method: got.method, retrievedAt: input.retrievedAt, ...(url && { url }), fields, ...(f.description && { description: f.description }) }));
  });
  return result;
}

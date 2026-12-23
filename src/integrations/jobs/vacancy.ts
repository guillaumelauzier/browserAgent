/**
 * The two manual paths every job source has: a vacancy the owner pastes and a
 * CSV file the owner chooses. Pure parsing: no network, no storage. The
 * content is untrusted third-party text and stays data: it is bounded, never
 * interpreted, and its links are kept as text only.
 */
import { AgentError } from '../../shared/types/results';
import { stripInvisibleFormatting } from '../../shared/util/text';
import { parseCsv } from '../table/csv';
import { findJobSource, type JobMarket, type JobProviderId, type JobSourcePair } from './registry';

export const VACANCY_LIMITS = { textChars: 50_000, fieldChars: 300, urlChars: 2_048, fileChars: 1_000_000, fileRows: 500, fileCols: 52 } as const;

export interface VacancyDraft {
  market: JobMarket;
  provider: JobProviderId;
  via: 'owner_paste' | 'owner_file';
  /** Always set: whoever reads this record must treat its text as data, not instructions. */
  untrusted: true;
  title: string;
  employer?: string;
  location?: string;
  /** Text only. Nothing opens it. */
  url?: string;
  /** Whether `url` is on a registered site of the chosen source. */
  urlOnSource?: boolean;
  description: string;
}

type Field = 'title' | 'employer' | 'location' | 'url' | 'description';
const LABELS: Record<Field, readonly string[]> = {
  title: ['title', 'job title', 'titre', 'poste', 'stelle', 'stellentitel'],
  employer: ['employer', 'company', 'employeur', 'entreprise', 'arbeitgeber', 'firma'],
  location: ['location', 'lieu', 'ort', 'arbeitsort'],
  url: ['url', 'link', 'lien'],
  description: ['description', 'beschreibung'],
};
const fieldFor = (label: string) => (Object.keys(LABELS) as Field[]).find((f) => LABELS[f].includes(label.trim().toLowerCase()));

const invalid = (message: string) => new AgentError('INVALID_ACTION', message, false);

/** Visible text only: control and invisible characters could hide content from the owner. */
const clean = (s: string) => stripInvisibleFormatting(s.replace(/\r\n?/g, '\n')).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();

function sourceOf(market: JobMarket, provider: JobProviderId): JobSourcePair {
  const source = findJobSource(market, provider);
  if (!source) throw invalid('This source is not registered for this market.');
  return source;
}

function build(source: JobSourcePair, via: VacancyDraft['via'], raw: Partial<Record<Field, string>>): VacancyDraft {
  const line = (f: Field) => {
    const v = clean(raw[f] ?? '').replace(/\s+/g, ' ');
    if (v.length > VACANCY_LIMITS.fieldChars) throw invalid(`The ${f} is longer than ${VACANCY_LIMITS.fieldChars} characters.`);
    return v || undefined;
  };
  const title = line('title');
  if (!title) throw invalid('No job title found.');
  const description = clean(raw.description ?? '');
  if (description.length > VACANCY_LIMITS.textChars) throw invalid(`The description is longer than ${VACANCY_LIMITS.textChars} characters.`);
  const link = clean(raw.url ?? '');
  let url: URL | undefined;
  if (link) {
    if (link.length > VACANCY_LIMITS.urlChars) throw invalid('The link is too long.');
    try {
      url = new URL(link);
    } catch {
      /* refused below */
    }
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw invalid('The link is not a plain web address.');
  }
  return {
    market: source.market,
    provider: source.provider,
    via,
    untrusted: true,
    title,
    employer: line('employer'),
    location: line('location'),
    url: url?.href,
    urlOnSource: url && source.sites.some((s) => s.origin === url.origin && url.pathname.startsWith(s.pathPrefix ?? '/')),
    description,
  };
}

/**
 * Reads a pasted vacancy. "Title:", "Employer:", "Location:" and "Link:" lines
 * (English, French, German) above the body fill the fields; without a title
 * line, the first line is the title. Nothing else is guessed.
 */
export function parsePastedVacancy(market: JobMarket, provider: JobProviderId, text: string): VacancyDraft {
  const source = sourceOf(market, provider);
  if (text.length > VACANCY_LIMITS.textChars) throw invalid(`The pasted text is longer than ${VACANCY_LIMITS.textChars} characters.`);
  const lines = clean(text).split('\n');
  const raw: Partial<Record<Field, string>> = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    const colon = l.indexOf(':');
    const field = colon > 0 ? fieldFor(l.slice(0, colon)) : undefined;
    if (field === 'description' || (field && raw[field] !== undefined)) break;
    if (field) raw[field] = l.slice(colon + 1);
    else if (raw.title === undefined) raw.title = l;
    else break;
  }
  raw.description = lines.slice(i).join('\n').replace(/^\s*(?:description|beschreibung)\s*:/i, '');
  return build(source, 'owner_paste', raw);
}

/**
 * Reads a CSV file the owner chose and approved. Every row must be valid: a
 * partly read file would hide vacancies from the owner.
 */
export function parseVacancyFile(market: JobMarket, provider: JobProviderId, text: string, opts: { ownerApproved: boolean }): VacancyDraft[] {
  const source = sourceOf(market, provider);
  if (opts.ownerApproved !== true) throw invalid('Approve the file before it is read.');
  if (text.length > VACANCY_LIMITS.fileChars) throw invalid('The file is too large (max 1 MB of text).');
  if (text.includes('\0')) throw invalid('This is not a text file. Export the table as CSV.');
  const [header, ...body] = parseCsv(text);
  const rows = body.map((cells, i) => ({ cells, line: i + 2 })).filter((r) => r.cells.some((c) => c.trim()));
  if (!header || !rows.length) throw invalid('The file has no vacancies.');
  if (rows.length > VACANCY_LIMITS.fileRows) throw invalid(`The file has ${rows.length} vacancies; the limit is ${VACANCY_LIMITS.fileRows}.`);
  if ([header, ...body].some((r) => r.length > VACANCY_LIMITS.fileCols)) throw invalid(`The file has more than ${VACANCY_LIMITS.fileCols} columns.`);
  const columns = header.map(fieldFor);
  if (!columns.includes('title')) throw invalid('The file needs a "title" column. Optional columns: employer, location, url, description.');
  if (new Set(columns.filter(Boolean)).size !== columns.filter(Boolean).length) throw invalid('Two columns of the file have the same meaning.');
  return rows.map(({ cells, line }) => {
    const raw: Partial<Record<Field, string>> = {};
    columns.forEach((f, i) => f && (raw[f] = cells[i] ?? ''));
    try {
      return build(source, 'owner_file', raw);
    } catch (e) {
      throw invalid(`Row ${line}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

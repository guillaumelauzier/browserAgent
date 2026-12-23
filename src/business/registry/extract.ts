/**
 * The pilot source (#368): an official register extract, as a CSV file that the
 * owner supplies. Nothing is downloaded. Only the mapped columns are read, so a
 * file that also lists directors or addresses gives none of them away.
 */
import { parseCsv } from '../../integrations/table/csv';
import { registrationKey } from '../compare';
import type { RegistrationState } from '../types';
import { compareNames, nameWords } from './names';
import type { RegistryAdapter, RegistryEntry, RegistryReply, RegistrySource } from './source';

export const EXTRACT_LIMITS = { bytes: 20_000_000, rows: 200_000, candidates: 10 } as const;

export interface ExtractColumns {
  number: string;
  legalName: string;
  status?: string;
  /** ISO dates only. */
  statusSince?: string;
  formerName?: string;
  /** ISO 3166-1 alpha-2 codes only. */
  country?: string;
}

export interface ExtractInput {
  source: RegistrySource;
  text: string;
  columns: ExtractColumns;
  /** The register's own status words, lower case. A word that is missing here is reported, not guessed. */
  statuses: Readonly<Record<string, RegistrationState>>;
  /** As printed on the extract. */
  sourceVersion: string;
  /** The date the extract describes. */
  asOf: number;
  now: number;
}

export type ExtractResult = { ok: true; adapter: RegistryAdapter; rows: number; skipped: number } | { ok: false; error: string };

const isoDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

export function openExtract(input: ExtractInput): ExtractResult {
  const { source, columns } = input;
  const fail = (error: string): ExtractResult => ({ ok: false, error });
  if (source.access !== 'official_extract') return fail('This source is not approved as an extract.');
  if (!input.sourceVersion.trim()) return fail('The version of the extract is missing.');
  if (!Number.isFinite(input.asOf) || input.asOf <= 0 || input.asOf > input.now) return fail('The date of the extract is missing or in the future.');
  if (input.text.length > EXTRACT_LIMITS.bytes) return fail('The extract is too large.');

  const [head, ...body] = parseCsv(input.text);
  if (!head || !body.length) return fail('The extract has no rows.');
  if (body.length > EXTRACT_LIMITS.rows) return fail('The extract has too many rows.');
  const header = head.map((h) => h.trim());
  const at: Partial<Record<keyof ExtractColumns, number>> = {};
  for (const [key, name] of Object.entries(columns) as [keyof ExtractColumns, string | undefined][]) {
    if (name === undefined) continue;
    const i = header.indexOf(name);
    if (i < 0) return fail(`The extract has no column "${name}".`);
    if (header.lastIndexOf(name) !== i) return fail(`The extract has more than one column "${name}".`);
    at[key] = i;
  }

  const byNumber = new Map<string, RegistryEntry[]>();
  const byWord = new Map<string, RegistryEntry[]>();
  const push = (m: Map<string, RegistryEntry[]>, k: string, e: RegistryEntry) => void (m.get(k)?.push(e) ?? m.set(k, [e]));
  const keyOf = (number: string) => registrationKey({ authority: source.authority, jurisdiction: source.jurisdiction, number }) ?? '';
  let rows = 0;
  body.forEach((row, i) => {
    const cell = (k: keyof ExtractColumns): string => (at[k] === undefined ? '' : (row[at[k]] ?? '').trim());
    const [number, legalName] = [cell('number'), cell('legalName')];
    // A row of another width has shifted cells: reading it could join the wrong company.
    if (!number || !legalName || row.length !== header.length) return;
    rows++;
    const notes: string[] = [];
    const entry: RegistryEntry = {
      registration: { authority: source.authority, jurisdiction: source.jurisdiction, number },
      legalName,
      formerNames: cell('formerName') ? [{ name: cell('formerName') }] : [],
      locator: `row ${i + 2}`,
      notes,
    };
    const word = cell('status');
    const state = Object.hasOwn(input.statuses, word.toLowerCase()) ? input.statuses[word.toLowerCase()] : undefined;
    if (state) {
      const since = cell('statusSince');
      entry.status = { state, ...(isoDate(since) ? { since } : {}) };
      if (since && !isoDate(since)) notes.push('status_date_not_understood');
    } else if (word) notes.push('status_not_understood');
    const country = cell('country');
    if (/^[A-Z]{2}$/.test(country)) entry.country = country;
    else if (country) notes.push('country_not_understood');
    push(byNumber, keyOf(number), entry);
    for (const w of new Set([legalName, ...entry.formerNames.map((f) => f.name)].flatMap(nameWords))) push(byWord, w, entry);
  });
  if (!rows) return fail('The extract has no usable rows.');

  const RANK = { same: 0, legal_form_differs: 1, similar: 2, different: 3 } as const;
  const find = (q: { number: string } | { name: string }): RegistryEntry[] => {
    if ('number' in q) return byNumber.get(keyOf(q.number)) ?? [];
    // Names are found through a shared word, so a typo in a one-word name is missed.
    const hits = new Set(nameWords(q.name).flatMap((w) => byWord.get(w) ?? []));
    return [...hits]
      .map((e) => ({ e, rank: Math.min(...[e.legalName, ...e.formerNames.map((f) => f.name)].map((n) => RANK[compareNames(q.name, n)])) }))
      .filter((x) => x.rank < RANK.different)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, EXTRACT_LIMITS.candidates)
      .map((x) => x.e);
  };
  const adapter: RegistryAdapter = {
    source,
    find: async (q): Promise<RegistryReply> => ({ sourceVersion: input.sourceVersion, asOf: input.asOf, entries: structuredClone(find(q)) }),
  };
  return { ok: true, adapter, rows, skipped: body.length - rows };
}

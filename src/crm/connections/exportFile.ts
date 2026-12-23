/**
 * Reading the connections export the owner picked (#358). Runs in the side
 * panel, which holds the file: the head of the file proposes a mapping for
 * the owner to check, then the rows are streamed in bounded batches. Nothing
 * is stored or requested here.
 */
import { normHeader } from '../../jobs/columns';
import { AgentError } from '../../shared/types/results';
import { normalizeProfileUrl } from '../profileUrl';
import { CsvStream, DELIMITERS, type CsvProblem, type CsvRecord, type Delimiter } from './csvStream';

/** What a column of the export may be mapped to. Anything else in the file is not read. */
export const IMPORT_FIELDS = ['firstName', 'lastName', 'name', 'crmId', 'profileUrl', 'email', 'phone', 'company', 'role', 'location', 'website'] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Export field → 0-based column. */
export type ImportMapping = Partial<Record<ImportField, number>>;

/** One row of the file under the owner's mapping. Only non-blank values are carried. */
export interface ImportRow {
  line: number;
  values: Partial<Record<ImportField, string>>;
  problem?: CsvProblem;
}

export const ROWS_PER_BATCH = 500;
const HEAD_BYTES = 65_536;
const MAX_HEAD_RECORDS = 50;
const MAX_COLUMNS = 100;

/**
 * Header names recognised as they are (English, French, German), compared
 * without case. Any other name is left for the owner to map.
 */
const HEADER_NAMES: Record<ImportField, readonly string[]> = {
  firstName: ['first name', 'given name', 'prénom', 'vorname'],
  lastName: ['last name', 'surname', 'family name', 'nom', 'nom de famille', 'nachname'],
  name: ['full name', 'name', 'nom complet', 'vollständiger name'],
  crmId: ['crm id', 'contact id', 'record id', 'identifiant crm', 'crm-id'],
  profileUrl: ['url', 'profile url', 'linkedin', 'linkedin url', 'linkedin profile', 'url du profil', 'profil linkedin', 'profil-url', 'linkedin-profil'],
  email: ['email address', 'e-mail address', 'email', 'e-mail', 'adresse e-mail', 'adresse email', 'e-mail-adresse'],
  phone: ['phone', 'phone number', 'telephone', 'téléphone', 'numéro de téléphone', 'telefon', 'telefonnummer'],
  company: ['company', 'organization', 'entreprise', 'société', 'unternehmen', 'firma'],
  role: ['position', 'job title', 'title', 'poste', 'fonction', 'stelle', 'berufsbezeichnung'],
  location: ['location', 'lieu', 'localisation', 'standort', 'ort'],
  website: ['website', 'site web', 'webseite'],
};

export interface ExportInspection {
  delimiter: Delimiter;
  /** Records before the header (the export's notes). */
  headerIndex: number;
  headers: string[];
  /** Recognised columns; a name found twice is not mapped. */
  mapping: ImportMapping;
  /** The first rows, to check the mapping against. */
  sample: string[][];
}

/** The part of `File` used here. */
export interface ExportFile {
  readonly name: string;
  readonly lastModified: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
  stream(): ReadableStream<Uint8Array>;
}

const MANUAL = 'You can still add contacts to the worksheet by hand and use Import from sheet.';
export const unsupported = (why: string) => new AgentError('INVALID_ACTION', `${why} ${MANUAL}`, false, { kind: 'unsupported_export' });

const notUtf8 = () => unsupported('This file is not UTF-8 text. Save it as “CSV UTF-8” and choose it again.');

export function suggestImportMapping(headers: readonly string[]): ImportMapping {
  const norm = headers.map((h) => normHeader(h.normalize('NFC')));
  const out: ImportMapping = {};
  for (const field of IMPORT_FIELDS) {
    const hits = norm.flatMap((h, i) => (HEADER_NAMES[field].includes(h) ? [i] : []));
    if (hits.length === 1) out[field] = hits[0]!;
  }
  return out;
}

const hasIdentity = (m: ImportMapping) => m.profileUrl !== undefined || m.crmId !== undefined;

/** Why the owner's mapping cannot be used yet, if it cannot. */
export function mappingProblem(m: ImportMapping, columns: number): string | undefined {
  const used = Object.values(m);
  if (used.some((c) => !Number.isInteger(c) || c < 0 || c >= columns)) return 'A mapped column is not in this file.';
  if (new Set(used).size !== used.length) return 'Two fields use the same column.';
  if (!hasIdentity(m)) return 'Choose the column that holds the profile link or the CRM ID.';
  return undefined;
}

/** Finds the delimiter, the header row and a mapping proposal from the first part of the file. */
export function inspectHead(text: string, complete: boolean): ExportInspection {
  let best: (ExportInspection & { score: number }) | undefined;
  for (const delimiter of DELIMITERS) {
    const records: CsvRecord[] = [];
    const csv = new CsvStream(delimiter, (r) => records.length < MAX_HEAD_RECORDS && records.push(r));
    csv.push(text);
    if (complete) csv.end();
    let known = { i: -1, n: 1 };
    let widest = { i: -1, n: 1 };
    records.forEach((r, i) => {
      if (r.problem || r.cells.length > MAX_COLUMNS) return;
      const filled = r.cells.filter((c) => c.trim()).length;
      if (filled > widest.n) widest = { i, n: filled };
      const m = suggestImportMapping(r.cells);
      const n = Object.keys(m).length;
      if (hasIdentity(m) && n > known.n) known = { i, n };
    });
    const i = known.i >= 0 ? known.i : widest.i;
    if (i < 0) continue;
    const headers = records[i]!.cells.map((h) => h.trim());
    const rows = records.slice(i + 1).filter((r) => !r.problem);
    // Without a known header name, a column of profile links must be there for the owner to point at.
    if (known.i < 0 && !rows.some((r) => r.cells.some((c) => normalizeProfileUrl(c).ok))) continue;
    const score = known.i >= 0 ? 1_000 + known.n : widest.n;
    if (!best || score > best.score) best = { score, delimiter, headerIndex: i, headers, mapping: suggestImportMapping(headers), sample: rows.slice(0, 3).map((r) => r.cells.slice(0, headers.length).map((c) => c.slice(0, 200))) };
  }
  if (!best) throw unsupported('No profile link or CRM ID column was found in this file, so its rows cannot be matched to contacts.');
  const { score: _score, ...inspection } = best;
  return inspection;
}

export async function inspectExport(file: ExportFile): Promise<ExportInspection> {
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES + 1).arrayBuffer());
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4) throw unsupported('This is an archive or a workbook, not a CSV file. Unpack it and choose the connections CSV inside.');
  if (head.includes(0)) throw notUtf8();
  const complete = head.length <= HEAD_BYTES;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: !complete });
  } catch {
    throw notUtf8();
  }
  if (!text.trim()) throw unsupported('This file is empty.');
  return inspectHead(text, complete);
}

export interface ReadStats {
  rows: number;
  chunks: number;
  blankLines: number;
}

/**
 * Streams the rows after the header to `onRows`, at most `ROWS_PER_BATCH` at
 * a time, waiting for each batch to be taken before reading on.
 */
export async function readExport(file: ExportFile, inspection: ExportInspection, mapping: ImportMapping, onRows: (rows: ImportRow[]) => Promise<void>, signal?: AbortSignal): Promise<ReadStats> {
  const problem = mappingProblem(mapping, inspection.headers.length);
  if (problem) throw new AgentError('INVALID_ACTION', problem, false);
  const columns = Object.entries(mapping) as [ImportField, number][];
  const stats: ReadStats = { rows: 0, chunks: 0, blankLines: 0 };
  let ready: ImportRow[] = [];
  let index = 0;
  const csv = new CsvStream(inspection.delimiter, (r) => {
    const i = index++;
    if (i < inspection.headerIndex) return;
    if (i === inspection.headerIndex) {
      if (r.cells.length !== inspection.headers.length || r.cells.some((c, k) => c.trim() !== inspection.headers[k])) throw new AgentError('INVALID_STATE', 'The file changed since it was chosen. Choose it again.', false);
      csv.columns = r.cells.length;
      return;
    }
    const values: ImportRow['values'] = {};
    if (!r.problem) {
      for (const [field, c] of columns) {
        const v = r.cells[c]?.trim();
        if (v) values[field] = v;
      }
    }
    stats.rows++;
    ready.push({ line: r.line, values, ...(r.problem && { problem: r.problem }) });
  });
  const flush = async () => {
    const rows = ready;
    ready = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_BATCH) {
      signal?.throwIfAborted();
      await onRows(rows.slice(i, i + ROWS_PER_BATCH));
    }
  };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (bytes?: Uint8Array) => {
    try {
      return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode();
    } catch {
      throw notUtf8();
    }
  };
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      stats.chunks++;
      csv.push(decode(value));
      await flush();
    }
    csv.push(decode());
    csv.end();
    await flush();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (index <= inspection.headerIndex) throw new AgentError('INVALID_STATE', 'The file changed since it was chosen. Choose it again.', false);
  stats.blankLines = csv.blankLines;
  return stats;
}

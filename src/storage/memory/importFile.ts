import { MEMORY_IMPORT_MAX_CHARS } from '../../shared/types/memoryMessages';
import { MEMORY_LIMITS, createRecord, isExpired, parseStoredRecord } from './records';
import { MEMORY_SCHEMA_VERSION, MemoryError, type MemoryKind, type MemoryRecord, type NewMemoryRecord } from './types';

/**
 * Import of an exported memory file (M9 follow-up, #135). Pure and
 * deterministic: parsing, validation and duplicate detection happen here; the
 * side-panel route shows the result as a preview and writes only after the
 * user approves exactly that file (by its digest). Imported records are new
 * hypotheses: status, evidence and verification from the file are discarded.
 */

export const MEMORY_EXPORT_FORMAT = 'browser-agent-memory';
export const IMPORTED_TAG = 'imported';
export const IMPORT_ACTOR = 'import';

export const MEMORY_IMPORT_LIMITS = {
  /** Characters of JSON text accepted (checked before parsing). */
  chars: MEMORY_IMPORT_MAX_CHARS,
  records: 1_000,
} as const;

export type ImportItemAction = 'add' | 'duplicate' | 'invalid' | 'expired';

export interface ImportItem {
  /** Position in the file's `records` array. */
  index: number;
  action: ImportItemAction;
  projectId?: string;
  kind?: MemoryKind;
  title?: string;
  /** Why the record is not imported (invalid, expired or duplicate). */
  reason?: string;
}

export interface ParsedImport {
  items: ImportItem[];
  /** Records that pass validation, keyed by their item index. Never verified. */
  candidates: Map<number, NewMemoryRecord>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Duplicate identity: same project, kind, title and content. Ids and status are ignored. */
export const duplicateKey = (r: Pick<MemoryRecord, 'projectId' | 'kind' | 'title' | 'content'>): string => [r.projectId, r.kind, r.title, r.content].join('\u0000');

/**
 * Validates the file's envelope and every record. Throws MemoryError('invalid')
 * when the file as a whole cannot be imported (too large, not JSON, wrong
 * format, newer schema, too many records); individual bad records become
 * `invalid` items and are skipped. Credential-shaped text is refused by the
 * same validation as any other write.
 */
export function parseMemoryImport(json: unknown, now: number): ParsedImport {
  if (typeof json !== 'string') throw new MemoryError('invalid', 'the import must be the text of an exported memory file');
  if (json.length > MEMORY_IMPORT_LIMITS.chars) throw new MemoryError('invalid', `the file is larger than ${MEMORY_IMPORT_LIMITS.chars} characters`);
  let doc: unknown;
  try {
    doc = JSON.parse(json);
  } catch {
    throw new MemoryError('invalid', 'the file is not valid JSON');
  }
  if (!isObj(doc) || doc.format !== MEMORY_EXPORT_FORMAT) throw new MemoryError('invalid', `the file is not a memory export (format "${MEMORY_EXPORT_FORMAT}")`);
  const v = doc.schemaVersion;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new MemoryError('invalid', 'the file has no valid schemaVersion');
  if (v > MEMORY_SCHEMA_VERSION) throw new MemoryError('unsupported_version', `the file uses memory schema ${v}, newer than this build (${MEMORY_SCHEMA_VERSION})`);
  if (!Array.isArray(doc.records)) throw new MemoryError('invalid', 'the file has no records list');
  if (doc.records.length > MEMORY_IMPORT_LIMITS.records) throw new MemoryError('invalid', `the file has more than ${MEMORY_IMPORT_LIMITS.records} records`);

  const items: ImportItem[] = [];
  const candidates = new Map<number, NewMemoryRecord>();
  doc.records.forEach((raw, index) => {
    // A record without its own schemaVersion takes the file's; migration and strict validation are the stored-record path's.
    const parsed = parseStoredRecord(isObj(raw) && raw.schemaVersion === undefined ? { ...raw, schemaVersion: v } : raw);
    if (!parsed.ok) {
      items.push({ index, action: 'invalid', reason: parsed.reason });
      return;
    }
    const r = parsed.record;
    const base = { index, projectId: r.projectId, kind: r.kind, title: r.title };
    if (isExpired(r, now)) {
      items.push({ ...base, action: 'expired', reason: 'its retention has expired' });
      return;
    }
    const tags = r.tags.includes(IMPORTED_TAG) || r.tags.length >= MEMORY_LIMITS.tags ? r.tags : [...r.tags, IMPORTED_TAG];
    const input: NewMemoryRecord = {
      projectId: r.projectId,
      kind: r.kind,
      title: r.title,
      content: r.content,
      tags,
      provenance: { source: r.provenance.source, actor: IMPORT_ACTOR, ...(r.provenance.ref !== undefined && { ref: r.provenance.ref }), capturedAt: r.provenance.capturedAt },
      retention: r.retention,
      importedFrom: r.id,
    };
    try {
      // Same validation as a new record (secrets, bounds, retention in the future).
      createRecord(input, 'import-check', now);
    } catch (e) {
      items.push({ ...base, action: 'invalid', reason: e instanceof Error ? e.message : 'invalid record' });
      return;
    }
    items.push({ ...base, action: 'add' });
    candidates.set(index, input);
  });
  return { items, candidates };
}

/**
 * Marks duplicates deterministically, in file order: a record is a duplicate
 * when its project already holds a record with the same kind, title and
 * content, or when an earlier record of the file has them. Existing records are
 * never overwritten; duplicates are skipped.
 */
export function markDuplicates(parsed: ParsedImport, existing: ReadonlySet<string>): ParsedImport {
  const seen = new Set(existing);
  const candidates = new Map<number, NewMemoryRecord>();
  const items = parsed.items.map((item): ImportItem => {
    const input = parsed.candidates.get(item.index);
    if (item.action !== 'add' || !input) return item;
    const key = duplicateKey(input);
    if (seen.has(key)) return { ...item, action: 'duplicate', reason: existing.has(key) ? 'the same record is already stored' : 'an earlier record in the file is the same' };
    seen.add(key);
    candidates.set(item.index, input);
    return item;
  });
  return { items, candidates };
}

/** SHA-256 of the file text, hex: the user approves this exact content. */
export async function importDigest(json: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

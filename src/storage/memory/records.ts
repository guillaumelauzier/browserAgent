import { scrubSecrets } from '../../security/credentials';
import {
  EVIDENCE_KINDS,
  MEMORY_KINDS,
  MEMORY_SCHEMA_VERSION,
  MEMORY_STATUSES,
  MemoryError,
  PROCEDURE_EVIDENCE_KINDS,
  PROVENANCE_SOURCES,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryRevision,
  type NewMemoryRecord,
  type RetentionPolicy,
  type VerificationEvidence,
  type VerificationEvidenceInput,
} from './types';

/**
 * Deterministic memory policy: validation, state transitions, trust and
 * record-schema migration. Pure functions; the store only persists results.
 */

export const MEMORY_LIMITS = {
  id: 128,
  title: 200,
  content: 8_000,
  tags: 20,
  tag: 40,
  actor: 80,
  ref: 200,
  summary: 1_000,
  evidence: 50,
} as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

function text(field: string, v: unknown, max: number, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof v !== 'string') throw new MemoryError('invalid', `${field} must be text`);
  const s = v.replace(/\u0000/g, '').trim();
  if (!s && !opts.allowEmpty) throw new MemoryError('invalid', `${field} is required`);
  if (s.length > max) throw new MemoryError('invalid', `${field} is longer than ${max} characters`);
  // Memory is replayed into future prompts: refuse anything token-shaped rather than store it.
  if (scrubSecrets(s) !== s) throw new MemoryError('secret', `${field} looks like it contains a credential; memory does not store secrets`);
  return s;
}

function tagsOf(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new MemoryError('invalid', 'tags must be a list');
  const out = [...new Set(v.map((t) => text('tag', t, MEMORY_LIMITS.tag).toLowerCase()))];
  if (out.length > MEMORY_LIMITS.tags) throw new MemoryError('invalid', `at most ${MEMORY_LIMITS.tags} tags`);
  return out;
}

function provenanceOf(v: unknown): MemoryProvenance {
  if (!isObj(v)) throw new MemoryError('invalid', 'provenance is required');
  if (!oneOf(PROVENANCE_SOURCES, v.source)) throw new MemoryError('invalid', 'provenance.source is not supported');
  if (!isTime(v.capturedAt)) throw new MemoryError('invalid', 'provenance.capturedAt must be a time');
  const p: MemoryProvenance = { source: v.source, actor: text('provenance.actor', v.actor, MEMORY_LIMITS.actor), capturedAt: v.capturedAt };
  if (v.ref !== undefined) p.ref = text('provenance.ref', v.ref, MEMORY_LIMITS.ref);
  return p;
}

export function retentionOf(v: unknown, now: number): RetentionPolicy {
  if (!isObj(v)) throw new MemoryError('invalid', 'retention is required');
  if (v.kind === 'pinned') return { kind: 'pinned' };
  if (v.kind === 'ttl') {
    if (!isTime(v.expiresAt) || v.expiresAt <= now) throw new MemoryError('invalid', 'retention.expiresAt must be in the future');
    return { kind: 'ttl', expiresAt: v.expiresAt };
  }
  throw new MemoryError('invalid', 'retention.kind must be pinned or ttl');
}

export function evidenceOf(v: unknown): VerificationEvidenceInput {
  if (!isObj(v)) throw new MemoryError('invalid', 'evidence must be an object');
  if (!oneOf(EVIDENCE_KINDS, v.kind)) throw new MemoryError('invalid', 'evidence.kind is not supported');
  if (!isTime(v.observedAt)) throw new MemoryError('invalid', 'evidence.observedAt must be a time');
  return { kind: v.kind, ref: text('evidence.ref', v.ref, MEMORY_LIMITS.ref), summary: text('evidence.summary', v.summary, MEMORY_LIMITS.summary), observedAt: v.observedAt };
}

export function idOf(field: string, v: unknown): string {
  const s = text(field, v, MEMORY_LIMITS.id);
  if (!/^[A-Za-z0-9._:-]+$/.test(s)) throw new MemoryError('invalid', `${field} may only contain letters, digits and . _ : -`);
  return s;
}

/** Builds a new record. New records are always hypotheses, whatever the caller asks for. */
export function createRecord(input: NewMemoryRecord, id: string, now: number): MemoryRecord {
  if (!isObj(input)) throw new MemoryError('invalid', 'record input is required');
  if (!oneOf(MEMORY_KINDS, input.kind)) throw new MemoryError('invalid', 'kind is not supported');
  return {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    id: idOf('id', id),
    projectId: idOf('projectId', input.projectId),
    kind: input.kind,
    title: text('title', input.title, MEMORY_LIMITS.title),
    content: text('content', input.content, MEMORY_LIMITS.content),
    tags: tagsOf(input.tags),
    status: 'hypothesis',
    provenance: provenanceOf(input.provenance),
    evidence: [],
    retention: retentionOf(input.retention, now),
    revision: 1,
    createdAt: now,
    updatedAt: now,
    ...(input.importedFrom !== undefined && { importedFrom: idOf('importedFrom', input.importedFrom) }),
  };
}

/** Changes content. Any change starts a new revision and returns the record to hypothesis. */
export function reviseRecord(r: MemoryRecord, patch: MemoryRevision, now: number): MemoryRecord {
  if (patch.kind !== undefined && !oneOf(MEMORY_KINDS, patch.kind)) throw new MemoryError('invalid', 'kind is not supported');
  const next: MemoryRecord = {
    ...r,
    kind: patch.kind ?? r.kind,
    title: patch.title === undefined ? r.title : text('title', patch.title, MEMORY_LIMITS.title),
    content: patch.content === undefined ? r.content : text('content', patch.content, MEMORY_LIMITS.content),
    tags: patch.tags === undefined ? r.tags : tagsOf(patch.tags),
  };
  if (next.kind === r.kind && next.title === r.title && next.content === r.content && next.tags.join('\u0000') === r.tags.join('\u0000')) return r;
  const { verifiedAt: _v, rejectedReason: _r, ...rest } = next;
  return { ...rest, status: 'hypothesis', revision: r.revision + 1, updatedAt: now };
}

/** Evidence entries that apply to the record as it is now. */
export function currentEvidence(r: MemoryRecord): VerificationEvidence[] {
  return r.evidence.filter((e) => e.revision === r.revision);
}

/** Why the evidence cannot verify this record, or undefined when it can. */
export function insufficientEvidence(kind: MemoryRecord['kind'], evidence: readonly VerificationEvidenceInput[]): string | undefined {
  if (!evidence.length) return 'verification needs at least one piece of evidence';
  if (kind === 'procedure' && !evidence.some((e) => PROCEDURE_EVIDENCE_KINDS.includes(e.kind))) {
    return 'a procedure is verified only by a task outcome, a test run or user confirmation, not by a citation alone';
  }
  return undefined;
}

/**
 * Verifies the revision the evidence was gathered for. Refuses when the record
 * changed since (`expectedRevision`), and when the evidence is not enough for its kind.
 */
export function verifyRecord(r: MemoryRecord, input: readonly unknown[], expectedRevision: number, now: number): MemoryRecord {
  if (r.revision !== expectedRevision) throw new MemoryError('conflict', `record is at revision ${r.revision}, evidence was gathered for revision ${expectedRevision}`);
  if (!Array.isArray(input)) throw new MemoryError('invalid', 'evidence must be a list');
  const evidence = input.map(evidenceOf);
  const why = insufficientEvidence(r.kind, evidence);
  if (why) throw new MemoryError('insufficient_evidence', why);
  const all = [...r.evidence, ...evidence.map((e) => ({ ...e, revision: r.revision }))];
  if (all.length > MEMORY_LIMITS.evidence) throw new MemoryError('invalid', `at most ${MEMORY_LIMITS.evidence} evidence entries per record`);
  const { rejectedReason: _r, ...rest } = r;
  return { ...rest, status: 'verified', evidence: all, verifiedAt: now, updatedAt: now };
}

export function rejectRecord(r: MemoryRecord, reason: unknown, now: number): MemoryRecord {
  const { verifiedAt: _v, ...rest } = r;
  return { ...rest, status: 'rejected', rejectedReason: text('reason', reason, MEMORY_LIMITS.summary), updatedAt: now };
}

export function isExpired(r: Pick<MemoryRecord, 'retention'>, now: number): boolean {
  return r.retention.kind === 'ttl' && r.retention.expiresAt <= now;
}

/**
 * The single trust rule. Re-checked on every read, so a record edited outside
 * this module (or stored by older code) is not trusted on its status alone.
 */
export function isTrusted(r: MemoryRecord, now: number): boolean {
  if (r.status !== 'verified' || r.verifiedAt === undefined || isExpired(r, now)) return false;
  return insufficientEvidence(r.kind, currentEvidence(r)) === undefined;
}

// ---------------------------------------------------------------------------
// Stored-record schema migration.

/** Upgrades a raw record from version `n` to `n + 1`. Must be pure and deterministic. */
export type RecordMigration = (raw: Record<string, unknown>) => Record<string, unknown>;

/** Keyed by the version migrated from. Empty while version 1 is the only shape ever stored. */
export const RECORD_MIGRATIONS: Readonly<Record<number, RecordMigration>> = {};

export type ParsedRecord = { ok: true; record: MemoryRecord; migrated: boolean } | { ok: false; reason: string; unsupportedVersion?: boolean };

/**
 * Reads a stored value: migrates older shapes step by step, then validates the
 * result strictly. Records from a newer schema are reported, never rewritten
 * (a newer build owns them); malformed records are never returned as data.
 */
export function parseStoredRecord(
  raw: unknown,
  migrations: Readonly<Record<number, RecordMigration>> = RECORD_MIGRATIONS,
  current: number = MEMORY_SCHEMA_VERSION,
): ParsedRecord {
  if (!isObj(raw)) return { ok: false, reason: 'not an object' };
  let value: Record<string, unknown> = raw;
  const stored = value.schemaVersion;
  if (typeof stored !== 'number' || !Number.isInteger(stored) || stored < 1) return { ok: false, reason: 'missing schema version' };
  let version: number = stored;
  if (version > current) return { ok: false, reason: `schema version ${version} is newer than this build (${current})`, unsupportedVersion: true };
  const migrated = version < current;
  while (version < current) {
    const step = migrations[version];
    if (!step) return { ok: false, reason: `no migration from schema version ${version}` };
    value = step(structuredClone(value));
    if (value.schemaVersion !== version + 1) return { ok: false, reason: `migration from ${version} did not produce version ${version + 1}` };
    version += 1;
  }
  try {
    return { ok: true, record: validateStored(value), migrated };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'invalid record' };
  }
}

function validateStored(v: Record<string, unknown>): MemoryRecord {
  if (!oneOf(MEMORY_KINDS, v.kind)) throw new MemoryError('invalid', 'kind is not supported');
  if (!oneOf(MEMORY_STATUSES, v.status)) throw new MemoryError('invalid', 'status is not supported');
  if (typeof v.revision !== 'number' || !Number.isInteger(v.revision) || v.revision < 1) throw new MemoryError('invalid', 'revision must be a positive integer');
  if (!isTime(v.createdAt) || !isTime(v.updatedAt)) throw new MemoryError('invalid', 'timestamps are required');
  if (!Array.isArray(v.evidence)) throw new MemoryError('invalid', 'evidence must be a list');
  const evidence = v.evidence.map((e): VerificationEvidence => {
    const rev = isObj(e) ? e.revision : undefined;
    if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1) throw new MemoryError('invalid', 'evidence.revision must be a positive integer');
    return { ...evidenceOf(e), revision: rev };
  });
  const retention = isObj(v.retention) && v.retention.kind === 'ttl' && isTime(v.retention.expiresAt) ? { kind: 'ttl' as const, expiresAt: v.retention.expiresAt } : isObj(v.retention) && v.retention.kind === 'pinned' ? { kind: 'pinned' as const } : undefined;
  if (!retention) throw new MemoryError('invalid', 'retention is not supported');
  const r: MemoryRecord = {
    schemaVersion: MEMORY_SCHEMA_VERSION,
    id: idOf('id', v.id),
    projectId: idOf('projectId', v.projectId),
    kind: v.kind,
    title: text('title', v.title, MEMORY_LIMITS.title),
    content: text('content', v.content, MEMORY_LIMITS.content),
    tags: tagsOf(v.tags),
    status: v.status,
    provenance: provenanceOf(v.provenance),
    evidence,
    retention,
    revision: v.revision,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
  if (isTime(v.verifiedAt)) r.verifiedAt = v.verifiedAt;
  if (typeof v.rejectedReason === 'string') r.rejectedReason = v.rejectedReason;
  if (v.importedFrom !== undefined) r.importedFrom = idOf('importedFrom', v.importedFrom);
  return r;
}

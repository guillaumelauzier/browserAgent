/**
 * M9 (#10): local, project-scoped memory records.
 *
 * A record is a claim the agent or user wants to keep across tasks: a fact,
 * an observation or a procedure. Every record carries where it came from
 * (provenance), whether it has been verified, and how long it may be kept.
 * Records are created as hypotheses; only explicit verification evidence bound
 * to the record's current revision makes one trusted. See docs/MEMORY.md.
 */

/** Version of the stored record shape. Bump together with a RECORD_MIGRATIONS entry. */
export const MEMORY_SCHEMA_VERSION = 1;

export const MEMORY_KINDS = ['fact', 'observation', 'procedure'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ['hypothesis', 'verified', 'rejected'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const PROVENANCE_SOURCES = ['user', 'agent', 'research', 'workflow'] as const;
export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

export const EVIDENCE_KINDS = ['user_confirmation', 'task_outcome', 'test_run', 'source_citation'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/**
 * Evidence that can verify a procedure: something that shows the steps worked
 * (or the user confirmed them). A citation alone can verify a fact, never a procedure.
 */
export const PROCEDURE_EVIDENCE_KINDS: readonly EvidenceKind[] = ['user_confirmation', 'task_outcome', 'test_run'];

/** Where a record came from. `ref` is a local identifier (task, run or project id), never a URL with secrets. */
export interface MemoryProvenance {
  source: ProvenanceSource;
  /** Who captured it: "user", or an agent/session label. */
  actor: string;
  /** Local reference such as a task or workflow run id. */
  ref?: string;
  capturedAt: number;
}

export interface VerificationEvidenceInput {
  kind: EvidenceKind;
  /** Local reference to what proves it (task id, test run id, citation id). */
  ref: string;
  summary: string;
  observedAt: number;
}

/** Evidence as stored: bound to the record revision it verified. */
export interface VerificationEvidence extends VerificationEvidenceInput {
  revision: number;
}

/** `pinned`: kept until deleted. `ttl`: removed (and never returned) once `expiresAt` has passed. */
export type RetentionPolicy = { kind: 'pinned' } | { kind: 'ttl'; expiresAt: number };

export interface MemoryRecord {
  schemaVersion: typeof MEMORY_SCHEMA_VERSION;
  id: string;
  /** Isolation boundary: every read and write is scoped to one project. */
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  status: MemoryStatus;
  provenance: MemoryProvenance;
  /** All evidence ever recorded; only entries with `revision === record.revision` count. */
  evidence: VerificationEvidence[];
  verifiedAt?: number;
  rejectedReason?: string;
  retention: RetentionPolicy;
  /** Starts at 1; every content change increments it and invalidates earlier evidence. */
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** Imported records only: the record's id in the imported file. A trace, not a link: it is never looked up. */
  importedFrom?: string;
}

export interface NewMemoryRecord {
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  provenance: MemoryProvenance;
  retention: RetentionPolicy;
  /** Set by import only (see `MemoryRecord.importedFrom`). */
  importedFrom?: string;
}

export interface MemoryRevision {
  /** Changing the kind is a content change: it starts a new revision (a fact's evidence may not verify a procedure). */
  kind?: MemoryKind;
  title?: string;
  content?: string;
  tags?: string[];
}

export interface MemoryQuery {
  projectId: string;
  /** Only records that pass `isTrusted` (verified, unexpired, evidence for the current revision). */
  trustedOnly?: boolean;
  kinds?: readonly MemoryKind[];
  /** Records carrying every listed tag. */
  tags?: readonly string[];
  limit?: number;
}

export type MemoryErrorCode = 'invalid' | 'secret' | 'not_found' | 'conflict' | 'insufficient_evidence' | 'unsupported_version';

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MemoryError';
  }
}

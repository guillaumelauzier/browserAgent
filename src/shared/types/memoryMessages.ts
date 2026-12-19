import type { ImportItem } from '../../storage/memory/importFile';
import type { MemoryKind, MemoryRecord } from '../../storage/memory/types';

/** Kinds the user can choose in the side panel, in display order (all record kinds). */
export const MEMORY_RECORD_KINDS: readonly MemoryKind[] = ['fact', 'procedure', 'observation'];

/** Largest memory file accepted for import, in characters (checked before parsing). */
export const MEMORY_IMPORT_MAX_CHARS = 2_000_000;

/** A record as the side panel sees it: `trusted` is re-derived by the deterministic trust rule on every read. */
export type MemoryRecordView = MemoryRecord & { trusted: boolean };

export interface MemoryExport {
  name: string;
  json: string;
}

/** What an import would do, shown to the user before anything is written. */
export interface MemoryImportPreview {
  /** SHA-256 of the file text; `memoryImportApply` writes only for this exact content. */
  digest: string;
  items: ImportItem[];
  counts: Record<ImportItem['action'], number>;
}

export interface MemoryImportResult {
  added: number;
  skipped: number;
  projects: string[];
}

/** A record the user writes in the side panel. Always saved as a hypothesis, kept until deleted. */
export interface MemoryRecordInput {
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
}

/** Side-panel requests for project memory (M9, #10). Local only; nothing here reaches a model. */
export type MemoryRequest =
  | { type: 'memoryProjects' }
  | { type: 'memoryList'; projectId: string }
  /** The user confirms a record for the revision they saw; `note` is their evidence. */
  | { type: 'memoryVerify'; projectId: string; id: string; revision: number; note: string }
  | { type: 'memoryReject'; projectId: string; id: string; reason: string }
  | { type: 'memoryDelete'; projectId: string; id: string }
  | { type: 'memoryDeleteProject'; projectId: string }
  /** One project, or every project when `projectId` is omitted. */
  | { type: 'memoryExport'; projectId?: string }
  /** User-written record (#135). */
  | { type: 'memoryCreate'; record: MemoryRecordInput }
  /** User edit of kind, title, content or tags for the revision they saw (#135); a change returns the record to hypothesis. */
  | { type: 'memoryRevise'; projectId: string; id: string; revision: number; patch: { kind?: MemoryKind; title?: string; content?: string; tags?: string[] } }
  /** Validates an exported file and reports what an import would do; writes nothing (#135). */
  | { type: 'memoryImportPreview'; json: string }
  /** Imports the previewed file after the user's approval; refused unless `digest` matches the file (#135). */
  | { type: 'memoryImportApply'; json: string; digest: string };

export interface MemoryResponseMap {
  memoryProjects: string[];
  memoryList: MemoryRecordView[];
  memoryVerify: MemoryRecordView;
  memoryReject: MemoryRecordView;
  memoryDelete: boolean;
  memoryDeleteProject: number;
  memoryExport: MemoryExport;
  memoryCreate: MemoryRecordView;
  memoryRevise: MemoryRecordView;
  memoryImportPreview: MemoryImportPreview;
  memoryImportApply: MemoryImportResult;
}

import type { MemoryRecord } from '../../storage/memory/types';

/** A record as the side panel sees it: `trusted` is re-derived by the deterministic trust rule on every read. */
export type MemoryRecordView = MemoryRecord & { trusted: boolean };

export interface MemoryExport {
  name: string;
  json: string;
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
  | { type: 'memoryExport'; projectId?: string };

export interface MemoryResponseMap {
  memoryProjects: string[];
  memoryList: MemoryRecordView[];
  memoryVerify: MemoryRecordView;
  memoryReject: MemoryRecordView;
  memoryDelete: boolean;
  memoryDeleteProject: number;
  memoryExport: MemoryExport;
}

import type { Plan, TaskSpec } from '../agent/types';
import type { TableSourceRef } from '../integrations/table/types';
import type { CompiledRow } from '../workflows/compileRow';
import type { ColumnDrift } from './columns';

export type ColumnRole = 'input' | 'output' | 'ignore';

export interface JobColumn {
  /** 1-based column index. */
  index: number;
  header: string;
  variable: string;
  role: ColumnRole;
}

export type JobMode = 'agent' | 'manual';

/** What the user configures before starting a job over a table. */
export interface JobConfig {
  source: TableSourceRef;
  /** 1-based header row; data starts below it. */
  headerRow: number;
  columns: JobColumn[];
  mode: JobMode;
  /** Agent mode: instruction applied to each row; {{variable}} marks a row input. */
  instruction: string;
  /** Column (1-based) recording per-row progress, or 'new' to add an "Agent status" column. */
  statusColumn: number | 'new';
  /** Column with the page to open for each row (manual review, LinkedIn rows). */
  urlColumn?: number;
  /** Column whose value identifies a row; later rows with the same value are skipped as duplicates. */
  dedupeColumn?: number;
  /** Replace non-empty output cells. Off by default: existing values are kept. */
  overwrite: boolean;
  /** Process rows that already have a "done"/"skipped" status again. */
  reprocess: boolean;
  /** First row (1-based) to consider; defaults to the row after the header. */
  startRow?: number;
  /** Process at most this many rows. */
  maxRows?: number;
  /**
   * Agent mode, opt-in (PERF-12): once the agent has finished a row and every action was verified, repeat its steps
   * for the other rows without the model. Off by default.
   */
  repeatSteps?: boolean;
  /** Tab the job works in. */
  tabId?: number;
}

export type RowOutcome = 'pending' | 'running' | 'done' | 'review' | 'error' | 'skipped' | 'manual';

export interface RowState {
  outcome: RowOutcome;
  taskId?: string;
  /** Done by repeating the compiled steps, without the model. */
  repeated?: true;
  note?: string;
  at?: number;
}

export type JobStatus = 'preparing' | 'awaiting_plan_approval' | 'running' | 'awaiting_user' | 'paused' | 'completed' | 'failed' | 'stopped';

export const ACTIVE_JOB_STATUSES: JobStatus[] = ['preparing', 'awaiting_plan_approval', 'running', 'awaiting_user'];
export const TERMINAL_JOB_STATUSES: JobStatus[] = ['completed', 'failed', 'stopped'];

export interface ManualEntry {
  row: number;
  url?: string;
  /**
   * Why the row is manual: LinkedIn rows are always manual (no automated
   * navigation or reading of profiles). For `linkedin`, `url` is never opened
   * by the extension: it is shown as a link the user clicks.
   */
  reason: 'manual_mode' | 'linkedin';
  inputs: { header: string; value: string }[];
  fields: { variable: string; header: string; current: string }[];
  openError?: string;
}

export interface JobStats {
  total: number;
  done: number;
  review: number;
  errors: number;
  skipped: number;
  duplicates: number;
  /** Rows skipped because an earlier run had already processed them. */
  processedBefore: number;
}

export interface JobLogEntry {
  at: number;
  row?: number;
  text: string;
}

export interface JobRecord {
  id: string;
  name: string;
  config: JobConfig & { statusColumn: number };
  headers: string[];
  /** Rightmost column the job reads or writes. */
  lastCol: number;
  status: JobStatus;
  spec?: TaskSpec;
  plan?: Plan;
  /** PERF-12: the steps other rows repeat, from the last row the agent finished. */
  compiled?: CompiledRow;
  /** How often the steps were compiled or refused; bounded, so a page that keeps changing goes to the agent. */
  compileAttempts?: number;
  /** Rows to process, in order, and the position reached. */
  queue: number[];
  cursor: number;
  rows: Record<number, RowState>;
  current?: {
    row: number;
    taskId?: string;
    /** The workflow run repeating the compiled steps for this row (PERF-12). */
    runId?: string;
    manual?: ManualEntry;
    /** Values typed for a manual row whose write was held back by column drift; written on Resume. */
    manualValues?: Record<string, string>;
  };
  /** Set when the header row no longer matches the job's columns; cleared by a remap or when the headers match again. */
  columnDrift?: ColumnDrift;
  /** The start-of-run writes (status header, duplicate marks) have not been made yet; Resume makes them first. */
  setupPending?: boolean;
  stats: JobStats;
  consecutiveErrors: number;
  log: JobLogEntry[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface JobPreview {
  headers: string[];
  total: number;
  toProcess: number;
  processedBefore: number;
  duplicates: { row: number; of: number }[];
  empty: number;
  linkedin: number;
  sample: { row: number; inputs: Record<string, string> }[];
}

/** First rows of a source, with a detected header row and suggested variable names. */
export interface SourceInspection {
  rows: string[][];
  headerRow: number;
  headers: string[];
  variables: string[];
  rowCount: number;
}

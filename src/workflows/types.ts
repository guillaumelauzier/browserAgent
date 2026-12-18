/** Milestone 5 contracts — reusable workflows. Interfaces only. */
import type { BrowserAction } from '../shared/types/actions';

export interface WorkflowParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'url' | 'spreadsheet' | 'column';
  required: boolean;
  description?: string;
  default?: unknown;
}

export interface RetryRule {
  maxAttempts: number;
  backoffMs: number;
  /** Error codes that may be retried. Non-idempotent steps are never retried blindly. */
  retryOn: string[];
}

export type WorkflowStep =
  | { id: string; type: 'action'; action: BrowserAction; idempotent: boolean; retry?: RetryRule; checkpoint?: boolean }
  | { id: string; type: 'agent'; instruction: string; retry?: RetryRule; checkpoint?: boolean }
  | { id: string; type: 'if'; condition: string; then: WorkflowStep[]; else?: WorkflowStep[] }
  | { id: string; type: 'forEach'; items: string; as: string; body: WorkflowStep[] }
  | { id: string; type: 'pauseForUser'; message: string };

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  version: number;
  parameters: WorkflowParameter[];
  steps: WorkflowStep[];
  completionCriteria: string[];
  /** Domains this workflow may touch; enforced in addition to global settings. */
  allowedDomains?: string[];
}

export type WorkflowRunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped';

export interface WorkflowRun {
  id: string;
  workflowId: string;
  inputs: Record<string, unknown>;
  status: WorkflowRunStatus;
  cursor: { stepPath: string[]; iteration?: number };
  startedAt: number;
  updatedAt: number;
  log: { at: number; stepId: string; message: string; level: 'info' | 'warn' | 'error' }[];
}

export interface WorkflowEngine {
  run(def: WorkflowDefinition, inputs: Record<string, unknown>): Promise<string>;
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<void>;
  stop(runId: string): Promise<void>;
}

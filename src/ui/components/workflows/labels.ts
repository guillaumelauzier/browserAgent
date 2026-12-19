import type { WorkflowCheckpointState, WorkflowDefinition, WorkflowRunStatus } from '../../../workflows/types';
import type { Tone } from '../primitives';
import { WORKFLOW_EXAMPLES } from '../../../workflows/examples';

export const RUN_LABEL: Record<WorkflowRunStatus, string> = { queued: 'Queued', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' };
export const RUN_TONE: Record<WorkflowRunStatus, Tone> = { queued: 'neutral', running: 'accent', paused: 'warning', completed: 'success', failed: 'danger', stopped: 'neutral' };
export const CHECKPOINT_TONE: Record<WorkflowCheckpointState, Tone> = { intent: 'accent', completed: 'success', failed: 'danger', uncertain: 'warning', abandoned: 'neutral', skipped: 'neutral' };

export const PROFILE_LABEL = { read_only: 'read only', approve_changes: 'approve every change' } as const;

/** The first built-in example (see src/workflows/examples.ts for the library). */
export const EXAMPLE_WORKFLOW: WorkflowDefinition = WORKFLOW_EXAMPLES[0]!.definition;

/** Field-level problems from a refused publish (the background sends them as error details). */
export function validationErrors(e: unknown): { path: string; message: string }[] {
  const details = (e as { details?: { errors?: unknown } } | null)?.details;
  return Array.isArray(details?.errors) ? (details.errors as { path: string; message: string }[]).filter((x) => typeof x?.path === 'string' && typeof x?.message === 'string') : [];
}

export const minutes = (ms: number) => `${(ms / 60_000).toFixed(ms < 600_000 ? 1 : 0)} min`;

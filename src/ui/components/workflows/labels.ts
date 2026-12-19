import type { WorkflowCheckpointState, WorkflowDefinition, WorkflowRunStatus } from '../../../workflows/types';
import type { Tone } from '../primitives';

export const RUN_LABEL: Record<WorkflowRunStatus, string> = { queued: 'Queued', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' };
export const RUN_TONE: Record<WorkflowRunStatus, Tone> = { queued: 'neutral', running: 'accent', paused: 'warning', completed: 'success', failed: 'danger', stopped: 'neutral' };
export const CHECKPOINT_TONE: Record<WorkflowCheckpointState, Tone> = { intent: 'accent', completed: 'success', failed: 'danger', uncertain: 'warning', abandoned: 'neutral', skipped: 'neutral' };

export const PROFILE_LABEL = { read_only: 'read only', approve_changes: 'approve every change' } as const;

/** A built-in, synthetic example: reads a page's heading, with a budget and a read-only profile. */
export const EXAMPLE_WORKFLOW: WorkflowDefinition = {
  id: 'example-read-heading',
  name: 'Read a page heading',
  description: 'Opens a page and reads its main heading. Read-only: it never clicks or types.',
  version: 1,
  parameters: [{ name: 'page', type: 'url', required: true, default: 'https://example.com/', description: 'The page to read.' }],
  steps: [
    { id: 'open', type: 'action', action: { type: 'navigate', url: '{{page}}' }, idempotent: true },
    { id: 'heading', type: 'action', action: { type: 'extractText', target: { selector: 'h1' } }, idempotent: true },
  ],
  completionCriteria: ['The heading text was read.'],
  allowedDomains: ['example.com'],
  budget: { maxActions: 10, maxPages: 2, maxMinutes: 5 },
  domainProfiles: [{ domain: 'example.com', mode: 'read_only' }],
};

/** Field-level problems from a refused publish (the background sends them as error details). */
export function validationErrors(e: unknown): { path: string; message: string }[] {
  const details = (e as { details?: { errors?: unknown } } | null)?.details;
  return Array.isArray(details?.errors) ? (details.errors as { path: string; message: string }[]).filter((x) => typeof x?.path === 'string' && typeof x?.message === 'string') : [];
}

export const minutes = (ms: number) => `${(ms / 60_000).toFixed(ms < 600_000 ? 1 : 0)} min`;

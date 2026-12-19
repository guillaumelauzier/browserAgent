import type { TaskRecord, TaskStatus } from '../../../agent/types';
import type { Tone } from '../primitives';

export const STATUS_LABEL: Record<TaskStatus, string> = {
  interpreting: 'Understanding',
  planning: 'Planning',
  awaiting_plan_approval: 'Review plan',
  running: 'Running',
  paused: 'Paused',
  awaiting_user: 'Needs you',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
  safety_violation: 'Safety violation',
};

export const STATUS_TONE: Record<TaskStatus, Tone> = {
  interpreting: 'accent',
  planning: 'accent',
  awaiting_plan_approval: 'warning',
  running: 'accent',
  paused: 'neutral',
  awaiting_user: 'warning',
  completed: 'success',
  failed: 'danger',
  stopped: 'neutral',
  safety_violation: 'danger',
};

export const isTerminal = (t: TaskRecord) => t.status === 'completed' || t.status === 'failed' || t.status === 'stopped' || t.status === 'safety_violation';

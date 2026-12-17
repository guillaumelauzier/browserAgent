import type { AssignmentState, ResearchProjectStatus } from '../../../research/types';
import type { Tone } from '../primitives';

export const PROJECT_LABEL: Record<ResearchProjectStatus, string> = {
  draft: 'Draft',
  running: 'Running',
  awaiting_user: 'Needs you',
  paused: 'Paused',
  completed: 'Completed',
  stopped: 'Stopped',
  failed: 'Failed',
};

export const PROJECT_TONE: Record<ResearchProjectStatus, Tone> = {
  draft: 'neutral',
  running: 'accent',
  awaiting_user: 'warning',
  paused: 'neutral',
  completed: 'success',
  stopped: 'neutral',
  failed: 'danger',
};

export const STATE_LABEL: Record<AssignmentState, string> = {
  pending: 'Not sent',
  sending: 'Waiting for answer',
  completed: 'Answered',
  incomplete: 'Cut off',
  needs_user: 'Needs you',
  uncertain: 'Unknown result',
  failed: 'Failed',
  skipped: 'Skipped',
};

export const STATE_TONE: Record<AssignmentState, Tone> = {
  pending: 'neutral',
  sending: 'accent',
  completed: 'success',
  incomplete: 'warning',
  needs_user: 'warning',
  uncertain: 'warning',
  failed: 'danger',
  skipped: 'neutral',
};

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Saves text as a file from the side panel. */
export function download(name: string, text: string, type = 'text/markdown') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const fileName = (title: string) => `${title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'research'}.md`;

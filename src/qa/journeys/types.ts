/** User journeys (#349): the definition a person writes and the report a run returns. Validation: ./schema.ts. Guide: docs/QA-JOURNEYS.md. */
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { StepCheck } from '../../workflows/types';
import type { QaCheckResult, QaOutcome } from '../types';

export const JOURNEY_SCHEMA_VERSION = 1;

/** Visible text of the top page, compared without case and with whitespace collapsed. One of present, `absent` or an exact `count`. */
export interface TextCheck {
  kind: 'text';
  contains: string;
  absent?: boolean;
  count?: number;
}
/** A drawing area must show a drawing, or with `blank` only one colour. */
export interface CanvasCheck {
  kind: 'canvas';
  /** How the site draws on it. A WebGL canvas often reads as blank although it shows something, so there blank proves nothing. */
  context: '2d' | 'webgl';
  /** Its accessible name. Needed when the page shows more than one. */
  name?: string;
  blank?: boolean;
}
/** A workflow step check (role and name, url, title), or a check of the visible text or of a drawing area. */
export type JourneyCheck = StepCheck | TextCheck | CanvasCheck;
/** Something that must not be seen at any reading of the journey. */
export type NeverCheck = { kind: 'text'; contains: string } | { kind: 'element'; target: ElementTarget };

export const JOURNEY_CONDITIONS = ['empty', 'loading', 'slow', 'denied', 'validation_error', 'refresh', 'interruption', 'back_forward', 'unsaved'] as const;
export type JourneyCondition = (typeof JOURNEY_CONDITIONS)[number];

export const JOURNEY_ACTIONS = ['navigate', 'reload', 'back', 'forward', 'click', 'type', 'pressKey', 'select', 'check', 'scroll'] as const satisfies readonly BrowserAction['type'][];

export interface JourneyStep {
  id: string;
  /** Plain words for the report; default: the action described. */
  title?: string;
  action: BrowserAction;
  /**
   * `mutates`: may change data, so the scope is asked for `mutate`. The default for clicks, keys, selections, checkboxes
   * and Enter. `view` has to be declared, and is refused for a control whose name says it saves or sends.
   */
  effect?: 'view' | 'mutates';
  /** What the page must show afterwards. Required for clicks, keys and page loads. */
  expect?: JourneyCheck[];
  /**
   * Controls to click immediately before the action, without waiting for their result: an impatient user who changes
   * their mind. Only for clicks declared `view`.
   */
  quickAfter?: ElementTarget[];
  /** The expected state must still show after this time. Default: 1 s with `quickAfter`, otherwise 0. */
  holdMs?: number;
  /** Transient states that should show on the way (a loading message). Not seeing one is reported, never a failure. */
  during?: JourneyCheck[];
  budgetMs?: number;
  /** How often a step that was proven not performed may be tried again (default 2). */
  maxRecoveries?: number;
  /** Which conditions this step exercises, for the report. */
  covers?: JourneyCondition[];
}

export type ReadBack = {
  /** `reload` loads the page again; a `url` is a second place that shows the data, which is stronger. */
  via: 'reload' | { url: string };
  /** Default: the goal's own checks. */
  checks?: JourneyCheck[];
};

export interface JourneyDefinition {
  schemaVersion: typeof JOURNEY_SCHEMA_VERSION;
  id: string;
  name: string;
  /** Positive integer; raise it with every change. */
  version: number;
  goal: {
    description: string;
    /** The end state. Without checks the journey can only be uncertain. */
    checks?: JourneyCheck[];
    /** How long the end state may take to show, on the page and again in the read-back (default 10 s each). */
    budgetMs?: number;
    readBack?: ReadBack;
  };
  /** Test role by name. Never an account; a precondition has to show it. */
  role?: string;
  /** First address. `{{baseUrl}}` and `{{runId}}` are always available in templates. */
  start: string;
  preconditions?: JourneyCheck[];
  /** Test-only values for `{{name}}` templates. */
  data?: Record<string, string>;
  steps: JourneyStep[];
  never?: NeverCheck[];
  budgetMs: number;
  /** Runs after every end, also a failure or a cancel. Starts with a navigation. */
  teardown?: JourneyStep[];
  /** The teardown restores the state the journey started from, so the journey may be run again to shorten a reproduction. */
  resettable?: boolean;
}

export type JourneyPhase = 'start' | 'preconditions' | 'steps' | 'goal' | 'read_back' | 'teardown';

/** One try of a step's action (or, for a step that only looks, of the reading). Waiting for an approval is included in the times. */
export interface JourneyAttempt {
  /** 1, 2, … in order. */
  attempt: number;
  startedAt: number;
  /** Absent when the run was interrupted during it. */
  endedAt?: number;
  approvalWaitMs: number;
  /** What became of the action itself; whether the step worked is in the checks. `not_performed`: refused, or failed before it was sent. */
  outcome: 'done' | 'not_performed' | 'failed' | 'uncertain';
  errorCode?: string;
}

/** What was seen, and when. Always from after the attempt it names. */
export interface JourneyEvidence {
  kind: 'page_state' | 'action_result';
  attempt: number;
  observedAt: number;
  summary: string;
}

export interface JourneyStepReport {
  id: string;
  phase: JourneyPhase;
  title: string;
  /** `external`: may change data on the site. `local`: changes only the open page. */
  effect: 'read' | 'local' | 'external';
  /** Whether doing it again is harmless. */
  idempotent: boolean;
  outcome: QaOutcome;
  attempts: JourneyAttempt[];
  /** The step's result first, then each expected state on its own. Decided by rules on what was read, never by a model. */
  checks: QaCheckResult[];
  evidence: JourneyEvidence[];
  expected?: string;
  actual?: string;
  /** Working time, without the time a person took to approve. */
  durationMs: number;
  recoveries: number;
  covers?: JourneyCondition[];
  /** A dialog that this step opened and that has to take the focus. */
  dialog?: { name: string; focused: boolean };
  /** `during` checks: whether each was observed. */
  observed?: { expected: string; seen: boolean }[];
}

export interface JourneyReport {
  format: 'browser-agent-qa-journey';
  formatVersion: 1;
  runId: string;
  journeyId: string;
  journeyVersion: number;
  role?: string;
  /** Without query and fragment. */
  baseUrl: string;
  goal: string;
  outcome: QaOutcome;
  /** One sentence: why this outcome. */
  summary: string;
  /** The step the journey ended at, when it did not pass. */
  failed?: { phase: JourneyPhase; stepId: string; /** Position in the definition's steps, from 1. */ position?: number; title: string; expected?: string; actual?: string };
  steps: JourneyStepReport[];
  /** The same results in the shape every QA check uses. */
  checks: QaCheckResult[];
  reproduction?: { stepIds: string[]; steps: string[]; minimized: boolean; note: string; reruns: number };
  metrics: {
    /** From opening the start page to the goal seen on the page, or to the end if it never was. Approval waits and teardown excluded. */
    timeOnTaskMs: number;
    approvalWaitMs: number;
    /** Journey steps performed (start, read-back and teardown not counted). */
    stepCount: number;
    recoveryAttempts: number;
    abandonedAt?: { phase: JourneyPhase; stepId: string; reason: 'failed' | 'uncertain' | 'refused' | 'could_not_run' | 'cancelled' | 'interrupted' };
  };
  /** `not_needed`: nothing had been done, or none is defined. `pending`: call cleanUp. */
  teardown: { state: 'done' | 'failed' | 'refused' | 'not_needed' | 'pending'; message: string; steps: JourneyStepReport[] };
  startedAt: number;
  endedAt: number;
}

/** The stored record of a run. The step about to act is saved before it acts, so a lost worker leaves its trace. */
export interface JourneyRecord {
  id: string;
  schemaVersion: 1;
  status: 'running' | 'ended';
  definition: JourneyDefinition;
  baseUrl: string;
  tabId: number;
  startedAt: number;
  updatedAt: number;
  current?: { phase: JourneyPhase; stepId: string; mutates: boolean; startedAt: number };
  steps: JourneyStepReport[];
  report?: JourneyReport;
}

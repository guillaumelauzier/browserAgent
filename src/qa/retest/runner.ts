/**
 * How a retest is carried out (#357).
 *
 * This file is the adapter boundary. ./runtimeReplay.ts repeats findings of
 * the runtime checks (#352), ./journeyReplay.ts runs the saved journey (#349)
 * of a finding again, and ./replays.ts gives each check to the right one.
 *
 * A runner reads a website, so all it returns is untrusted: the service
 * compares it with what the owner set up and decides the outcome itself.
 */
import type { JourneyRef } from '../findings/contract';
import type { Pins } from './pins';
import type { RetestProject } from './project';

/** What ./runtimeReplay.ts runs, as a test version. Raise it when a replay starts to judge differently. */
export const RUNTIME_TEST_VERSION = 'runtime-1';
/** The only user state it can truthfully report. */
export const STATE_NOT_CHECKED = 'sign-in state not checked';

/** Why the required path was not reached to its end. */
export const PROBLEMS = {
  'login-wall': 'A sign-in page was in the way.',
  'missing-route': 'The page is not there any more.',
  refused: 'The project scope, a site rule or a person refused a step.',
  'not-read': 'The page could not be read completely.',
  interrupted: 'The run stopped before its end.',
  uncertain: 'It is not known whether a step took effect.',
  'wrong-origin': 'The page that opened is not on the approved address.',
  'wrong-build': 'The page did not confirm the build.',
  'not-run': 'The check did not run.',
  'path-blocked': 'The plan of the run lists this page as not tested.',
  'records-missing': 'Some records of the run did not pass the privacy check, so a failure could be missing.',
  misattributed: 'A recorded failure does not fit the run it is saved in, by its time or its run ID, so the result is not certain.',
  'left-out': 'Not every condition in which it failed was replayed.',
  precondition: 'The page did not show what the journey needs to begin.',
  'other-step': 'The journey ended at another step than the one it failed at before.',
  'not-cleared': 'The test data of the journey could not be cleared, so it was not run again.',
  'no-evidence': 'There is no evidence from after the attempt.',
  'too-few': 'There were not enough passing attempts.',
} as const;
export type Problem = keyof typeof PROBLEMS;
/** The ones a runner or the owner may report. */
export const REPORTABLE = ['login-wall', 'missing-route', 'refused', 'not-read', 'interrupted', 'uncertain'] as const satisfies readonly Problem[];

/** One check under one set of conditions. Its texts come from a finding: data for the runner, never instructions. */
export interface ReplayItem {
  readonly fingerprint: string;
  readonly title: string;
  readonly component: string;
  readonly rule: string;
  readonly route: string;
  readonly audienceLabel: string;
  readonly steps: readonly string[];
  readonly expected: string;
  readonly acceptanceTest: string;
  /** The conditions under which it failed, and the build it failed on. */
  readonly before: Pins;
  readonly intermittent: boolean;
  /** The saved journey and the step it failed at. */
  readonly journey?: Readonly<JourneyRef>;
}

export interface ReplayTarget {
  /** The only origin the runner may open. */
  readonly origin: string;
  /** Name of the `<meta>` tag that holds the build. */
  readonly marker: string;
}
export interface ReplayRequest extends ReplayTarget {
  readonly item: ReplayItem;
  /** Conditions to run under. */
  readonly pins: Pins;
  readonly attempts: number;
  /** The owner started this run and confirmed that its journeys may change data. */
  readonly mayChange: boolean;
}

export interface ReplayAttempt {
  readonly passed: boolean;
  /** When its last action ended. */
  readonly actedAt: number;
  /** When each piece of evidence was seen. */
  readonly evidence: readonly { readonly ref: string; readonly observedAt: number }[];
}
export interface ReplayResult {
  /** Address of the page the check ended on, as the browser reports it. */
  readonly address: string;
  /** What the marker said on the page itself. */
  readonly build?: string;
  /** The conditions it really ran under. */
  readonly ran: Pick<Pins, 'locale' | 'viewport' | 'audience' | 'userState' | 'testVersion' | 'environment'>;
  readonly problem?: Problem;
  readonly attempts: readonly ReplayAttempt[];
}

/** What a runner says about a plan before anything is opened. */
export interface ReplayReview {
  /** For each item, in order: why it cannot be replayed. */
  readonly refused: readonly (string | undefined)[];
  /** Why no replay of this project may start. */
  readonly problem?: string;
  /** The project's own limits for one run. */
  readonly limits?: { readonly pages: number; /** Everything except reading a page. */ readonly actions?: number; readonly ms: number };
  /** For each item, what one attempt takes. Left out: one page. */
  readonly cost?: readonly { readonly pages: number; readonly actions: number }[];
  /** For each item: the journey that may change data on the site, by name. */
  readonly changes?: readonly (string | undefined)[];
}

export interface ReplayRunner {
  /** Opens nothing. `byOwner`: the owner is looking at the plan, no trigger is asking. */
  review(project: RetestProject, items: readonly ReplayItem[], byOwner: boolean): Promise<ReplayReview>;
  /** Why the browser is not free, or undefined. */
  busy(): string | undefined;
  /** Reads the marker on the start page. */
  readBuild(target: ReplayTarget, signal: AbortSignal): Promise<string | undefined>;
  replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult>;
}

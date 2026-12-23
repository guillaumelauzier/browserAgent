/**
 * How a retest is carried out (#357).
 *
 * This file is the adapter boundary. The journey runner (#349) is not merged
 * yet, so there is no runner: `retestRunner` is undefined and the panel says
 * that a retest cannot be started. When it lands, map a journey run to
 * {@link ReplayResult} here. Project scope (#344) and restarts (#345) also
 * belong behind this file; nothing else in this folder knows them.
 *
 * A runner reads a website, so all it returns is untrusted: the service
 * compares it with what the owner set up and decides the outcome itself.
 */
import type { Pins } from './pins';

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
  'left-out': 'Not every condition in which it failed was replayed.',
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

export interface ReplayRunner {
  /** Reads the marker on the start page. */
  readBuild(target: ReplayTarget, signal: AbortSignal): Promise<string | undefined>;
  replay(request: ReplayRequest, signal: AbortSignal): Promise<ReplayResult>;
}

export const retestRunner: ReplayRunner | undefined = undefined;

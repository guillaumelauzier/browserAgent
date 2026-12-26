/**
 * The conditions of a test result (#357). Two results can be compared only
 * when all of them except the build are known and equal.
 */
import type { JourneyRef } from '../findings/contract';
import type { ObservationData } from '../findings/redact';
import { redactText } from '../findings/text';

export const PIN_LABELS = {
  build: 'build',
  environment: 'environment',
  origin: 'site address',
  locale: 'locale',
  viewport: 'viewport',
  audience: 'audience',
  userState: 'user state',
  testVersion: 'test version',
} as const;
export type PinName = keyof typeof PIN_LABELS;
/** An empty text means: not known. */
export type Pins = Readonly<Record<PinName, string>>;

const COMMIT_RE = /^(?=.*[a-f])[0-9a-f]{7,40}$/;
/** What a build may be called when it is typed in, sent or read from a page. */
export const isBuildName = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v) && isKnownBuild(v) && (COMMIT_RE.test(v) || redactText(v, 200) === v);

/** Words that name no particular build are the same as none. */
export const isKnownBuild = (b: string): boolean => !!b.trim() && !/^(?:unknown|not (?:stated|known|set)|none|n\/?a|latest|current|dev|\W+|\[.*\])$/i.test(b.trim());

/** A short commit hash names the same build as the long one. */
export function sameBuild(a: string, b: string): boolean {
  if (a === b) return true;
  return COMMIT_RE.test(a) && COMMIT_RE.test(b) && (a.startsWith(b) || b.startsWith(a));
}

export interface PinProblem {
  pin: PinName;
  why: 'unknown' | 'different';
}

/** Why two results cannot be compared; empty when they can. The builds only have to be known. */
export function pinProblems(before: Pins, after: Pins): PinProblem[] {
  return (Object.keys(PIN_LABELS) as PinName[]).flatMap((pin): PinProblem[] => {
    if (pin === 'build') return isKnownBuild(before.build) && isKnownBuild(after.build) ? [] : [{ pin, why: 'unknown' }];
    if (!before[pin] || !after[pin]) return [{ pin, why: 'unknown' }];
    return before[pin] === after[pin] ? [] : [{ pin, why: 'different' }];
  });
}
export const pinText = (problems: readonly PinProblem[]): string => problems.map((p) => `The ${PIN_LABELS[p.pin]} is ${p.why === 'unknown' ? 'not known' : 'different'}.`).join(' ');

/** What a saved run does not say itself. The owner enters it once per run. */
export interface RunConditions {
  readonly environment: string;
  /** Exact origin of the tested site. */
  readonly origin: string;
  /** Audience or customer profile (ICP). */
  readonly audienceId: string;
  readonly audienceVersion: string;
  readonly testVersion: string;
  /** Used where a check recorded none. */
  readonly locale: string;
  /** Somebody saw the build on the site itself. */
  readonly buildConfirmed: boolean;
}

export const audiencePin = (c: Pick<RunConditions, 'audienceId' | 'audienceVersion'>, label: string): string => (c.audienceId && c.audienceVersion ? JSON.stringify([c.audienceId, c.audienceVersion, label]) : '');

/** A journey is its own test: its version and content take the place of what the owner entered for the other checks. */
export const journeyTestVersion = (j: Pick<JourneyRef, 'id' | 'version' | 'digest'>): string => `journey ${j.id} v${j.version} ${j.digest.slice(0, 12)}`;

/** The conditions of one observation of a saved run. */
export function pinsOf(o: ObservationData, c: RunConditions | undefined): Pins {
  return {
    build: o.build,
    environment: c?.environment ?? '',
    origin: c?.origin ?? '',
    locale: o.locale ?? c?.locale ?? '',
    viewport: `${o.viewport.width}x${o.viewport.height}`,
    audience: c ? audiencePin(c, o.audience.label) : '',
    userState: o.userState,
    testVersion: o.journey ? journeyTestVersion(o.journey) : (c?.testVersion ?? ''),
  };
}

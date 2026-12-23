/**
 * What the owner sets up for the retests of a project (#357). Project profiles
 * (#344) will own the address and the customer profile; until they land the
 * owner enters them here. Nothing else can change a value: not a build
 * notification, a page, a report file or an issue.
 */
import { AgentError } from '../../shared/types/results';
import { isProjectKey } from '../findings/contract';
import type { RunConditions } from './pins';
import { parseOrigin } from './origin';

export interface RetestProject {
  readonly projectKey: string;
  /** Shown only in this panel. */
  readonly name: string;
  readonly environment: string;
  readonly origin: string;
  readonly audienceId: string;
  readonly audienceVersion: string;
  readonly testVersion: string;
  /** Name of the `<meta>` tag on the site that holds the build. */
  readonly marker: string;
  readonly checksPerRun: number;
  readonly runsPerDay: number;
  /** Hours between looks for a new build. 0: off. */
  readonly everyHours: number;
  /** Whether a build notification may start a retest. */
  readonly onBuild: boolean;
}
export type ProjectInput = Omit<RetestProject, 'projectKey'>;

export const MAX_CHECKS = 50;
export const MAX_RUNS_PER_DAY = 24;
const MAX_HOURS = 24 * 7;

const invalid = (message: string): never => {
  throw new AgentError('INVALID_ACTION', message, false);
};
function text(v: unknown, what: string, max = 80): string {
  const t = typeof v === 'string' ? v.trim() : '';
  return t && t.length <= max && !/[\p{Cc}\p{Cf}]/u.test(t) ? t : invalid(`Enter the ${what} (up to ${max} characters).`);
}
const whole = (v: unknown, min: number, max: number, what: string): number => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : invalid(`${what}: enter a whole number from ${min} to ${max}.`));
const address = (v: unknown): string => parseOrigin(v) ?? invalid('Enter the site address as https://host, without a path. Sites that are manual only cannot be used.');

export function checkProject(projectKey: string, p: ProjectInput): RetestProject {
  if (!isProjectKey(projectKey)) invalid('The project key is not valid.');
  const marker = typeof p.marker === 'string' ? p.marker.trim() : '';
  if (!/^[A-Za-z][\w.:-]{0,59}$/.test(marker)) invalid('Enter the name of the meta tag that holds the build.');
  return {
    projectKey,
    name: text(p.name, 'project name'),
    environment: text(p.environment, 'environment'),
    origin: address(p.origin),
    audienceId: text(p.audienceId, 'audience or customer profile'),
    audienceVersion: text(p.audienceVersion, 'version of the audience', 40),
    testVersion: text(p.testVersion, 'test version', 40),
    marker,
    checksPerRun: whole(p.checksPerRun, 1, MAX_CHECKS, 'Checks per run'),
    runsPerDay: whole(p.runsPerDay, 1, MAX_RUNS_PER_DAY, 'Runs per day'),
    everyHours: whole(p.everyHours, 0, MAX_HOURS, 'Hours between looks'),
    onBuild: p.onBuild === true,
  };
}

export function checkConditions(c: RunConditions): RunConditions {
  const locale = typeof c.locale === 'string' ? c.locale.trim() : '';
  if (locale && !/^[a-z]{2,3}(?:-[A-Za-z]{4})?(?:-[A-Z]{2})?$/.test(locale)) invalid('Enter the locale as a language tag, for example en-GB.');
  return {
    environment: text(c.environment, 'environment'),
    origin: address(c.origin),
    audienceId: text(c.audienceId, 'audience or customer profile'),
    audienceVersion: text(c.audienceVersion, 'version of the audience', 40),
    testVersion: text(c.testVersion, 'test version', 40),
    locale,
    buildConfirmed: c.buildConfirmed === true,
  };
}

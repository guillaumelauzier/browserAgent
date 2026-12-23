/**
 * A job's fit to the applicant's own preferences (#339). Separate from the CRM
 * on purpose: the rules come from the applicant, the evidence from a vacancy,
 * and neither a project ICP nor a contact can be passed in. Only the contract
 * and the deterministic assessment live here; nothing calls it yet.
 */
import { evaluateFit, fitRuleProblems, screenEvidence, unknownKeys, type FitEvidence, type FitResult, type FitRules } from './fitRules';

export const JOB_ATTRIBUTES = ['title', 'industry', 'location', 'workMode', 'contractType', 'languages', 'companySize', 'companyStage', 'tasks'] as const;
export type JobAttribute = (typeof JOB_ATTRIBUTES)[number];

export interface ApplicantPreferences extends FitRules<JobAttribute> {
  kind: 'applicant_preferences';
}

export interface JobFit extends FitResult<JobAttribute> {
  kind: 'job_fit';
}

export function validatePreferences(input: unknown): string[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return ['Preferences must be an object.'];
  const p = input as Record<string, unknown>;
  return [...(p.kind === 'applicant_preferences' ? [] : ['Preferences must have the kind "applicant_preferences".']), ...unknownKeys(p, ['kind', 'include', 'exclude', 'thresholds']), ...fitRuleProblems(p, JOB_ATTRIBUTES)];
}

export const assessJob = (preferences: ApplicantPreferences, vacancy: readonly FitEvidence<JobAttribute>[]): JobFit => ({ kind: 'job_fit', ...evaluateFit(preferences, screenEvidence(vacancy)) });

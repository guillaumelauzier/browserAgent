/** Run plan rules without storage or browser access (#344): the digest, the destinations and the limits. */
import { canonicalJson } from '../workflows/schema';
import { refuse } from './scope';
import type { ModelFacts, ProjectProfile, RunChoice, RunPlan, ScopeAction, ScopeRefusal } from './types';

/** An approval that was not used within this time has to be given again. */
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;

/**
 * SHA-256 over everything the owner approved. The profile's revision is part
 * of it, so a configuration that was changed and changed back still needs a
 * new review. The model destination counts only when the run uses a model.
 */
export async function runDigest(profile: ProjectProfile, choice: RunChoice, model: ModelFacts): Promise<string> {
  const { environmentId, roleId, startUrls, actions, limits, useModel } = choice;
  const text = canonicalJson({
    format: 1,
    project: { id: profile.id, revision: profile.revision, active: profile.active, config: profile.config },
    run: { environmentId, roleId, startUrls, actions, limits, useModel },
    model: useModel ? model : null,
  });
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Where a run keeps its own records: one place per run, so findings of two projects never share a key. */
export const resultsKey = (plan: Pick<RunPlan, 'id' | 'projectId' | 'environmentId'>): string => `project:${plan.projectId}/${plan.environmentId}/${plan.id}`;

/** Why a plan cannot act now, judged from its own record, or undefined. */
export function planRefusal(plan: RunPlan, now: number): ScopeRefusal | undefined {
  switch (plan.status) {
    case 'preview':
      return refuse('PLAN_NOT_APPROVED', 'This run has not been approved.');
    case 'stale':
      return refuse('PLAN_STALE', plan.statusReason ?? 'The configuration changed after this run was approved. Review it again.');
    case 'cancelled':
    case 'finished':
    case 'stopped':
      return refuse('PLAN_ENDED', plan.statusReason ?? `This run is ${plan.status}.`);
    case 'approved':
      return now - (plan.approvedAt ?? 0) > APPROVAL_TTL_MS ? refuse('PLAN_EXPIRED', 'The approval is more than 24 hours old. Review the run again.') : undefined;
    case 'running':
      return now - (plan.startedAt ?? 0) > plan.limits.maxMinutes * 60_000 ? refuse('LIMIT_REACHED', `The run reached its limit of ${plan.limits.maxMinutes} minutes.`) : undefined;
  }
}

/** The plan's counters after one more action, or the limit it would pass. Reading a page is not counted. */
export function countAction(plan: RunPlan, action: ScopeAction | 'model'): { ok: true; used: RunPlan['used'] } | ScopeRefusal {
  const used = { ...plan.used };
  if (action === 'model') used.modelCalls += 1;
  else if (action !== 'observe') used.actions += 1;
  if (action === 'navigate') used.pages += 1;
  const { limits } = plan;
  if (used.pages > limits.maxPages) return refuse('LIMIT_REACHED', `The run reached its limit of ${limits.maxPages} pages.`);
  if (used.actions > limits.maxActions) return refuse('LIMIT_REACHED', `The run reached its limit of ${limits.maxActions} actions.`);
  if (used.modelCalls > limits.maxModelCalls) return refuse('LIMIT_REACHED', `The run reached its limit of ${limits.maxModelCalls} model calls.`);
  return { ok: true, used };
}

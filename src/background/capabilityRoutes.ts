import type { CapabilityRuns } from '../capabilities/CapabilityRuns';
import type { CapabilityRequest, CapabilityResponseMap } from '../shared/types/capabilityMessages';
import type { UiRequest } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';

export function isCapabilityRequest(req: UiRequest): req is CapabilityRequest {
  return req.type.startsWith('capability');
}

function text(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw new AgentError('INVALID_ACTION', `${name} is missing or not valid.`, false);
  return v;
}

/** Capability runs (#370). Checks shapes only; every rule lives in CapabilityRuns and ProjectService. */
export async function routeCapability(req: CapabilityRequest, s: CapabilityRuns): Promise<CapabilityResponseMap[CapabilityRequest['type']]> {
  switch (req.type) {
    case 'capabilityOverview':
      return s.overview();
    case 'capabilityGoal':
      return s.goal(req.text, req.projectId === undefined ? undefined : text(req.projectId, 'projectId'));
    case 'capabilityReview':
      return s.review({ capability: req.capability, projectId: text(req.projectId, 'projectId'), environmentId: text(req.environmentId, 'environmentId'), ...(req.roleId !== undefined && { roleId: text(req.roleId, 'roleId') }), startUrls: req.startUrls, settings: req.settings });
    case 'capabilityStart':
      if (req.tabId !== undefined && (!Number.isInteger(req.tabId) || req.tabId < 0)) throw new AgentError('INVALID_ACTION', 'tabId must be a tab id.', false);
      return s.start({ planId: text(req.planId, 'planId'), digest: text(req.digest, 'digest') }, req.tabId);
    case 'capabilityPause':
      return s.pause(text(req.planId, 'planId'));
    case 'capabilityResume':
      return s.resume(text(req.planId, 'planId'));
    case 'capabilityCancel':
      return s.cancel(text(req.planId, 'planId'));
    default:
      throw new AgentError('INVALID_ACTION', 'Unknown capability request.', false);
  }
}

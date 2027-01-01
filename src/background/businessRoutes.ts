import type { BusinessWorkbench } from '../business/workbench';
import type { BusinessRequest, BusinessResponseMap } from '../shared/types/businessMessages';
import type { UiRequest } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';

export function isBusinessRequest(req: UiRequest): req is BusinessRequest {
  return req.type.startsWith('business');
}

export async function routeBusiness(req: BusinessRequest, workbench: BusinessWorkbench): Promise<BusinessResponseMap[BusinessRequest['type']]> {
  try {
    switch (req.type) {
      case 'businessVentures': return await workbench.ventures();
      case 'businessVenture': return await workbench.get(req.ventureId);
      case 'businessCompany': return await workbench.view(req.ventureId, req.companyId);
      case 'businessCreateVenture': return await workbench.createVenture(req.name);
      case 'businessAddCompany': return await workbench.addCompany(req.ventureId, req.input);
      case 'businessRemove': return await workbench.remove(req.ventureId, req.companyId);
      case 'businessCapture': return await workbench.capture(req.ventureId, req.companyId, req.input);
      case 'businessRegistry': return await workbench.registry(req.ventureId, req.companyId, req.input);
      case 'businessDecide': return await workbench.decision(req.ventureId, req.companyId, req.input);
      case 'businessIndividualReview': return await workbench.individualReview(req.ventureId, req.companyId, req.requested);
      default: throw new AgentError('INVALID_ACTION', 'Unknown business request.', false);
    }
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError('INTERNAL', 'The local business operation could not be completed.', false);
  }
}

import type { BusinessDirectory } from '../business/sheets/directory';
import type { BusinessWorkbench } from '../business/workbench';
import type { BusinessRequest, BusinessResponseMap } from '../shared/types/businessMessages';
import type { UiRequest } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';

export function isBusinessRequest(req: UiRequest): req is BusinessRequest {
  return req.type.startsWith('business');
}

export async function routeBusiness(req: BusinessRequest, workbench: BusinessWorkbench, optionalDirectory?: BusinessDirectory): Promise<BusinessResponseMap[BusinessRequest['type']]> {
  const directory = () => {
    if (!optionalDirectory) throw new AgentError('INVALID_STATE', 'The company directory is unavailable.', false);
    return optionalDirectory;
  };
  try {
    switch (req.type) {
      case 'businessVentures': return await workbench.ventures();
      case 'businessVenture': return await workbench.get(req.ventureId);
      case 'businessCompany': return await workbench.view(req.ventureId, req.companyId);
      case 'businessCreateVenture': return await workbench.createVenture(req.name);
      case 'businessAddCompany': return await workbench.addCompany(req.ventureId, req.input);
      case 'businessRemove': {
        const { ventureId, companyId } = req;
        const remove = () => workbench.remove(ventureId, companyId);
        if (!optionalDirectory) return await remove();
        return companyId === undefined ? await optionalDirectory.removeVenture(ventureId, remove) : await optionalDirectory.removeCompany(ventureId, companyId, remove);
      }
      case 'businessCapture': return await workbench.capture(req.ventureId, req.companyId, req.input);
      case 'businessRegistry': return await workbench.registry(req.ventureId, req.companyId, req.input);
      case 'businessDecide': return await workbench.decision(req.ventureId, req.companyId, req.input);
      case 'businessIndividualReview': return await workbench.individualReview(req.ventureId, req.companyId, req.requested);
      case 'businessMarket': return await directory().view(req.ventureId);
      case 'businessBrief': return await directory().brief(req.ventureId, req.input);
      case 'businessMarketDecision': return await directory().decide(req.ventureId, req.companyId, req.digest, req.verdict);
      case 'businessConnectDirectory': return await directory().link(req.ventureId, req.view, req.url);
      case 'businessDisconnectDirectory': return await directory().unlink(req.ventureId, req.view);
      case 'businessPreviewDirectory': return await directory().preview(req.ventureId, req.view);
      case 'businessApplyDirectory': return await directory().apply(req.ventureId, req.view, req.hash);
      case 'businessReconcileDirectory': return await directory().reconcile(req.ventureId, req.view);
      case 'businessGiveUpDirectory': return await directory().giveUp(req.ventureId, req.view, req.accepted);
      default: throw new AgentError('INVALID_ACTION', 'Unknown business request.', false);
    }
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError('INTERNAL', 'The local business operation could not be completed.', false);
  }
}

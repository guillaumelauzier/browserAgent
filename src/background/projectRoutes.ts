import type { ProjectService } from '../projects/ProjectService';
import type { UiRequest } from '../shared/types/messages';
import type { ProjectRequest, ProjectResponseMap } from '../shared/types/projectMessages';
import { AgentError } from '../shared/types/results';

export function isProjectRequest(req: UiRequest): req is ProjectRequest {
  return req.type.startsWith('project');
}

function text(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 200) throw new AgentError('INVALID_ACTION', `${name} is missing or not valid.`, false);
  return v;
}

/** Project profiles and run plans (#344). Checks shapes only; every rule lives in ProjectService. */
export async function routeProject(req: ProjectRequest, s: ProjectService): Promise<ProjectResponseMap[ProjectRequest['type']]> {
  switch (req.type) {
    case 'projectList':
      return s.list();
    case 'projectValidate':
      return s.validate(req.config, req.id);
    case 'projectSave':
      return s.save({ config: req.config, active: req.active === true, ...(req.id !== undefined && { id: text(req.id, 'id') }), ...(req.revision !== undefined && { revision: req.revision }) });
    case 'projectClone':
      return s.clone(text(req.id, 'id'), text(req.name, 'name'));
    case 'projectDelete':
      await s.remove(text(req.id, 'id'));
      return s.list();
    case 'projectSelect':
      await s.select(req.id === null ? undefined : text(req.id, 'id'));
      return s.list();
    case 'projectResolveActive':
      return s.resolveActive(req.projectId);
    case 'projectReadAccount':
      if (!Number.isInteger(req.tabId) || req.tabId < 0) throw new AgentError('INVALID_ACTION', 'tabId must be a tab id.', false);
      return s.readAccount(text(req.id, 'id'), text(req.selector, 'selector'), req.tabId);
    case 'projectPlanPreview': {
      const { type: _type, ...input } = req;
      return s.preview(input);
    }
    case 'projectPlanApprove':
      return s.approve({ planId: text(req.planId, 'planId'), digest: text(req.digest, 'digest') }, req.confirmChanges === true);
    case 'projectPlanList':
      return s.plans(text(req.projectId, 'projectId'));
    case 'projectRunStart':
      if (!Number.isInteger(req.tabId) || req.tabId < 0) throw new AgentError('INVALID_ACTION', 'tabId must be a tab id.', false);
      return s.start({ planId: text(req.planId, 'planId'), digest: text(req.digest, 'digest') }, req.tabId);
    case 'projectRunCancel':
      return s.end(text(req.planId, 'planId'), 'cancelled');
    default:
      throw new AgentError('INVALID_ACTION', 'Unknown project request.', false);
  }
}

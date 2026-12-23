import type { ActiveProject, PreviewInput } from '../../projects/ProjectService';
import type { ProjectProblem, ProjectProfile, RunPlan, RunPreview } from '../../projects/types';

/** Project profiles and run plans (#344). Configurations are `unknown`: the background validates them. */
export type ProjectRequest =
  | { type: 'projectList' }
  | { type: 'projectValidate'; id?: string; config: unknown }
  | { type: 'projectSave'; id?: string; revision?: number; config: unknown; active: boolean }
  | { type: 'projectClone'; id: string; name: string }
  | { type: 'projectDelete'; id: string }
  | { type: 'projectSelect'; id: string | null }
  /** The project of the active tab; with `projectId`, refused when it is another one. */
  | { type: 'projectResolveActive'; projectId?: string }
  /** What the tab shows as the signed-in account, for the owner to confirm. Saves nothing. */
  | { type: 'projectReadAccount'; id: string; selector: string; tabId: number }
  | ({ type: 'projectPlanPreview' } & PreviewInput)
  | { type: 'projectPlanApprove'; planId: string; digest: string; confirmChanges: boolean }
  | { type: 'projectPlanList'; projectId: string }
  | { type: 'projectRunStart'; planId: string; digest: string; tabId: number }
  | { type: 'projectRunCancel'; planId: string };

export interface ProjectListView { projects: ProjectProfile[]; selectedId?: string }

export interface ProjectResponseMap {
  projectList: ProjectListView;
  projectValidate: ProjectProblem[];
  projectSave: ProjectProfile;
  projectClone: ProjectProfile;
  projectDelete: ProjectListView;
  projectSelect: ProjectListView;
  projectResolveActive: ActiveProject;
  projectReadAccount: { shown: string; mark: string };
  projectPlanPreview: RunPreview;
  projectPlanApprove: RunPlan;
  projectPlanList: RunPlan[];
  projectRunStart: RunPlan;
  projectRunCancel: RunPlan;
}

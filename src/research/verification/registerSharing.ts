/**
 * Owner setting for a master register worksheet shared by several projects
 * (#42). It only sets `registerSharing` in the project's local verification
 * profile (./profileStore.ts); every other field is kept. Off by default.
 *
 * The hub reads a shared worksheet only when every project on it has the
 * setting, and then holds "Next" on any row without a `project_id`
 * (./projectScope.ts). Local only: no Drive or Sheets request.
 */
import type { RegistryProject } from '../orchestration/registry';
import { effectiveRegisterRange, rangeSheet, type ProjectVerificationProfile } from './projectProfile';
import type { VerificationProfileStore } from './profileStore';

export interface RegisterSharingView {
  projectId: string;
  shared: boolean;
  /** Other projects saved with the same worksheet, by name. All of them need the setting. */
  others: { id: string; name: string; shared: boolean }[];
}

type Profiles = Pick<VerificationProfileStore, 'all' | 'get' | 'put'>;

const isShared = (p: ProjectVerificationProfile | undefined) => p?.registerSharing === 'project_id_column';

/** Spreadsheet and worksheet, compared as `checkProjectIsolation` does; undefined without a register. */
function worksheetKey(p: RegistryProject, profile: ProjectVerificationProfile | undefined): string | undefined {
  const id = p.drive.registerSpreadsheetId;
  return id ? JSON.stringify([id, (rangeSheet(effectiveRegisterRange(p.drive, profile ?? {})) ?? '(first sheet)').toLowerCase()]) : undefined;
}

export async function registerSharingView(projectId: string, projects: readonly RegistryProject[], profiles: Profiles): Promise<RegisterSharingView | undefined> {
  const project = projects.find((p) => p.id === projectId);
  if (!project) return undefined;
  const byId = new Map((await profiles.all()).map((p) => [p.projectId, p]));
  const key = worksheetKey(project, byId.get(projectId));
  return {
    projectId,
    shared: isShared(byId.get(projectId)),
    others: key ? projects.filter((p) => p.id !== projectId && worksheetKey(p, byId.get(p.id)) === key).map((p) => ({ id: p.id, name: p.name, shared: isShared(byId.get(p.id)) })) : [],
  };
}

export async function setRegisterSharing(projectId: string, shared: boolean, profiles: Profiles): Promise<void> {
  await profiles.put({ ...(await profiles.get(projectId)), projectId, registerSharing: shared ? 'project_id_column' : 'exclusive' });
}

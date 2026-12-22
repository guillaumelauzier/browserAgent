import type { LoopProject } from './types';

export interface PoolSaveTabsDeps {
  listProjects(): Promise<LoopProject[]>;
  getProject(id: string): Promise<LoopProject | undefined>;
  /** SessionTabService.afterSave with `recordNotice`: opens the loop's session tabs, or records why it held them back. */
  afterSave(projectId: string, projectChoice: boolean | undefined): Promise<unknown>;
  /** The UI event a loop change sends; an open dashboard reloads its session-tab panel on it. */
  emit(project: LoopProject): void;
}

/**
 * After a researcher pool is saved (#66), the loops linked to it open their
 * session tabs when the owner chose so. The pool save's response does not
 * wait for this (it can open a dozen tabs), so each loop is announced again
 * once its open has finished: a dashboard that loaded before then would
 * otherwise never show the held-back batch's notice or the new tabs (#196,
 * second flake: "13 new tabs would be opened" never rendered under CI load).
 * The project is re-read so the event never carries a stale copy. Loops run
 * one after another; one loop's failure does not skip the others.
 */
export async function openTabsAfterPoolSave(registryProjectId: string, d: PoolSaveTabsDeps): Promise<void> {
  let failure: unknown;
  for (const lp of await d.listProjects()) {
    if (lp.orchestration?.registryProjectId !== registryProjectId) continue;
    try {
      await d.afterSave(lp.id, lp.autoOpenOnSave);
    } catch (e) {
      failure ??= e;
    }
    const fresh = await d.getProject(lp.id).catch(() => undefined);
    if (fresh) d.emit(fresh);
  }
  if (failure !== undefined) throw failure;
}

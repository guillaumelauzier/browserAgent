import { assertConfirmed, previewDraft, type PreviewResult } from '../research/orchestration/configDraft';
import { RegistryError, migrateLegacyLoopProject, type RegistryProject } from '../research/orchestration/registry';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRepository } from '../research/loop/LoopRepository';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';

/** Project registry (#28) and its editor (#29). Local-only data; nothing here leaves the extension. */
export interface OrchestrationDeps {
  registry: RegistryStore;
  loops: Pick<LoopRepository, 'getProject'>;
  now?: () => number;
}

type OrchRequest = Extract<UiRequest, { type: `orch${string}` }>;

export function isOrchestrationRequest(req: UiRequest): req is OrchRequest {
  return req.type.startsWith('orch');
}

export async function routeOrchestration(req: OrchRequest, d: OrchestrationDeps): Promise<UiResponseMap[OrchRequest['type']]> {
  const now = (d.now ?? Date.now)();
  switch (req.type) {
    case 'orchList':
      return d.registry.list();
    case 'orchPreview':
      return preview(req.draft, d, now);
    case 'orchSave': {
      const r = await preview(req.draft, d, now);
      if (!r.ok) throw new RegistryError(r.problems[0]!, 'invalid', r.problems);
      assertConfirmed(r.preview, req.confirmDestructive === true);
      return d.registry.save(r.preview.project, req.draft.baseRevision);
    }
    case 'orchMigrateLegacy': {
      const lp = await d.loops.getProject(req.loopId);
      if (!lp) throw new RegistryError('No such research loop.', 'not_found');
      const p = migrateLegacyLoopProject(lp, now);
      const existing = await d.registry.get(p.id);
      return existing ?? d.registry.save(p, null);
    }
  }
}

async function preview(draft: Parameters<typeof previewDraft>[0], d: OrchestrationDeps, now: number): Promise<PreviewResult> {
  const all: RegistryProject[] = await d.registry.list();
  const current = draft.projectId ? all.find((p) => p.id === draft.projectId) : undefined;
  return previewDraft(draft, current, all, now);
}

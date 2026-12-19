import { assertConfirmed, previewDraft, type PreviewResult } from '../research/orchestration/configDraft';
import { RegistryError, migrateLegacyLoopProject, type RegistryProject } from '../research/orchestration/registry';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { LoopRollover } from '../research/loop/coordinatorRollover';
import type { LoopRepository } from '../research/loop/LoopRepository';
import { AgentError } from '../shared/types/results';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';

/** Project registry (#28) and its editor (#29). Local-only data; nothing here leaves the extension. */
export interface OrchestrationDeps {
  registry: RegistryStore;
  loops: Pick<LoopRepository, 'getProject'>;
  now?: () => number;
  /** Coordinator rollover of linked loops (#31). Absent: rollover requests are refused. */
  rollover?: Pick<LoopRollover, 'status' | 'start' | 'capture' | 'confirm' | 'cancel'>;
}

const LOOP_ID = /^[\w:.-]{1,200}$/;
const MAX_REPLY_CHARS = 200_000;

function rolloverOf(d: OrchestrationDeps, loopId: unknown): { r: NonNullable<OrchestrationDeps['rollover']>; id: string } {
  if (!d.rollover) throw new AgentError('INVALID_STATE', 'Coordinator rollover is not available here.');
  if (typeof loopId !== 'string' || !LOOP_ID.test(loopId)) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
  return { r: d.rollover, id: loopId };
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new AgentError('INVALID_ACTION', `Paste ${what} first.`);
  if (v.length > max) throw new AgentError('INVALID_ACTION', `The ${what} is too long.`);
  return v;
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
    case 'orchRolloverStatus': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.status(id);
    }
    case 'orchRolloverStart': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.start(id);
    }
    case 'orchRolloverCapture': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.capture(id, text(req.url, 'the new conversation link', 2_000).trim());
    }
    case 'orchRolloverConfirm': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.confirm(id, text(req.reply, "the new coordinator's reply", MAX_REPLY_CHARS));
    }
    case 'orchRolloverCancel': {
      const { r, id } = rolloverOf(d, req.loopId);
      return r.cancel(id);
    }
  }
}

async function preview(draft: Parameters<typeof previewDraft>[0], d: OrchestrationDeps, now: number): Promise<PreviewResult> {
  const all: RegistryProject[] = await d.registry.list();
  const current = draft.projectId ? all.find((p) => p.id === draft.projectId) : undefined;
  return previewDraft(draft, current, all, now);
}

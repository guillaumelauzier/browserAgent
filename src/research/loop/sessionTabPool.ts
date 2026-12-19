/**
 * Session tabs for researcher pools (#66 with #28, #29, #31).
 *
 * A research loop linked to a registry project (./orchestrationLink.ts) is
 * driven by the registry's roster, not by the loop's own fixed roster. This
 * module maps that roster to the planner's generic session list:
 *
 *   - the ACTIVE coordinator generation, under the stable session ID
 *     `coordinator` (so a rollover moves the tab association instead of
 *     creating a new session), labelled with its generation;
 *   - every researcher that has a conversation, any number per provider, with
 *     its stable researcher ID as the session ID, its label, provider, role
 *     and enabled flag; the Gemini account binding becomes the planner's
 *     account check;
 *   - never an archived coordinator generation, and never a removed
 *     researcher (it is no longer in the registry).
 *
 * While a coordinator rollover is in progress the coordinator is held: the
 * planner refuses to open or focus it, so the owner's tab cannot race the
 * rollover's capture of the new conversation.
 *
 * `poolSessionTabProject` is pure. `sessionTabProjectsFor` only reads the
 * registry and the rollover state: it never acquires a lease, touches the
 * scheduler or sends anything. Unlinked loops keep `loopSessionTabProjects`.
 */
import type { RegistryProject } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import type { ConfiguredSessionTab, SessionTabProject } from './SessionTabPlan';
import { loopSessionTabProjects } from './sessionTabs';
import type { LoopProject } from './types';

const FINISHED: readonly LoopProject['status'][] = ['completed', 'stopped', 'failed'];

export interface PoolTabState {
  /** A coordinator rollover for this registry project has not reached a terminal state. */
  rolloverInProgress?: boolean;
}

/** Maps a loop linked to registry project `rp` to the planner's session list. Pure. */
export function poolSessionTabProject(loop: Pick<LoopProject, 'id' | 'config' | 'status'>, rp: RegistryProject | undefined, state: PoolTabState = {}): SessionTabProject {
  const base = { id: loop.id, name: loop.config.projectName, enabled: true };
  // The pool is gone: nothing to open (the engine refuses to run the loop too).
  if (!rp) return { ...base, archived: true, sessions: [] };
  const active = rp.coordinator.active;
  const coordinator: ConfiguredSessionTab = {
    projectId: loop.id,
    sessionId: 'coordinator',
    platform: 'chatgpt',
    url: active.conversationUrl,
    enabled: true,
    role: 'coordinator',
    label: `Coordinator (generation ${active.generation})`,
    generation: active.generation,
    ...(state.rolloverInProgress && { hold: 'rollover_in_progress' as const }),
  };
  const researchers = rp.researchers.flatMap((r): ConfiguredSessionTab[] => {
    if (!r.conversationUrl) return [];
    return [
      {
        projectId: loop.id,
        sessionId: r.id,
        platform: r.provider,
        url: r.conversationUrl,
        enabled: r.enabled,
        role: 'researcher',
        label: r.label || r.id,
        ...(r.role.trim() && { roleText: r.role.trim().slice(0, 120) }),
        ...(r.provider === 'gemini' && r.account?.index !== undefined && { account: `u${r.account.index}` }),
      },
    ];
  });
  return { ...base, archived: FINISHED.includes(loop.status) || rp.archived, sessions: [coordinator, ...researchers] };
}

export interface PoolTabSources {
  registry: Pick<RegistryStore, 'get'>;
  /** Rollover state (RolloverManager.isFrozen); without it the coordinator is never held. */
  rollover?: { isFrozen(registryProjectId: string): Promise<boolean> };
}

/**
 * Every loop as the planner sees it: linked loops from the registry's current
 * state (read on every plan, so a committed rollover or an edited roster is
 * picked up without any event), unlinked loops exactly as before.
 */
export async function sessionTabProjectsFor(loops: readonly LoopProject[], src: PoolTabSources): Promise<SessionTabProject[]> {
  return Promise.all(
    loops.map(async (lp) => {
      if (!lp.orchestration) return loopSessionTabProjects([lp])[0]!;
      const id = lp.orchestration.registryProjectId;
      const [rp, frozen] = await Promise.all([src.registry.get(id), src.rollover ? src.rollover.isFrozen(id).catch(() => true) : Promise.resolve(false)]);
      return poolSessionTabProject(lp, rp, { rolloverInProgress: frozen });
    }),
  );
}

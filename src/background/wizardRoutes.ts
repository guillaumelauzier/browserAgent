import type { TabsPort } from '../browser/tabs/TabManager';
import { previewDraft } from '../research/orchestration/configDraft';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import { poolSessionTabProject } from '../research/loop/sessionTabPool';
import type { SessionTabService } from '../research/loop/sessionTabs';
import { DEFAULT_SESSION_TAB_LIMITS, SESSION_TAB_CONFIRM_ABOVE, planOpenSessions, type SessionTabAssociation } from '../research/loop/SessionTabPlan';
import type { LoopProject } from '../research/loop/types';
import { AgentError } from '../shared/types/results';
import type { UiRequest, UiResponseMap, WizardTabsPreview } from '../shared/types/messages';

/**
 * Project setup wizard (#29, #66): read-only routes the wizard needs that the
 * registry and session-tab routes do not offer. Nothing here saves, opens a
 * tab, groups, sends or starts anything, and no conversation URL is returned.
 */
export interface WizardDeps {
  registry: Pick<RegistryStore, 'list'>;
  loops(): Promise<LoopProject[]>;
  sessionTabs?: Pick<SessionTabService, 'projects' | 'preferences' | 'status'>;
  tabs: Pick<TabsPort, 'list'>;
  now?: () => number;
}

/** Stands for the research loop the wizard will create; never stored. */
export const WIZARD_NEW_LOOP_ID = 'wizard-new-loop';
const ID = /^[\w:.-]{1,200}$/;

type WizardRequest = Extract<UiRequest, { type: `wizard${string}` }>;

export function isWizardRequest(req: UiRequest): req is WizardRequest {
  return req.type.startsWith('wizard');
}

export async function routeWizard(req: WizardRequest, d: WizardDeps): Promise<UiResponseMap[WizardRequest['type']]> {
  switch (req.type) {
    case 'wizardTabsPreview':
      return tabsPreview(req.draft, req.loopId, d);
  }
}

/**
 * The session tabs a draft would open once it is saved and linked: the same
 * planner as "Open sessions" (planOpenSessions), run against the draft's
 * preview, every other configured project, the open tabs and the stored
 * associations. Planning only.
 */
async function tabsPreview(draft: Parameters<typeof previewDraft>[0], loopId: unknown, d: WizardDeps): Promise<WizardTabsPreview> {
  if (!d.sessionTabs) throw new AgentError('INVALID_STATE', 'Session tabs are not available.');
  if (loopId !== undefined && (typeof loopId !== 'string' || !ID.test(loopId))) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
  const all = await d.registry.list();
  const current = draft?.projectId ? all.find((p) => p.id === draft.projectId) : undefined;
  const r = previewDraft(draft, current, all, (d.now ?? Date.now)());
  if (!r.ok) return { ok: false, problems: r.problems };
  const loops = await d.loops();
  const linked = current ? loops.find((l) => l.orchestration?.registryProjectId === current.id) : undefined;
  const loop = loopId !== undefined ? loops.find((l) => l.id === loopId) : linked;
  if (loopId !== undefined && !loop) throw new AgentError('NOT_FOUND', 'No such research loop.');
  const target = loop ?? { id: WIZARD_NEW_LOOP_ID, status: 'draft' as const, config: { projectName: r.preview.project.name } as LoopProject['config'] };
  const mapped = poolSessionTabProject(target, r.preview.project);
  const t = d.sessionTabs;
  const [projects, prefs, status, open] = await Promise.all([t.projects(), t.preferences(), t.status(), d.tabs.list()]);
  const associations: SessionTabAssociation[] = status.map(({ previousTabs: _p, ...a }) => a);
  const plan = planOpenSessions({
    projects: [...projects.filter((p) => p.id !== target.id), mapped],
    scope: { kind: 'project', projectId: target.id },
    existingTabs: open.map((x) => ({ id: x.id, url: x.url })),
    associations,
    preferences: prefs,
    // The wizard opens through "Open sessions" (an owner request, never self-confirmed above the threshold).
    trigger: 'user',
    limits: DEFAULT_SESSION_TAB_LIMITS,
  });
  const { actions: _actions, ...view } = plan;
  return { ok: true, plan: view, prefs, limits: { ...DEFAULT_SESSION_TAB_LIMITS, confirmAbove: SESSION_TAB_CONFIRM_ABOVE }, ...(loop && { loop: { id: loop.id, name: loop.config.projectName } }) };
}

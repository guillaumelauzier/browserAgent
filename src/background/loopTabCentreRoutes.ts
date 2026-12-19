/**
 * Research tab control centre routes (loopTabs* family, #66 follow-up).
 *
 * Every request comes from the extension's own pages (the background message
 * listener refuses web pages). Nothing here types into a page or sends a
 * prompt: opening, importing, focusing and assigning are navigation or local
 * configuration; running a task goes through the loop engine's own commands
 * and the existing authorized start gate. Tab URLs never reach a log.
 */
import { draftFromProject, newRow, previewDraft, assertConfirmed } from '../research/orchestration/configDraft';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { ResearchLoopEngine } from '../research/loop/ResearchLoopEngine';
import { authorizedStartGate, loopSessionTabProjects, type SessionTabService } from '../research/loop/sessionTabs';
import { SESSION_TAB_CONFIRM_ABOVE, type SessionTabProject } from '../research/loop/SessionTabPlan';
import { isTabGroupColor } from '../research/loop/projectTabGroups';
import { importPlanView, projectResearchView, tabRunTargets, type TabCentreProject, type TabCentreView, type TabRunResult } from '../research/loop/tabInventory';
import { LOOP_AGENTS, SESSION_PLATFORM, type LoopAgent, type LoopProject, type LoopSessionKey, type LoopStatus } from '../research/loop/types';
import { AgentError, toActionError } from '../shared/types/results';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';

export interface TabCentreDeps {
  engine: ResearchLoopEngine;
  sessionTabs?: SessionTabService;
  /** Researcher pools (registry). Without it, tabs can be assigned to unlinked loops only. */
  registry?: Pick<RegistryStore, 'get' | 'list' | 'save'>;
  now?: () => number;
}

type CentreRequest = Extract<
  UiRequest,
  {
    type:
      | 'loopTabsInventory'
      | 'loopTabsOpenUrl'
      | 'loopTabsImportPreview'
      | 'loopTabsImport'
      | 'loopTabsFocus'
      | 'loopTabsCloseDuplicates'
      | 'loopTabsAssign'
      | 'loopTabsPauseSession'
      | 'loopTabsRun'
      | 'loopTabsGroups'
      | 'loopTabsGroupStyle'
      | 'loopTabsGroupMove'
      | 'loopTabsGroupClosePreview'
      | 'loopTabsGroupClose';
  }
>;

const CENTRE_TYPES: readonly string[] = [
  'loopTabsInventory',
  'loopTabsOpenUrl',
  'loopTabsImportPreview',
  'loopTabsImport',
  'loopTabsFocus',
  'loopTabsCloseDuplicates',
  'loopTabsAssign',
  'loopTabsPauseSession',
  'loopTabsRun',
  'loopTabsGroups',
  'loopTabsGroupStyle',
  'loopTabsGroupMove',
  'loopTabsGroupClosePreview',
  'loopTabsGroupClose',
];

export function isTabCentreRequest(req: UiRequest): req is CentreRequest {
  return CENTRE_TYPES.includes(req.type);
}

const ID = /^[\w:.-]{1,200}$/;
const MAX_TEXT = 100_000;
const MAX_IDS = 500;

function id(v: unknown, what: string): string {
  if (typeof v === 'string' && ID.test(v)) return v;
  throw new AgentError('INVALID_ACTION', `Invalid ${what}.`);
}
function tabId(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
  throw new AgentError('INVALID_ACTION', 'Invalid tab.');
}
function tabIds(v: unknown): number[] {
  if (!Array.isArray(v) || v.length > MAX_IDS) throw new AgentError('INVALID_ACTION', 'Invalid tab selection.');
  return v.map(tabId);
}
function text(v: unknown): string {
  if (typeof v !== 'string' || v.length > MAX_TEXT) throw new AgentError('INVALID_ACTION', 'The pasted list is too long.');
  return v;
}

function tabsOf(d: TabCentreDeps): SessionTabService {
  if (!d.sessionTabs) throw new AgentError('INVALID_STATE', 'Session tabs are not available.');
  return d.sessionTabs;
}

export async function routeTabCentre(req: CentreRequest, d: TabCentreDeps): Promise<UiResponseMap[CentreRequest['type']]> {
  const t = tabsOf(d);
  switch (req.type) {
    case 'loopTabsInventory':
      return centreView(d, t);
    case 'loopTabsOpenUrl':
      return t.openUrl(text(req.url), { active: req.active !== false });
    case 'loopTabsImportPreview':
      return importPlanView(await t.previewImport(text(req.text)));
    case 'loopTabsImport': {
      const r = await t.importLinks(text(req.text), { confirmed: req.confirmed === true });
      return { ...r, plan: importPlanView(r.plan) };
    }
    case 'loopTabsFocus':
      await t.focus(tabId(req.tabId));
      return true as const;
    case 'loopTabsCloseDuplicates':
      if (req.confirmed !== true) throw new AgentError('INVALID_ACTION', 'Confirm before duplicate tabs are closed.');
      return t.closeDuplicates(tabIds(req.tabIds));
    case 'loopTabsAssign':
      return assign(d, t, req);
    case 'loopTabsPauseSession': {
      const projectId = id(req.projectId, 'project');
      const sessionId = id(req.sessionId, 'session');
      return req.paused === true ? d.engine.pauseSession(projectId, sessionId) : d.engine.resumeSession(projectId, sessionId);
    }
    case 'loopTabsRun':
      return run(d, t, req);
    case 'loopTabsGroups':
      return t.groupsView();
    case 'loopTabsGroupStyle': {
      const projectId = id(req.projectId, 'project');
      if (req.color !== undefined && !isTabGroupColor(req.color)) throw new AgentError('INVALID_ACTION', 'Unknown tab group colour.');
      if (req.collapsed !== undefined && typeof req.collapsed !== 'boolean') throw new AgentError('INVALID_ACTION', 'Invalid collapsed state.');
      if (req.color === undefined && req.collapsed === undefined) throw new AgentError('INVALID_ACTION', 'Nothing to change.');
      return t.setGroupStyle(projectId, { ...(req.color !== undefined && { color: req.color }), ...(req.collapsed !== undefined && { collapsed: req.collapsed }) });
    }
    case 'loopTabsGroupMove':
      return t.moveIntoGroup(id(req.projectId, 'project'));
    case 'loopTabsGroupClosePreview': {
      const projectId = id(req.projectId, 'project');
      const lp = (await d.engine.view(projectId)).project;
      return { projectId, loopStatus: lp.status, tabs: await t.closeGroupPreview(projectId) };
    }
    case 'loopTabsGroupClose':
      return closeGroup(d, t, req);
  }
}

/**
 * Closes a project's tab group (owner decision 2026-12-19): only after the
 * owner confirmed the list of tabs; the project's research is paused first
 * through the guarded loop command (refused when the project is no longer in
 * the status the owner saw), and nothing is closed if pausing fails. Then the
 * tabs BrowserAgent opened are closed and the owner's tabs ungrouped, never
 * closed. Unrelated tabs are untouched.
 */
async function closeGroup(d: TabCentreDeps, t: SessionTabService, req: Extract<CentreRequest, { type: 'loopTabsGroupClose' }>): Promise<UiResponseMap['loopTabsGroupClose']> {
  const projectId = id(req.projectId, 'project');
  if (req.confirmed !== true) throw new AgentError('INVALID_ACTION', "Confirm before the project's tab group is closed.");
  if (!STATUS.includes(req.expectedStatus)) throw new AgentError('INVALID_ACTION', 'Refresh before closing (the status you saw is missing).');
  const lp = (await d.engine.view(projectId)).project;
  let status = lp.status;
  let paused = false;
  if (lp.status === 'running' || lp.status === 'awaiting_user') {
    const ack = await d.engine.command({ projectId, action: 'pause', expectedStatus: req.expectedStatus });
    status = ack.after;
    paused = true;
  } else if (lp.status !== req.expectedStatus) {
    throw new AgentError('INVALID_STATE', `The loop is now ${lp.status}, not ${req.expectedStatus}. Refresh before acting.`, false, { status: lp.status });
  }
  const r = await t.closeGroup(projectId);
  return { ...r, paused, status };
}

async function centreView(d: TabCentreDeps, t: SessionTabService): Promise<TabCentreView> {
  const inventory = await t.inventory();
  const [loops, planned, prefs, status] = await Promise.all([d.engine.list(), t.projects(), t.preferences(), t.status()]);
  const projects: TabCentreProject[] = [];
  for (const lp of loops) {
    const mapped = planned.find((p) => p.id === lp.id) ?? loopSessionTabProjects([lp])[0]!;
    const detail = await d.engine.view(lp.id).catch(() => undefined);
    const sessionIds = mapped.sessions.map((s) => s.sessionId);
    const pool = lp.orchestration && d.registry ? await d.registry.get(lp.orchestration.registryProjectId).catch(() => undefined) : undefined;
    const revision = pool?.revision;
    projects.push({
      id: lp.id,
      name: lp.config.projectName,
      loopStatus: lp.status,
      linked: !!lp.orchestration,
      ...(revision !== undefined && { revision }),
      archived: mapped.archived === true,
      sessions: assignTargets(lp, mapped),
      research: detail ? projectResearchView(detail, sessionIds, { now: (d.now ?? Date.now)(), ...(pool && { pool }) }) : { projectId: lp.id, loopStatus: lp.status, sessions: [], pendingConfirmations: [], blocked: [], activeAssignments: 0 },
      gate: authorizedStartGate(lp, prefs, status, mapped),
    });
  }
  return { inventory, projects, confirmAbove: SESSION_TAB_CONFIRM_ABOVE };
}

/** Sessions a tab can be assigned to: the fixed roster of an unlinked loop (every slot, configured or not), or a pool's coordinator and researchers. */
function assignTargets(lp: LoopProject, mapped: SessionTabProject): TabCentreProject['sessions'] {
  if (lp.orchestration) return mapped.sessions.map((s) => ({ sessionId: s.sessionId, label: s.label ?? s.sessionId, role: s.role ?? 'researcher', platform: s.platform, enabled: s.enabled }));
  return (['coordinator', ...LOOP_AGENTS] as LoopSessionKey[]).map((key) => ({
    sessionId: key,
    label: mapped.sessions.find((s) => s.sessionId === key)?.label ?? key,
    role: key === 'coordinator' ? 'coordinator' : 'researcher',
    platform: SESSION_PLATFORM[key],
    enabled: key === 'coordinator' || lp.config.agents[key].enabled,
  }));
}

/**
 * Assigns an open conversation tab to a session: writes the tab's
 * conversation into the project's configuration through the same paths the
 * editors use (the loop's updateConfig, or the pool's compare-and-set save
 * with its preview and cross-project checks), then remembers the tab. A
 * running loop must be paused first. Nothing is typed or sent.
 */
async function assign(d: TabCentreDeps, t: SessionTabService, req: Extract<CentreRequest, { type: 'loopTabsAssign' }>): Promise<UiResponseMap['loopTabsAssign']> {
  const projectId = id(req.projectId, 'project');
  const sessionId = id(req.sessionId, 'session');
  const tid = tabId(req.tabId);
  const inv = await t.inventory();
  const tab = inv.tabs.find((x) => x.tabId === tid);
  if (!tab) throw new AgentError('TAB_NOT_FOUND', 'That tab is no longer open.');
  if (!tab.conversation || tab.provider === 'other') throw new AgentError('INVALID_ACTION', 'Only a tab showing an existing ChatGPT, Perplexity or Gemini conversation can be assigned.');
  if (tab.duplicateOf !== undefined) throw new AgentError('INVALID_ACTION', 'Another tab already shows this conversation: assign that tab, or close the duplicate first.');
  if (tab.mapping && !(tab.mapping.projectId === projectId && tab.mapping.sessionId === sessionId)) {
    throw new AgentError('INVALID_STATE', `This conversation is already used by ${tab.mapping.projectName} (${tab.mapping.label}). A conversation belongs to one session.`);
  }
  const lp = (await d.engine.view(projectId)).project;
  if (lp.status === 'running') throw new AgentError('INVALID_STATE', 'Pause the loop before changing its configuration.');
  if (lp.status === 'completed') throw new AgentError('INVALID_STATE', 'This research is complete.');
  const url = tab.url;
  let assigned = sessionId;
  if (!lp.orchestration) {
    if (!(['coordinator', ...LOOP_AGENTS] as string[]).includes(sessionId)) throw new AgentError('INVALID_ACTION', 'Unknown session for this loop.');
    const key = sessionId as LoopSessionKey;
    if (SESSION_PLATFORM[key] !== tab.provider) throw new AgentError('INVALID_ACTION', `This tab is a ${tab.provider} conversation; that session needs ${SESSION_PLATFORM[key]}.`);
    await d.engine.updateConfig(projectId, {
      projectName: lp.config.projectName,
      coordinatorUrl: key === 'coordinator' ? url : lp.config.coordinatorUrl,
      ...(key !== 'coordinator' && { [key as LoopAgent]: { url } }),
    });
  } else {
    if (!d.registry) throw new AgentError('INVALID_STATE', 'Researcher pools are not available here.');
    if (sessionId === 'coordinator') throw new AgentError('INVALID_ACTION', "A pool's coordinator changes only through a coordinator rollover.");
    if (tab.provider !== 'perplexity' && tab.provider !== 'gemini') throw new AgentError('INVALID_ACTION', 'Pool researchers are Perplexity or Gemini conversations.');
    const rp = await d.registry.get(lp.orchestration.registryProjectId);
    if (!rp) throw new AgentError('NOT_FOUND', 'The researcher pool no longer exists.');
    if (req.expectedRevision !== undefined && req.expectedRevision !== rp.revision) throw new AgentError('INVALID_STATE', 'The researcher pool changed since you looked. Refresh before assigning.');
    const draft = draftFromProject(rp);
    if (sessionId === 'new') {
      draft.rows.push({ ...newRow(tab.provider, draft.rows), conversationUrl: url });
    } else {
      const row = draft.rows.find((r) => r.id === sessionId);
      if (!row) throw new AgentError('INVALID_ACTION', 'That researcher is not in the pool.');
      if (row.provider !== tab.provider) throw new AgentError('INVALID_ACTION', `This tab is a ${tab.provider} conversation; that researcher is ${row.provider}.`);
      row.conversationUrl = url;
    }
    const others = (await d.registry.list()).filter((p) => p.id !== rp.id);
    const r = previewDraft(draft, rp, others, (d.now ?? Date.now)());
    if (!r.ok) throw new AgentError('INVALID_ACTION', r.problems[0] ?? 'The assignment was refused.');
    assertConfirmed(r.preview, req.confirmed === true);
    const saved = await d.registry.save(r.preview.project, rp.revision);
    if (sessionId === 'new') {
      assigned = saved.researchers.find((x) => x.conversationUrl && conversationMatches(x.conversationUrl, url))?.id ?? sessionId;
    }
  }
  const adopted = await t.adopt(projectId, assigned, tid);
  return { projectId, sessionId: assigned, adopted };
}

function conversationMatches(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.toString() === y.toString();
  } catch {
    return false;
  }
}

const STATUS: readonly LoopStatus[] = ['draft', 'running', 'paused', 'awaiting_user', 'completed', 'stopped', 'failed'];

/**
 * Project-specific or selected-tab task execution. Start goes through the
 * authorized start gate and the engine's guarded command (refused when the
 * project is no longer in the status the owner saw). With tabs selected,
 * pause and resume act on those sessions only; unassigned tabs are refused
 * with a reason. Above the bulk threshold the owner confirms first.
 */
async function run(d: TabCentreDeps, t: SessionTabService, req: Extract<CentreRequest, { type: 'loopTabsRun' }>): Promise<TabRunResult> {
  if (req.action !== 'start' && req.action !== 'pause' && req.action !== 'resume') throw new AgentError('INVALID_ACTION', 'Unknown action.');
  const expected = (pid: string): LoopStatus | undefined => {
    const v = req.expected?.[pid];
    return v && STATUS.includes(v) ? v : undefined;
  };
  let targets: { projectId: string; sessionIds?: string[] }[];
  let refused: TabRunResult['refused'] = [];
  if (req.tabIds !== undefined) {
    const sel = tabRunTargets(await t.inventory(), tabIds(req.tabIds));
    targets = sel.projects;
    refused = sel.refused;
  } else {
    if (!Array.isArray(req.projectIds) || req.projectIds.length > MAX_IDS) throw new AgentError('INVALID_ACTION', 'Select at least one project.');
    targets = [...new Set(req.projectIds.map((p) => id(p, 'project')))].map((projectId) => ({ projectId }));
  }
  const units = targets.reduce((n, x) => n + (req.action !== 'start' && x.sessionIds ? x.sessionIds.length : 1), 0);
  if (units > SESSION_TAB_CONFIRM_ABOVE && req.confirmed !== true) return { results: [], refused, needsConfirmation: true };

  const [prefs, status, planned] = await Promise.all([t.preferences(), t.status(), t.projects()]);
  const results: TabRunResult['results'] = [];
  for (const target of targets) {
    try {
      if (req.action !== 'start' && target.sessionIds) {
        // Per-tab pause or resume: only the selected sessions of this project.
        let p: LoopProject | undefined;
        for (const s of target.sessionIds) p = req.action === 'pause' ? await d.engine.pauseSession(target.projectId, s) : await d.engine.resumeSession(target.projectId, s);
        results.push({ projectId: target.projectId, ok: true, sessions: target.sessionIds, ...(p && { status: p.status }) });
        continue;
      }
      const lp = (await d.engine.view(target.projectId)).project;
      const want = expected(target.projectId);
      if (!want) throw new AgentError('INVALID_ACTION', 'Refresh the control centre before acting (the status you saw is missing).');
      if (req.action === 'start') {
        const mapped = planned.find((p) => p.id === lp.id) ?? loopSessionTabProjects([lp])[0];
        const gate = authorizedStartGate(lp, prefs, status, mapped);
        if (!gate.allowed) throw new AgentError('INVALID_STATE', `Not ready to start: ${gate.reasons.join(' ')}`);
      }
      const ack = await d.engine.command({ projectId: target.projectId, action: req.action, expectedStatus: want });
      results.push({ projectId: target.projectId, ok: true, status: ack.after });
    } catch (e) {
      results.push({ projectId: target.projectId, ok: false, error: toActionError(e).message });
    }
  }
  return { results, refused };
}

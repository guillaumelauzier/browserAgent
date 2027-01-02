import { SCOPES, type GoogleAuth } from '../integrations/google-sheets/GoogleAuth';
import { deriveOverview, type LoopOverview, type ProjectOverviewInput } from '../research/loop/overview';
import type { OwnerAlertPrefsStore } from '../research/loop/ownerAlerts';
import type { ResearchLoopEngine } from '../research/loop/ResearchLoopEngine';
import type { LoopCapacity } from '../research/loop/capacity';
import { setConfirmationPolicy } from '../research/loop/confirmationAnswer';
import type { LeaseStore } from '../research/orchestration/leases';
import type { RegistryStore } from '../research/orchestration/RegistryStore';
import type { SchedulerStateStore } from '../research/orchestration/scheduler';
import { authorizedStartGate, loopSessionTabProjects, sessionTabRows, type SessionTabService } from '../research/loop/sessionTabs';
import type { OpenSessionsPlan, SessionTabScope } from '../research/loop/SessionTabPlan';
import type { ExactOwnerAction } from '../research/loop/exactLoop';
import { AgentError } from '../shared/types/results';
import type { LoopDriveStatus, SessionTabPreview, UiRequest, UiResponseMap } from '../shared/types/messages';
import { isTabCentreRequest, routeTabCentre } from './loopTabCentreRoutes';

export interface LoopDeps {
  engine: ResearchLoopEngine;
  google: Pick<GoogleAuth, 'status' | 'getToken'> & Partial<Pick<GoogleAuth, 'connect'>>;
  /** Session tabs (#66). Requests reach it only from the extension's own pages (see the background message listener). */
  sessionTabs?: SessionTabService;
  /** Capacity view (items 62, 63, 69): read-only. */
  capacity?: Pick<LoopCapacity, 'view'>;
  /** Researcher pools, for assigning tabs from the tab control centre (compare-and-set saves). */
  registry?: Pick<RegistryStore, 'get' | 'list' | 'save'>;
  /** Control centre (read-only): pool names, live leases and scheduler cooldowns. Absent: durable records only. */
  overview?: {
    registry?: Pick<RegistryStore, 'get'>;
    leases?: Pick<LeaseStore, 'live'>;
    scheduler?: { store: Pick<SchedulerStateStore, 'load'>; poolId?: string };
  };
  /** Owner alerts (item 72): local preferences, and the alert after an emergency stop. */
  alerts?: {
    prefs: Pick<OwnerAlertPrefsStore, 'get' | 'setNotifyWithName'>;
    onEmergencyStop?: (r: { stopped: string[] }) => void;
  };
  now?: () => number;
}

const ID = /^[\w:.-]{1,200}$/;
const MAX_SCOPE_PROJECTS = 100;

/** Requests come from extension pages only, but the scope is still checked before it is used. */
function scopeOf(raw: unknown): SessionTabScope {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : undefined);
  if (r.kind === 'all') return { kind: 'all' };
  if (r.kind === 'projects') {
    // Restore or open selected projects (one confirmation for the whole set).
    if (!Array.isArray(r.projectIds) || r.projectIds.length === 0 || r.projectIds.length > MAX_SCOPE_PROJECTS) throw new AgentError('INVALID_ACTION', 'Select between 1 and 100 projects.');
    const ids = r.projectIds.map(id);
    if (ids.some((x) => x === undefined)) throw new AgentError('INVALID_ACTION', 'Unknown session tab scope.');
    return { kind: 'projects', projectIds: [...new Set(ids as string[])] };
  }
  const projectId = id(r.projectId);
  if (r.kind === 'project' && projectId) return { kind: 'project', projectId };
  const sessionId = id(r.sessionId);
  if (r.kind === 'session' && projectId && sessionId) return { kind: 'session', projectId, sessionId };
  throw new AgentError('INVALID_ACTION', 'Unknown session tab scope.');
}

/** Exact mode owner actions, checked before use (extension pages only, but still validated). */
function exactActionOf(raw: unknown): ExactOwnerAction {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : undefined);
  if (r.kind === 'skip' || r.kind === 'recheck_submission' || r.kind === 'accept_submitted' || r.kind === 'confirm_sent' || r.kind === 'confirm_not_sent') return { kind: r.kind };
  const researcherId = id(r.researcherId);
  if (r.kind === 'assign' && researcherId) return { kind: 'assign', researcherId };
  const fileId = id(r.fileId);
  if (r.kind === 'pick' && fileId) return { kind: 'pick', fileId };
  throw new AgentError('INVALID_ACTION', 'Unknown exact-mode action.');
}

/** The UI never receives the plan's URLs. */
const viewOf = ({ actions: _actions, ...rest }: OpenSessionsPlan): SessionTabPreview => rest;

function tabsOf(d: LoopDeps): SessionTabService {
  if (!d.sessionTabs) throw new AgentError('INVALID_STATE', 'Session tabs are not available.');
  return d.sessionTabs;
}

type LoopRequest = Extract<UiRequest, { type: `loop${string}` }>;

export function isLoopRequest(req: UiRequest): req is LoopRequest {
  return req.type.startsWith('loop');
}

/** The continuous research loop (Milestone 7). */
export async function routeLoop(req: LoopRequest, d: LoopDeps): Promise<UiResponseMap[LoopRequest['type']]> {
  const e = d.engine;
  if (isTabCentreRequest(req)) return routeTabCentre(req, { engine: e, ...(d.sessionTabs && { sessionTabs: d.sessionTabs }), ...(d.registry && { registry: d.registry }) });
  switch (req.type) {
    case 'loopList':
      return e.list();
    case 'loopCreate':
      return e.create(req.input);
    case 'loopUpdate':
      return e.updateConfig(req.id, req.input);
    case 'loopGet':
      return e.view(req.id);
    case 'loopDelete':
      return e.remove(req.id);
    case 'loopLaunchPool':
      return e.launchPool(req.id, req.input);
    case 'loopInitialize':
      return e.initialize(req.id, { reinitialize: req.reinitialize === true });
    case 'loopConfirmConfig':
      return e.confirmConfig(req.id, req.accept);
    case 'loopImportReply':
      return e.importReply(req.id, req.input);
    case 'loopStart':
      return e.start(req.id);
    case 'loopPause':
      return e.pause(req.id);
    case 'loopResume':
      return e.resume(req.id);
    case 'loopStop':
      return e.stop(req.id);
    case 'loopRequestNext':
      return e.requestNext(req.id);
    case 'loopLinkRegistry':
      return e.linkRegistry(req.id, req.registryProjectId);
    case 'loopRolloverStatus':
      return e.rolloverStatus(req.id);
    case 'loopRollover':
      switch (req.action) {
        case 'begin':
          return e.rolloverBegin(req.id);
        case 'capture':
          return e.rolloverCapture(req.id, req.url ?? '');
        case 'send':
          return e.rolloverSend(req.id);
        case 'check':
          return e.rolloverCheck(req.id);
        case 'rollback':
          return e.rolloverRollback(req.id);
        default:
          throw new AgentError('INVALID_ACTION', 'Unknown rollover action.');
      }
    case 'loopRetryCoordinator':
      return e.retryCoordinator(req.id, { confirmDuplicate: req.confirmDuplicate === true });
    case 'loopRetryAgent':
      return e.retryAgent(req.id, req.agent, { assignmentId: req.assignmentId, turnId: req.turnId, confirmDuplicate: req.confirmDuplicate === true });
    case 'loopResolveUncertain':
      return e.resolveUncertain(req.turnId, req.sent);
    case 'loopRequestPublication':
      return e.requestPublication(req.assignmentId);
    case 'loopVerifyDrive':
      return e.verifyNow(req.id);
    case 'loopReviewWave':
      return e.reviewWave(req.id);
    case 'loopAttest':
      return e.attestPublication(req.assignmentId, req.url);
    case 'loopExactResolve':
      return e.exactResolve(req.assignmentId, exactActionOf(req.action));
    case 'loopOpenSession':
      await e.openSession(req.id, req.session);
      return true as const;
    case 'loopCommand':
      return e.command(req.command);
    case 'loopEmergencyStop': {
      const r = await e.emergencyStopAll();
      d.alerts?.onEmergencyStop?.(r);
      return r;
    }
    case 'loopPauseAll':
      return pauseAll(e);
    case 'loopOverview':
      return overview(d, req.projectId);
    case 'loopAlertPrefs':
      return d.alerts ? d.alerts.prefs.get() : { notifyWithName: [] };
    case 'loopSetAlertPrefs':
      if (!d.alerts) throw new AgentError('INVALID_STATE', 'Owner alerts are not available.');
      if (typeof req.projectId !== 'string' || !ID.test(req.projectId)) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
      await e.view(req.projectId);
      return d.alerts.prefs.setNotifyWithName(req.projectId, req.notifyWithName === true);
    case 'loopCapacity': {
      if (!d.capacity) throw new AgentError('INVALID_STATE', 'The capacity view is not available.');
      if (req.projectId !== undefined && (typeof req.projectId !== 'string' || !ID.test(req.projectId))) throw new AgentError('INVALID_ACTION', 'Unknown project.');
      return d.capacity.view(req.projectId);
    }
    case 'loopConfirmationPolicy':
      return setConfirmationPolicy(e, req);
    case 'loopTabsPrefs':
      return tabsOf(d).preferences();
    case 'loopTabsSetPrefs':
      return tabsOf(d).setPreferences(req.prefs);
    case 'loopTabsPreview':
      return viewOf(await tabsOf(d).preview(scopeOf(req.scope), { forceNewTab: req.forceNewTab === true, includeDisabled: req.includeDisabled === true }));
    case 'loopTabsOpen': {
      const r = await tabsOf(d).open(scopeOf(req.scope), { trigger: 'user', forceNewTab: req.forceNewTab === true, includeDisabled: req.includeDisabled === true, confirmed: req.confirmed === true });
      return { ...r, plan: viewOf(r.plan) };
    }
    case 'loopTabsClose': {
      const scope = scopeOf(req.sessionId === undefined ? { kind: 'project', projectId: req.projectId } : { kind: 'session', projectId: req.projectId, sessionId: req.sessionId });
      if (scope.kind === 'all' || scope.kind === 'projects') throw new AgentError('INVALID_ACTION', 'Close one project at a time.');
      return tabsOf(d).close(scope.projectId, scope.kind === 'session' ? scope.sessionId : undefined);
    }
    case 'loopTabsStatus': {
      const t = tabsOf(d);
      const project = (await e.view(req.projectId)).project;
      // Picks up a committed coordinator rollover or an edited pool before reporting.
      await t.reconcile();
      const [tabs, prefs, all, notice] = await Promise.all([t.status(project.id), t.preferences(), t.projects(), t.notice(project.id)]);
      // A linked loop is planned from its researcher pool; otherwise the loop's own roster.
      const mapped = all.find((x) => x.id === project.id) ?? loopSessionTabProjects([project])[0];
      return { rows: mapped ? sessionTabRows(mapped, tabs) : [], prefs, gate: authorizedStartGate(project, prefs, tabs, mapped), ...(notice && { notice }) };
    }
    case 'loopDriveStatus':
      return driveStatus(d);
    case 'loopDriveConnect':
      // Interactive: opens Google's consent screen for read-only Drive access.
      // An explicit Connect: the only sign-in allowed after Disconnect (owner decision 2026-12-20). Without
      // `connect` (test fakes) the plain interactive request is used, which is refused while disconnected.
      {
        const scopes = req.content ? [SCOPES.driveMetadata, SCOPES.driveReadonly] : [SCOPES.driveMetadata];
        await (d.google.connect ? d.google.connect(scopes, true, req.freshConsent === true) : d.google.getToken(scopes, true, true));
      }
      return driveStatus(d);
  }
}

async function driveStatus(d: LoopDeps): Promise<LoopDriveStatus> {
  const s = await d.google.status();
  return { configured: s.configured, method: s.method, ...(s.method === 'webAuthFlow' && s.redirectUrl && { redirectUrl: s.redirectUrl }), metadata: s.connected && (s.scopes.includes(SCOPES.driveMetadata) || s.scopes.includes(SCOPES.driveReadonly)), content: s.connected && s.scopes.includes(SCOPES.driveReadonly) };
}

/** Pauses every running loop; each stays resumable. Loops in another state are left alone. */
async function pauseAll(e: ResearchLoopEngine): Promise<{ paused: string[]; failed: { id: string; error: string }[] }> {
  const paused: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const p of await e.list()) {
    if (p.status !== 'running') continue;
    try {
      await e.pause(p.id);
      paused.push(p.id);
    } catch (err) {
      failed.push({ id: p.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { paused, failed };
}

/** The control centre's read-only overview. Live leases and cooldowns are best effort: a failed read shows durable state only. */
async function overview(d: LoopDeps, projectId: unknown): Promise<LoopOverview> {
  if (projectId !== undefined && (typeof projectId !== 'string' || !ID.test(projectId))) throw new AgentError('INVALID_ACTION', 'Unknown research loop.');
  const now = (d.now ?? Date.now)();
  const all = await d.engine.list();
  const projects = projectId === undefined ? all : all.filter((p) => p.id === projectId);
  if (projectId !== undefined && !projects.length) throw new AgentError('NOT_FOUND', 'Research loop not found.');
  const o = d.overview;
  const [leases, scheduler, prefs] = await Promise.all([
    o?.leases?.live(now).catch(() => undefined),
    o?.scheduler?.store.load(o.scheduler.poolId).catch(() => undefined),
    d.alerts?.prefs.get().catch(() => undefined),
  ]);
  const inputs: ProjectOverviewInput[] = [];
  for (const p of projects) {
    const view = await d.engine.view(p.id).catch(() => undefined);
    if (!view) continue;
    const pool = p.orchestration ? await o?.registry?.get(p.orchestration.registryProjectId).catch(() => undefined) : undefined;
    inputs.push({ detail: view, ...(pool && { pool }), coordinatorGeneration: view.ops.coordinatorGeneration, notifyWithName: !!prefs?.notifyWithName.includes(p.id) });
  }
  return deriveOverview(inputs, now, { ...(leases && { leases }), ...(scheduler && { scheduler }) });
}

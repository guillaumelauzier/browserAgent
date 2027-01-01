import type { BrowserController } from '../browser/BrowserController';
import type { TabsPort } from '../browser/tabs/TabManager';
import type { ApprovalManager } from '../security/approval/ApprovalManager';
import type { AuditLog } from '../security/audit/AuditLog';
import type { SettingsStore } from '../storage/settings/SettingsStore';
import type { EventHub } from './EventHub';
import type { FrameAccessTracker } from '../browser/frames/FrameReader';
import type { LookStore } from '../vision/LookStore';
import type { ExecutionOrchestrator } from '../agent/orchestrator/ExecutionOrchestrator';
import type { ProviderStore } from '../agent/providers/ProviderStore';
import { createProvider, testProvider } from '../agent/providers/providerFactory';
import { diagnoseToolCalling } from '../agent/providers/toolCallDiagnostic';
import type { ProviderHealth } from '../agent/providers/ProviderHealth';
import { AgentError, toActionError } from '../shared/types/results';
import type { SettingsPatch } from '../shared/types/settings';
import { checkEndpoint } from '../security/credentials';
import type { Envelope, UiRequest } from '../shared/types/messages';
import { isDataRequest, routeData, type DataDeps } from './dataRoutes';
import { isResearchRequest, routeResearch, type ResearchDeps } from './researchRoutes';
import { isLoopRequest, routeLoop, type LoopDeps } from './loopRoutes';
import { isOrchestrationRequest, routeOrchestration, type OrchestrationDeps } from './orchestrationRoutes';
import { isWizardRequest, routeWizard } from './wizardRoutes';
import { isWorkflowRequest, routeWorkflow, type WorkflowDeps } from './workflowRoutes';
import { isCrmRequest, routeCrm, type CrmDeps } from './crmRoutes';
import { redactCrmError } from '../crm/redact';
import { redactPanelError } from '../shared/privacy/panelError';
import { isMemoryRequest, routeMemory, type MemoryDeps } from './memoryRoutes';
import { isQaIssueRequest, routeQaIssue, type QaIssueDeps } from './qaIssueRoutes';
import { isQaPictureRequest, routeQaPicture } from './qaPictureRoutes';
import { isQaJourneyRequest, routeQaJourney } from './qaJourneyRoutes';
import { isQaRetestRequest, routeQaRetest } from './qaRetestRoutes';
import { isProjectRequest, routeProject } from './projectRoutes';
import type { ProjectService } from '../projects/ProjectService';
import { isCapabilityRequest, routeCapability } from './capabilityRoutes';
import type { CapabilityRuns } from '../capabilities/CapabilityRuns';
import { isQaRequest, routeQa, type QaDeps } from './qaRoutes';
import { isApplicationSheetRequest, routeApplicationSheet, type ApplicationSheetDeps } from './applicationSheetRoutes';
import { isBusinessRequest, routeBusiness } from './businessRoutes';
import type { BusinessDirectory } from '../business/sheets/directory';
import type { BusinessWorkbench } from '../business/workbench';
import { isCandidateRequest, routeCandidate, type CandidateDeps } from './candidateRoutes';
import type { Diagnostics } from './diagnostics';
import { BUILD_INFO, type BuildInfo } from '../shared/buildInfo';

export interface RouterDeps {
  controller: BrowserController;
  tabs: TabsPort;
  approvals: ApprovalManager;
  audit: AuditLog;
  settings: SettingsStore;
  hub: EventHub;
  orchestrator: ExecutionOrchestrator;
  providers: ProviderStore;
  /** Connection status, pre-task checks and model discovery of local servers. Absent: status reads "not probed". */
  providerHealth?: ProviderHealth;
  /** chrome-extension://<id>, named in local-server advice. */
  extensionOrigin?: string;
  data: DataDeps;
  research: ResearchDeps;
  frameAccess?: FrameAccessTracker;
  /** Screenshots last shown to the model, per task (memory only). */
  looks?: LookStore;
  loop: LoopDeps;
  /** Project registry (#28/#29). Absent: registry requests are refused. */
  orchestration?: OrchestrationDeps;
  /** Reusable workflows (M5). Absent: workflow requests are refused. */
  workflows?: WorkflowDeps;
  /** CRM enrichment (#70). Absent: CRM requests are refused. */
  crm?: CrmDeps;
  /** Application statuses in the owner's Sheet (#364). Absent: its requests are refused. */
  applicationSheet?: ApplicationSheetDeps;
  /** Project memory review (M9, #10). Absent: memory requests are refused. */
  memory?: MemoryDeps;
  /** Project profiles and run plans (#344). Absent: project requests are refused. */
  projects?: ProjectService;
  /** Runs of registered features (#370). Absent: those requests are refused. */
  capabilities?: CapabilityRuns;
  /** QA reports (#355). Absent: their requests are refused. */
  qa?: QaDeps;
  /** GitHub issues for QA findings (#356). Absent: their requests are refused. */
  qaIssues?: QaIssueDeps;
  /** Visual pictures (#350). Absent: their requests are refused. */
  qaPictures?: import('../qa/visual/PictureReview').PictureReview;
  /** Retests of QA findings (#357). Absent: their requests are refused. */
  qaRetests?: import('../qa/retest/RetestService').RetestService;
  qaJourneys?: import('../qa/journeys/JourneyService').JourneyService;
  /** Candidate profile (#342). Absent: candidate requests are refused. */
  candidate?: CandidateDeps;
  business?: BusinessWorkbench;
  companyDirectory?: BusinessDirectory;
  /** Browser self-test and diagnostics export (#144). Absent: those requests are refused. */
  diagnostics?: Pick<Diagnostics, 'selfTest' | 'export'>;
  /** Human verification (#157): shows a waiting task's tab. Absent: refused. */
  verification?: Pick<import('./verification').VerificationService, 'focusTask'>;
  /** The worker's build (#144); defaults to the bundle's own. */
  build?: BuildInfo;
}

/** Handles side-panel requests. Pure dispatch: all behaviour lives in the injected services. */
export async function routeRequest(req: UiRequest, d: RouterDeps): Promise<Envelope<unknown>> {
  try {
    const data = await dispatch(req, d);
    return { ok: true, data };
  } catch (err) {
    // Private URLs and secrets never reach the panel (#44 G3); CRM errors are already masked below.
    return { ok: false, error: redactPanelError(toActionError(err)) };
  }
}

async function dispatch(req: UiRequest, d: RouterDeps): Promise<unknown> {
  if (isDataRequest(req)) return routeData(req, d.data);
  if (isResearchRequest(req)) return routeResearch(req, d.research);
  if (isLoopRequest(req)) return routeLoop(req, d.loop);
  if (isOrchestrationRequest(req)) {
    if (!d.orchestration) throw new AgentError('INVALID_STATE', 'The project registry is not available.', false);
    return routeOrchestration(req, d.orchestration);
  }
  if (isWizardRequest(req)) {
    if (!d.orchestration) throw new AgentError('INVALID_STATE', 'The project registry is not available.', false);
    // Read-only: composed from the registry, the loops and the session tab service already wired here.
    return routeWizard(req, { registry: d.orchestration.registry, loops: () => d.loop.engine.list(), ...(d.loop.sessionTabs && { sessionTabs: d.loop.sessionTabs }), tabs: d.tabs });
  }
  if (isCrmRequest(req)) {
    if (!d.crm) throw new AgentError('INVALID_STATE', 'The CRM is not available.', false);
    // Every CRM error reaches the panel redacted (contact data, profile links, spreadsheet IDs).
    return routeCrm(req, d.crm).catch((e: unknown) => Promise.reject(redactCrmError(e)));
  }
  if (isMemoryRequest(req)) {
    if (!d.memory) throw new AgentError('INVALID_STATE', 'Memory is not available.', false);
    return routeMemory(req, d.memory);
  }
  // These come before the QA reports, whose test also matches their names.
  if (isQaIssueRequest(req)) {
    if (!d.qaIssues) throw new AgentError('INVALID_STATE', 'GitHub issues are not available.', false);
    return routeQaIssue(req, d.qaIssues);
  }
  if (isQaPictureRequest(req)) {
    if (!d.qaPictures) throw new AgentError('INVALID_STATE', 'Pictures are not available.', false);
    return routeQaPicture(req, d.qaPictures);
  }
  if (isQaRetestRequest(req)) {
    if (!d.qaRetests) throw new AgentError('INVALID_STATE', 'Retests are not available.', false);
    return routeQaRetest(req, d.qaRetests);
  }
  if (isQaJourneyRequest(req)) {
    if (!d.qaJourneys) throw new AgentError('INVALID_STATE', 'User journeys are not available.', false);
    return routeQaJourney(req, d.qaJourneys);
  }
  if (isProjectRequest(req)) {
    if (!d.projects) throw new AgentError('INVALID_STATE', 'Projects are not available.', false);
    return routeProject(req, d.projects);
  }
  if (isCapabilityRequest(req)) {
    if (!d.capabilities) throw new AgentError('INVALID_STATE', 'Runs are not available.', false);
    return routeCapability(req, d.capabilities);
  }
  if (isQaRequest(req)) {
    if (!d.qa) throw new AgentError('INVALID_STATE', 'QA reports are not available.', false);
    return routeQa(req, d.qa);
  }
  if (isBusinessRequest(req)) {
    if (!d.business) throw new AgentError('INVALID_STATE', 'Business research is not available.', false);
    return routeBusiness(req, d.business, d.companyDirectory);
  }
  if (isCandidateRequest(req)) {
    if (!d.candidate) throw new AgentError('INVALID_STATE', 'The candidate profile is not available.', false);
    return routeCandidate(req, d.candidate);
  }
  if (isApplicationSheetRequest(req)) {
    if (!d.applicationSheet) throw new AgentError('INVALID_STATE', 'The export is not available.', false);
    return routeApplicationSheet(req, d.applicationSheet);
  }
  if (isWorkflowRequest(req)) {
    if (!d.workflows) throw new AgentError('INVALID_STATE', 'Workflows are not available.', false);
    return routeWorkflow(req, d.workflows);
  }
  switch (req.type) {
    case 'executeAction':
      return d.controller.executeAction(req.action, { initiator: req.initiator, ...(req.confidential && { confidential: true }) });
    case 'getActiveTab':
      return d.tabs.getActive();
    case 'getSettings':
      return d.settings.get();
    case 'updateSettings': {
      const s = await d.settings.update(await withScreenshotConsentOrigin(req.patch, d.providers));
      // Withdrawing screenshot consent also drops the screenshots kept for display.
      if (!s.privacy.allowExternalModelScreenshots) d.looks?.clear();
      d.hub.emit({ type: 'settingsChanged', settings: s });
      return s;
    }
    case 'resolveApproval':
      return d.approvals.resolve(req.id, req.approved);
    case 'getPendingApprovals':
      return d.approvals.list();
    case 'getAuditLog':
      return d.audit.recent(req.limit ?? 100);
    case 'clearAuditLog':
      await d.audit.clear();
      return true;
    case 'getTimeline':
      return d.hub.timeline();
    case 'getFrameAccess':
      return d.frameAccess?.get(req.tabId) ?? [];
    case 'startTask':
      return d.orchestrator.start({ instruction: req.instruction, ...(req.tabId !== undefined && { tabId: req.tabId }), ...(req.memoryProjectId !== undefined && { memoryProjectId: req.memoryProjectId }) });
    case 'approvePlan':
      return d.orchestrator.approvePlan(req.id, req.approved);
    case 'pauseTask':
      return d.orchestrator.pause(req.id);
    case 'resumeTask':
      return d.orchestrator.resume(req.id);
    case 'stopTask':
      return d.orchestrator.stop(req.id);
    case 'answerTask':
      return d.orchestrator.answer(req.id, req.text);
    case 'showVerificationTab':
      if (!d.verification) throw new AgentError('INVALID_STATE', 'Human verification is not available.');
      await d.verification.focusTask(req.id);
      return null;
    case 'delegationView':
      return d.orchestrator.delegationView(req.id);
    case 'delegationResolveUncertain':
      if (req.decision !== 'continue' && req.decision !== 'stop') throw new AgentError('INVALID_ACTION', 'decision must be "continue" or "stop".', false);
      return d.orchestrator.resolveDelegationUncertain(req.id, req.seq, req.decision);
    case 'listTasks':
      return d.orchestrator.list(req.limit);
    case 'getTask':
      return d.orchestrator.get(req.id);
    case 'deleteTask':
      await d.orchestrator.remove(req.id);
      d.looks?.forget(req.id);
      return true;
    case 'getLastLook':
      return d.looks?.get(req.taskId) ?? null;
    case 'getProvider':
      return d.providers.view();
    case 'updateProvider': {
      const v = await d.providers.update(req.patch);
      d.providerHealth?.invalidate();
      return v;
    }
    case 'testProvider':
      d.providerHealth?.invalidate();
      return testProvider(await createProvider(d.providers, { ...(d.extensionOrigin && { extensionOrigin: d.extensionOrigin }) }), await d.providers.getConfig());
    case 'testToolCalling': {
      // One request, no retries: what came back is shown as it is (#144).
      const config = await d.providers.getConfig();
      const provider = await createProvider(d.providers, { maxRetries: 0, ...(d.extensionOrigin && { extensionOrigin: d.extensionOrigin }) });
      return diagnoseToolCalling({ config, provider });
    }
    case 'providerStatus': {
      if (!d.providerHealth) throw new AgentError('INVALID_STATE', 'Provider status is not available here.');
      return d.providerHealth.status(req.force === true);
    }
    case 'listLocalModels': {
      if (!d.providerHealth) throw new AgentError('INVALID_STATE', 'Model discovery is not available here.');
      if (typeof req.baseUrl !== 'string' || req.baseUrl.length > 2_000) throw new AgentError('INVALID_ACTION', 'Give the local server\'s base URL.');
      return d.providerHealth.models(req.baseUrl);
    }
    case 'getBuildInfo':
      return d.build ?? BUILD_INFO;
    case 'browserSelfTest': {
      if (!d.diagnostics) throw new AgentError('INVALID_STATE', 'The self-test is not available here.');
      if (req.tabId !== undefined && (!Number.isInteger(req.tabId) || req.tabId < 0)) throw new AgentError('INVALID_ACTION', 'tabId must be a tab id.');
      return d.diagnostics.selfTest(req.tabId !== undefined ? { tabId: req.tabId } : {});
    }
    case 'exportDiagnostics':
      if (!d.diagnostics) throw new AgentError('INVALID_STATE', 'Diagnostics are not available here.');
      return d.diagnostics.export();
    default:
      throw new AgentError('INVALID_ACTION', `Unknown request ${(req as { type?: string }).type}`);
  }
}

/**
 * Screenshot consent belongs to the provider origin it was given for (#15):
 * the UI cannot set that origin; turning screenshots on records the current
 * provider's, turning them off clears it.
 */
export async function withScreenshotConsentOrigin(patch: SettingsPatch, providers: Pick<ProviderStore, 'getConfig'>): Promise<SettingsPatch> {
  if (!patch.privacy) return patch;
  const { screenshotConsentOrigin: _ignored, ...privacy } = patch.privacy;
  if (privacy.allowExternalModelScreenshots === true) {
    const base = (await providers.getConfig()).baseUrl;
    const c = base ? checkEndpoint(base) : undefined;
    if (!c || 'error' in c) throw new AgentError('PROVIDER_NOT_CONFIGURED', 'Configure the model provider before allowing screenshots to be sent to it.');
    return { ...patch, privacy: { ...privacy, screenshotConsentOrigin: c.origin } };
  }
  if (privacy.allowExternalModelScreenshots === false) return { ...patch, privacy: { ...privacy, screenshotConsentOrigin: undefined } };
  return { ...patch, privacy };
}

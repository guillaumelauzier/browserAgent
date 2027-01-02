/**
 * Background service worker: composition root. Wires the browser layer,
 * security services and storage, then routes side-panel messages.
 */
import { BrowserController } from '../../src/browser/BrowserController';
import { ContentBridge } from '../../src/browser/content-bridge/ContentBridge';
import { NavigationController, chromeHistoryNavigator } from '../../src/browser/navigation/NavigationController';
import { ScreenshotController } from '../../src/browser/screenshots/ScreenshotController';
import { PointProbe } from '../../src/vision/PointProbe';
import { FrameAccessTracker } from '../../src/browser/frames/FrameReader';
import { TabManager } from '../../src/browser/tabs/TabManager';
import { EventHub } from '../../src/background/EventHub';
import { isExtensionPageSender } from '../../src/background/portSender';
import { routeRequest } from '../../src/background/router';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { BrowserSourceReader, chromePageStatus, SourceVerifier } from '../../src/research/SourceVerifier';
import { IndexedDbAuditLog, redactUrlsInText } from '../../src/security/audit/AuditLog';
import { DelegationService } from '../../src/agent/multi/DelegationService';
import { IndexedDbDelegationLogStore, openDelegationDatabase } from '../../src/agent/multi/durableLog';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { SettingsStore, chromeLocalArea } from '../../src/storage/settings/SettingsStore';
import { createLogger, recentLogs } from '../../src/shared/logging/logger';
import { Diagnostics } from '../../src/background/diagnostics';
import { BUILD_INFO, buildLabel } from '../../src/shared/buildInfo';
import { restrictStorageToTrustedContexts } from '../../src/shared/privacy/storageAccess';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { IndexedDbTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { createProvider } from '../../src/agent/providers/providerFactory';
import { ProviderHealth } from '../../src/agent/providers/ProviderHealth';
import { ModelWarmUp } from '../../src/agent/providers/warmUp';
import { resolveProfile, routingSettings } from '../../src/agent/perf/profiles';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { IndexedDbResearchRepository } from '../../src/research/ResearchRepository';
import { ResearchProjects } from '../../src/research/ResearchProjects';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { ApiAdapter } from '../../src/research/adapters/ApiAdapter';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { ResearchOrchestrator } from '../../src/research/ResearchOrchestrator';
import { deadlineAlarmProject, deadlineScheduler } from '../../src/research/deadlineAlarms';
import { E2E_ORIGIN } from '../../src/research/loop/identity';
import { createSettleWake } from '../../src/research/loop/settleWake';
import { EVENT_PORT_NAME, type UiRequest } from '../../src/shared/types/messages';
import { accountBoundTokens, GoogleAuth, revokeToken, type IdentityApi, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { lookupGoogleAccount } from '../../src/integrations/google-sheets/googleAccount';
import { TOKENINFO_ENDPOINT } from '../../src/integrations/google-sheets/googleVerify';
import { checkProjectIsolation, ownedFolders, validateProfile } from '../../src/research/verification/projectProfile';
import { DRIVE_ENDPOINTS, DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { OffscreenAnnotator, OffscreenRedactor } from '../../src/vision/annotate';
import { PageVisualizer, providerTransferGate } from '../../src/vision/PageVisualizer';
import { OcrLocator } from '../../src/vision/OcrLocator';
import { chromeOffscreenHost, OffscreenOcrEngine } from '../../src/vision/OffscreenOcrEngine';
import { LookStore } from '../../src/vision/LookStore';
import { ReportPublisher } from '../../src/research/ReportPublisher';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { createBackgroundVerificationHub, createLoopReadPorts, loopVerificationHook } from '../../src/background/verificationComposition';
import { ChangeTokenStore } from '../../src/research/verification/changeHints';
import { FileIndexStore, VerificationProfileStore } from '../../src/research/verification/profileStore';
import { redactPrivate } from '../../src/shared/privacy/redaction';
import { IndexedDbRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { IndexedDbLeaseStore } from '../../src/research/orchestration/leases';
import { IndexedDbPromptStore, PromptLibrary } from '../../src/research/orchestration/promptLibrary';
import { IndexedDbRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { LoopRollover } from '../../src/research/loop/coordinatorRollover';
import { IndexedDbSchedulerStateStore, type SchedulerConfig } from '../../src/research/orchestration/scheduler';
import { SchedulerSettingsStore } from '../../src/research/orchestration/schedulerSettings';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { openTabsAfterPoolSave } from '../../src/research/loop/poolSaveTabs';
import { OwnerAlertPrefsStore, OwnerAlerts, isOwnerAlertId } from '../../src/research/loop/ownerAlerts';
import type { LoopProject } from '../../src/research/loop/types';
import { BrowserChatDriver } from '../../src/research/loop/ChatDriver';
import { DEFAULT_MAX_BROWSER_ACTIONS, DEFAULT_MAX_INSPECTIONS, LimitedChatDriver } from '../../src/research/loop/chatActionLimiter';
import { DEFAULT_MAX_ACTIVE_PROJECTS, ProjectAdmission } from '../../src/research/loop/projectAdmission';
import { monitorPressure } from '../../src/scheduling';
import { ResourceMonitor, type HeapFacts } from '../../src/research/loop/resourceMonitor';
import { WaveMetricsStore, admissionSample } from '../../src/research/loop/waveMetrics';
import { LoopCapacity } from '../../src/research/loop/capacity';
import { SessionTabService, type TabGroupProps, type TabGroupsPort } from '../../src/research/loop/sessionTabs';
import { projectTabsFrom } from '../../src/agent/tabScope';
import { isTabGroupColor, type LiveTabGroup } from '../../src/research/loop/projectTabGroups';
import { sessionGroupTitle } from '../../src/research/loop/SessionTabPlan';
import { sessionTabProjectsFor } from '../../src/research/loop/sessionTabPool';
import { readSelectedProfile } from '../../src/browser/selectedProfile';
import { checkDomain, framePolicy } from '../../src/security/policy/SecurityPolicy';
import { VERIFICATION_ALARM, VerificationService } from '../../src/background/verification';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { startKeepAlive } from '../../src/agent/orchestrator/keepAlive';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { GOOGLE_ENDPOINTS, GoogleSheetTable, SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { IndexedDbLocalTables, LocalTable } from '../../src/integrations/table/LocalTableStore';
import { AgentError } from '../../src/shared/types/results';
import { IndexedDbJobRepository } from '../../src/jobs/JobRepository';
import { TableJobRunner } from '../../src/jobs/TableJobRunner';
import { IndexedDbWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { IndexedDbWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner } from '../../src/workflows/WorkflowRunner';
import { CrmService } from '../../src/crm/service';
import { ConnectionsImport } from '../../src/crm/connections/importer';
import { ConnectionsStore } from '../../src/crm/connections/importStore';
import { buildSnapshot } from '../../src/qa/findings/group';
import { observationsOf } from '../../src/capabilities/view';
import { buildCrmMarketingView } from '../../src/crm/marketingView';
import { CrmStore } from '../../src/crm/store';
import { currentRuleVersion, pageAudience } from '../../src/crm/projectIcp';
import { StatusSheet } from '../../src/jobsearch/application/statusSheet';
import { sheetsClientTransport, sheetsClientWorkbook } from '../../src/crm/transport';
import { newId } from '../../src/shared/util/id';
import { originOf } from '../../src/shared/util/url';
import { MemoryStore, openMemoryDatabase } from '../../src/storage/memory/MemoryStore';
import { GITHUB_API } from '../../src/integrations/github/GitHubClient';
import { GitHubTokenStore } from '../../src/integrations/github/GitHubTokenStore';
import { IssuePublisher } from '../../src/qa/issues/IssuePublisher';
import { IssueStore, openQaIssuesDatabase } from '../../src/qa/issues/IssueStore';
import { LocalProjectRepositories } from '../../src/qa/issues/projectRepository';
import { readCanvases } from '../../src/qa/journeys/canvas';
import { probePage } from '../../src/qa/journeys/probe';
import { JourneyService } from '../../src/qa/journeys/JourneyService';
import { IndexedDbJourneyLibrary, IndexedDbJourneyStore, openJourneyDatabase } from '../../src/qa/journeys/store';
import { RetestService } from '../../src/qa/retest/RetestService';
import { RetestStore, openQaRetestsDatabase } from '../../src/qa/retest/RetestStore';
import { isBuildName } from '../../src/qa/retest/pins';
import { JourneyReplay } from '../../src/qa/retest/journeyReplay';
import { Replays } from '../../src/qa/retest/replays';
import { RuntimeReplay, readPageFacts } from '../../src/qa/retest/runtimeReplay';
import { runRuntimeCheck } from '../../src/qa/runtime/runCheck';
import { QaReportStore, openQaDatabase } from '../../src/qa/store/QaReportStore';
import { BusinessDirectory } from '../../src/business/sheets/directory';
import { BusinessWorkbench } from '../../src/business/workbench';
import type { CompanyPageCapture } from '../../src/business/website/capture';
import { CandidateService } from '../../src/candidate/service';
import { CandidateStore, openCandidateDatabase } from '../../src/candidate/store';
import { TaskMemory } from '../../src/agent/context/taskMemory';
import { ProjectService } from '../../src/projects/ProjectService';
import { IndexedDbProjectRepository } from '../../src/projects/ProjectRepository';
import { CapabilityRuns } from '../../src/capabilities/CapabilityRuns';
import { CapabilityStore } from '../../src/capabilities/store';
import { quickSmoke, type SmokeDeps } from '../../src/capabilities/quickSmoke';
import { uxAudit } from '../../src/capabilities/uxAudit';
import { siteMap } from '../../src/capabilities/siteMap';
import { chromeMapArea, chromeSitePort } from '../../src/qa/discovery/chromePort';
import { MapStore } from '../../src/qa/discovery/MapStore';
import { chromeA11yPort } from '../../src/qa/a11y/chromePort';
import { audienceFromIcp } from '../../src/qa/content/audience';
import { readContentFromTab } from '../../src/qa/content/chromePort';
import type { FindingSnapshot } from '../../src/qa/findings/group';
import type { RawRunFacts } from '../../src/qa/report/contract';
import { createRun } from '../../src/qa/report/run';
import { extensionVisualPort, offscreenPixels } from '../../src/qa/visual/extensionPort';
import { IndexedDbBaselines } from '../../src/qa/visual/baselines';
import { PictureReview } from '../../src/qa/visual/PictureReview';
import { IndexedDbRecoveryRepository, openRecoveryDatabase } from '../../src/recovery';

import { chromeInbox, inboxMessage } from '../../src/mcp/chromeInbox';
import { inboxErrorMessage } from '../../src/mcp/inbox';

const log = createLogger('background');

// #44: private configuration lives in local extension storage; content scripts (inside web pages) must not read it.
const storageRestrictions = restrictStorageToTrustedContexts({ local: chrome.storage.local, session: chrome.storage.session }).then((results) => {
  for (const r of results) if (!r.restricted && r.area === 'session') log.warn('could not restrict session storage to trusted contexts', { reason: r.reason });
  // Some Chrome versions refuse this for storage.local; say so (no data, no reason text) instead of failing silently.
  if (results.some((r) => r.area === 'local' && !r.restricted)) log.warn('could not restrict local storage to trusted contexts');
  return results;
});

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDatabase().catch((e: unknown) => {
  dbPromise = null;
  throw e;
}));

const hub = new EventHub();
const settings = new SettingsStore(chromeLocalArea());
const approvals = new ApprovalManager();
const audit = new IndexedDbAuditLog(getDb);
// Milestone 6: research sessions refuse deletion while an active project uses them.
const researchRepo = new IndexedDbResearchRepository(getDb);
const researchSessions = new SessionRegistry(chromeLocalArea(), { inUse: (id) => researchRepo.sessionInUse(id) });
// E2E builds also accept the local fixture server as a source (#7). Never in production builds.
const researchProjects = new ResearchProjects(researchRepo, researchSessions, import.meta.env.MODE === 'e2e' ? { sourcePolicy: { allowOrigins: [E2E_ORIGIN] } } : {});
const researchDispatcher = new AssignmentDispatcher({
  repo: researchRepo,
  sessions: researchSessions,
  adapters: { api: new ApiAdapter({ getKey: (id) => researchSessions.apiCredential(id) }), manual: new ManualAdapter() },
  onChange: (a) => researchOrchestrator.onAssignmentChange(a),
  mayStart: (a) => researchOrchestrator.mayStart(a),
});
// Round-deadline wake-ups (#6) use chrome.alarms too, so they survive the worker being stopped.
const researchOrchestrator = new ResearchOrchestrator({ repo: researchRepo, sessions: researchSessions, dispatcher: researchDispatcher, emit: (project) => hub.emit({ type: 'research', project }), ...deadlineScheduler({ ...(chrome.alarms && { alarms: chrome.alarms }) }) });
// A research answer that was being awaited when the worker stopped is uncertain (never re-sent
// automatically); then every project that was being driven continues from its stored state.
const researchRecovered = researchDispatcher
  .recover()
  .then(() => researchOrchestrator.recover())
  .catch((e: unknown) => log.error('research recovery failed', { error: String(e) }));
chrome.alarms?.onAlarm.addListener((a) => {
  const projectId = deadlineAlarmProject(a.name);
  if (projectId) void researchRecovered.then(() => researchOrchestrator.wake(projectId));
});
const tabs = new TabManager(chrome.tabs, chrome.storage.session);
const navigation = new NavigationController(chrome.tabs, tabs, chromeHistoryNavigator);
const content = new ContentBridge();
const screenshots = new ScreenshotController();
// Cited-source checks (#7): one approval for the listed sites, read-only background tabs.
const sourceVerifier = new SourceVerifier({ projects: researchProjects, approvals, reader: new BrowserSourceReader({ tabs, navigation, content, pageStatus: chromePageStatus }), getDomainPolicy: async () => (await settings.get()).domainPolicy });

const frameAccess = new FrameAccessTracker();
// Project runs (#344): the controller asks this service about every action, whoever started it.
// Session storage is emptied when the browser restarts, which is when tab ids start over.
let currentBrowserSession: Promise<string> | undefined;
const browserSession = (): Promise<string> => (currentBrowserSession ??= (async () => {
  const key = 'projects.browserSession';
  const known = (await chrome.storage.session.get(key))[key] as string | undefined;
  if (known) return known;
  const id = newId('bs_');
  await chrome.storage.session.set({ [key]: id });
  return id;
})().catch((error: unknown) => {
  currentBrowserSession = undefined;
  throw error;
}));
const projects = new ProjectService({
  repo: new IndexedDbProjectRepository(),
  tabs,
  modelFacts: async () => {
    const [v, { privacy }] = await Promise.all([providers.view(), settings.get()]);
    const origin = originOf(v.baseUrl);
    return { configured: v.configured, ...(origin !== undefined && { origin }), model: v.model, textAllowed: privacy.allowExternalModelText, screenshotsAllowed: privacy.allowExternalModelScreenshots };
  },
  browserSession,
  readAccount: async (tabId, selector) => {
    const { url } = await tabs.get(tabId);
    const domain = checkDomain(url, (await settings.get()).domainPolicy);
    if (!domain.allowed) throw new AgentError('POLICY_BLOCKED', domain.reason, false);
    return content.request(tabId, { type: 'accountText', selector }, 2_000);
  },
});

const controller = new BrowserController({
  tabs,
  navigation,
  content,
  screenshots,
  approvals,
  audit,
  getSettings: () => settings.get(),
  emit: (entry) => hub.emit({ type: 'timeline', entry }),
  points: new PointProbe(screenshots),
  scope: projects,
  framePort: content,
  onFrames: (tabId, frames) => {
    if (frameAccess.update(tabId, frames)) hub.emit({ type: 'frameAccess', tabId, patterns: frameAccess.get(tabId) });
  },
});

/** An agent task or a workflow run that holds the browser, as a sentence. */
const agentOrWorkflow = (): string | undefined => (orchestrator.busy() ? 'An agent task is running. Pause or stop it first.' : workflowRunner.activeLabel());
const openEmptyTab = async (active: boolean): Promise<number> => {
  const { id } = await tabs.open('about:blank', active, { makeWorking: false });
  // Chrome can lose a tab that is sent to a page while it is still being made.
  await navigation.waitForLoad(id, 5_000).catch(() => undefined);
  return id;
};
// Runs of registered features (#370). A new feature adds its capability to this list.
const CAPABILITY_ALARM = 'bia-capability-runs';
let itemRunsDb: Promise<IDBDatabase> | undefined;
const pageFacts = async (tabId: number, origin: string, marker: string) => (await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: readPageFacts, args: [origin, marker] }))[0]?.result;
const pageChecks: SmokeDeps = {
  execute: (action, projectRun) => controller.executeAction(action, { initiator: 'workflow', projectRun }),
  authorize: (req) => projects.authorize(req),
  tabUrl: async (tabId) => (await tabs.get(tabId)).url,
  pageStatus: chromePageStatus,
  check: (input) => runRuntimeCheck(input),
  conditions: async ({ projectKey, tabId, url }) => {
    const marker = await qaRetests.markerFor(projectKey, url);
    const seen = marker === undefined ? undefined : await pageFacts(tabId, new URL(url).origin, marker);
    return seen ? { locale: seen.locale, ...(isBuildName(seen.build) && { build: seen.build }) } : undefined;
  },
};
// Pictures of the visual checks (#350): their own database, local only. Only the owner approves one.
const qaPictureStore = new IndexedDbBaselines();
const capabilityStore = new CapabilityStore(chromeLocalArea());
const capabilityRunRepo = new IndexedDbRecoveryRepository(() => (itemRunsDb ??= openRecoveryDatabase().catch((e: unknown) => {
  itemRunsDb = undefined;
  throw e;
})));
const qaPictures = new PictureReview({
  repo: qaPictureStore,
  projects: async () => {
    const [{ keys }, { projects: all }] = await Promise.all([capabilityStore.read(), projects.list()]);
    return new Map(all.flatMap((p) => (keys[p.id] ? [[keys[p.id]!, { name: p.config.name, environments: new Map(p.config.environments.map((e) => [e.id, e.label])) }] as const] : [])));
  },
});
const saveOwnReport = async (facts: RawRunFacts, snapshot: FindingSnapshot, leftOut: number): Promise<void> => {
  // The redaction also masks the owner's own private addresses.
  await researchSessions.list();
  const made = createRun(facts, snapshot, leftOut);
  if (!made.ok) throw new Error(made.reason);
  await qaReportStore.saveRun(made.value);
  await qaRetests.recordOwn(made.value).catch((e: unknown) => log.warn('the conditions of a QA run were not recorded', { error: String(e) }));
};
const domainAllowed = async (url: string): Promise<boolean> => checkDomain(url, (await settings.get()).domainPolicy).allowed;
const capabilityRuns = new CapabilityRuns({
  forgetProjects: (keys) => qaPictures.forget(keys),
  otherWork: () => agentOrWorkflow() ?? qaRetests.activeLabel() ?? qaJourneys.activeLabel(),
  background: {
    open: () => openEmptyTab(false),
    close: (tabId) => tabs.close(tabId),
    ledger: chrome.storage.session,
    pressure: () => readPressure(),
  },
  projects,
  capabilities: [
    quickSmoke(pageChecks),
    uxAudit({
      ...pageChecks,
      mayRead: async ({ run, tabId, url }) => {
        const tab = await tabs.get(tabId);
        return projects.check({ phase: 'commit', action: { type: 'snapshot', tabId }, tab, url: tab.url, ...(url !== tab.url && { frameUrl: url }), run });
      },
      domainAllowed,
      visual: (tabId, projectRun) => extensionVisualPort({ executeAction: (action) => controller.executeAction(action, { initiator: 'workflow', projectRun }), content, tabId }),
      a11y: chromeA11yPort(),
      content: {
        read: readContentFromTab,
        icp: async (projectId, choice) => {
          const project = (await projects.list()).projects.find((p) => p.id === projectId);
          if (!project?.config.icp.some(({ id, version }) => id === choice.id && version === choice.version)) return undefined;
          const { taxonomy } = (await crmStore.load()).config;
          const icp = taxonomy.version === 2 ? taxonomy.projects?.find((p) => p.id === choice.id) : undefined;
          return icp && currentRuleVersion(taxonomy, icp.id) === choice.version
            ? audienceFromIcp(choice, icp.label, pageAudience(icp)) : undefined;
        },
      },
      pictures: { pixels: offscreenPixels(), baselines: qaPictureStore },
    }),
    siteMap({ ...pageChecks, domainAllowed, page: chromeSitePort(), maps: new MapStore(chromeMapArea()) }),
  ],
  saveReport: saveOwnReport,
  store: capabilityStore,
  repo: capabilityRunRepo,
  holder: newId('sw_'),
  browserSession,
  emit: (run) => hub.emit({ type: 'capabilityRun', run }),
  wakeAt: (at) => void (at === undefined ? chrome.alarms?.clear(CAPABILITY_ALARM) : chrome.alarms?.create(CAPABILITY_ALARM, { when: at })),
});
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === CAPABILITY_ALARM) void capabilityRuns.wake().catch((e: unknown) => log.warn('capability runs could not continue', { error: String(e) }));
});
void capabilityRuns.wake().catch((e: unknown) => log.warn('capability runs could not continue', { error: String(e) }));

const providers = new ProviderStore(chromeLocalArea());
/** This extension's origin, named in the OLLAMA_ORIGINS advice for local servers. */
const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;
/** Local model server status, pre-task checks and installed-model discovery (never a prompt). */
const providerHealth = new ProviderHealth({
  getConfig: () => providers.getConfig(),
  extensionOrigin,
  hostAccess: (origin) => chrome.permissions.contains({ origins: [`${new URL(origin).protocol}//${new URL(origin).hostname}/*`] }),
});
/** PERF-16 (#174): warm-up on panel open, debounced; never remote, never content. */
const modelWarmUp = new ModelWarmUp({ getConfig: () => providers.getConfig(), getProfile: async () => resolveProfile(await settings.get()) });
// Project memory (M9, #10): its own database; used by tasks only when the user turns memory on.
let memoryDbPromise: Promise<IDBDatabase> | null = null;
const memoryStore = new MemoryStore({
  getDb: () => (memoryDbPromise ??= openMemoryDatabase().catch((e: unknown) => {
    memoryDbPromise = null;
    throw e;
  })),
});
// Retention applies whether or not memory is on: expired records are removed at every worker start.
void memoryStore.purgeExpired().catch((e: unknown) => log.warn('memory purge failed', { error: String(e) }));
// QA reports (#355): their own database, local only.
let qaDbPromise: Promise<IDBDatabase> | null = null;
const qaReportStore = new QaReportStore({
  getDb: () => (qaDbPromise ??= openQaDatabase().catch((e: unknown) => {
    qaDbPromise = null;
    throw e;
  })),
});
// Retests of QA findings (#357). Pages open only in tabs of their own, inside the owner's project scope (#344).
let qaRetestsDbPromise: Promise<IDBDatabase> | null = null;
const replayPage = {
  tabUrl: async (tabId: number) => (await tabs.get(tabId)).url,
  pageStatus: chromePageStatus,
  facts: pageFacts,
  challenged: async (tabId: number) => (await content.request(tabId, { type: 'challengeCheck' }, 5_000))?.blocking === true,
  profiles: async () => (await projects.list()).projects,
};
const qaRetests = new RetestService({
  runs: qaReportStore,
  store: new RetestStore(() => (qaRetestsDbPromise ??= openQaRetestsDatabase().catch((e: unknown) => {
    qaRetestsDbPromise = null;
    throw e;
  }))),
  runner: new Replays(
    new RuntimeReplay({
      ...replayPage,
      execute: (action) => controller.executeAction(action, { initiator: 'workflow' }),
      openTab: openEmptyTab,
      closeTab: (tabId) => tabs.close(tabId),
      check: (input) => runRuntimeCheck(input),
      hasAccess: (origin) => chrome.permissions.contains({ origins: [`${new URL(origin).protocol}//${new URL(origin).hostname}/*`] }),
      otherWork: () => agentOrWorkflow() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel(),
      cancelApprovals: () => approvals.cancelAll(),
    }),
    // The journey under way is its own. It refuses to begin while another one runs.
    new JourneyReplay({
      ...replayPage,
      otherWork: () => agentOrWorkflow() ?? capabilityRuns.activeLabel(),
      journeys: { find: (...a) => qaJourneys.find(...a), replay: (input) => qaJourneys.replay(input) },
    }),
  ),
  loadPrivateAddresses: () => researchSessions.list(),
});
// A retest that a stopped worker left open is closed as not verified, never started again.
void qaRetests.recover().catch((e: unknown) => log.warn('QA retest recovery failed', { error: String(e) }));
// User journeys the owner saved (#349), run inside an approved project run (#344).
let journeyDbPromise: Promise<IDBDatabase> | null = null;
const getJourneyDb = () => (journeyDbPromise ??= openJourneyDatabase().catch((e: unknown) => {
  journeyDbPromise = null;
  throw e;
}));
const qaJourneys = new JourneyService({
  projects,
  projectKey: (projectId) => capabilityStore.projectKey(projectId),
  library: new IndexedDbJourneyLibrary(getJourneyDb),
  store: new IndexedDbJourneyStore(getJourneyDb),
  area: chromeLocalArea(),
  execute: (action, options) => controller.executeAction(action, { ...options, initiator: 'workflow' }),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  readCanvases: async (tabId, url) => {
    if (!(await domainAllowed(url))) return undefined;
    return (await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: readCanvases, args: [new URL(url).origin] }))[0]?.result ?? undefined;
  },
  probe: async (tabId, url, ask) => {
    if (!(await domainAllowed(url))) return undefined;
    return (await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: probePage, args: [{ ...ask, origin: new URL(url).origin }] }))[0]?.result ?? undefined;
  },
  openTab: () => openEmptyTab(true),
  closeTab: (tabId) => tabs.close(tabId),
  readPage: async ({ projectKey, tabId, url }) => {
    const marker = await qaRetests.markerFor(projectKey, url);
    const seen = await pageFacts(tabId, new URL(url).origin, marker ?? '');
    return seen ? { viewport: seen.viewport, locale: seen.locale, ...(isBuildName(seen.build) && { build: seen.build }) } : undefined;
  },
  saveReport: saveOwnReport,
  otherWork: () => agentOrWorkflow() ?? capabilityRuns.activeLabel() ?? qaRetests.activeLabel(),
  cancelApprovals: () => approvals.cancelAll(),
  keepAlive: () => startKeepAlive(),
});
void qaJourneys.recover().catch((e: unknown) => log.warn('QA journey recovery failed', { error: String(e) }));
// GitHub issues for QA findings (#356). E2E builds use the mock in tests/e2e/mockGitHub.mjs; no test reaches GitHub.
const githubBase = import.meta.env.MODE === 'e2e' ? `${E2E_ORIGIN}/mock-github` : GITHUB_API;
const githubTokens = new GitHubTokenStore(chromeLocalArea(), githubBase);
const qaRepositories = new LocalProjectRepositories(chromeLocalArea());
let qaIssuesDbPromise: Promise<IDBDatabase> | null = null;
const qaIssuePublisher = new IssuePublisher({
  runs: qaReportStore,
  retests: qaRetests,
  store: new IssueStore(() => (qaIssuesDbPromise ??= openQaIssuesDatabase().catch((e: unknown) => {
    qaIssuesDbPromise = null;
    throw e;
  }))),
  targets: qaRepositories,
  tokens: githubTokens,
  hasAccess: () => (import.meta.env.MODE === 'e2e' ? Promise.resolve(true) : chrome.permissions.contains({ origins: [`${GITHUB_API}/*`] })),
  loadPrivateAddresses: () => researchSessions.list(),
  audit: { append: (e) => audit.append(e) },
  github: { base: githubBase },
});
// Candidate profile (#342): its own database, handed only to its own routes.
let candidateDbPromise: Promise<IDBDatabase> | null = null;
const candidate = new CandidateService({
  store: new CandidateStore(() => (candidateDbPromise ??= openCandidateDatabase().catch((e: unknown) => {
    candidateDbPromise = null;
    throw e;
  }))),
});
// The last screenshot shown to the model per task, for the panel's "what the model saw" (memory only).
const looks = new LookStore();
const pageVisualizer = new PageVisualizer({
  executeAction: (action) => controller.executeAction(action, { initiator: 'agent' }),
  annotator: new OffscreenAnnotator(),
  // #15: a screenshot leaves only with consent for the provider's origin, after redaction.
  transfer: providerTransferGate({ provider: () => providers.getConfig(), settings: () => settings.get(), redactor: new OffscreenRedactor() }),
});
// #3: local OCR in an offscreen document, created on the first click_text only (needs allowLocalOcr).
const ocrLocator = new OcrLocator({
  executeAction: (action) => controller.executeAction(action, { initiator: 'agent' }),
  engine: new OffscreenOcrEngine(chromeOffscreenHost()),
  redactor: new OffscreenRedactor(),
  domainPolicy: async () => (await settings.get()).domainPolicy,
});
// Human verification (#157): alerts and read-only checks; created below, once the orchestrator exists.
let humanVerification: VerificationService | undefined;
const orchestrator = new ExecutionOrchestrator({
  repo: new IndexedDbTaskRepository(getDb),
  // Read-only challenge check; never on blocked, manual-only or browser pages (nothing is injected there).
  checkChallenge: async (tabId) => {
    if (tabId === undefined) return null;
    const tab = await tabs.get(tabId);
    if (!framePolicy((await settings.get()).domainPolicy)(tab.url).allowed) return null;
    return content.request(tabId, { type: 'challengeCheck' }, 5_000);
  },
  onVerification: (task, event) => void humanVerification?.onVerification(task, event),
  executeAction: (action, opts) => controller.executeAction(action, { initiator: 'agent', ...opts }),
  // PERF-02/16/25 (#174): a local Ollama gets its native transport, with the profile's num_ctx and keep_alive per request.
  // PERF-04 (#174): model routing by role, off unless the profile turns it on and a live qualification is imported.
  getProvider: () => createProvider(providers, { extensionOrigin, runtime: async () => resolveProfile(await settings.get()), routing: async () => routingSettings(await settings.get()) }),
  preflight: (opts) => providerHealth.preflight(opts),
  // The context the local server allocated (Ollama /api/ps), to report a prompt that filled it (#144).
  runtimeContext: async () => (await providerHealth.status()).runtimeContext,
  // PERF-24 (#174): an all-verified act task's summary is written from the verified log (no model call),
  // when the task's performance profile allows it (PERF-15 `summaryFromLog`).
  summaryFromLog: true,
  // PERF-08 (#174): consecutive decisions on one document continue one conversation (unchanged page or delta).
  snapshotDelta: true,
  // PERF-13 (#174): one rule-parsed action with an unambiguous named target (or a quoted-text search) runs with no model call,
  // through the same dispatch checks and approvals; anything ambiguous falls back to the model.
  nativeRoutes: true,
  // #346: the engine's page reads share one checked observation, and its waits end when the page changes.
  pageObservation: true,
  // Scoped tab inventory: a project's tabs come from the local session-tab associations (#66); nothing leaves the device.
  projectTabs: async (name) => projectTabsFrom(await sessionTabs.projects(), await sessionTabs.status(), name),
  tabGroupTitles: async (ids) => {
    const out = new Map<number, string>();
    for (const id of ids) {
      const g = await chrome.tabGroups.get(id).catch(() => undefined);
      if (g?.title) out.set(id, g.title);
    }
    return out;
  },
  // PERF-10 (#174): one interpret-and-plan call; a single-step simple task is planned in code (profile skipPlannerForSingleStep).
  fewerPlanningCalls: true,
  describeProvider: async () => {
    const c = await providers.getConfig();
    return { baseUrl: c.baseUrl, model: c.model };
  },
  getSettings: () => settings.get(),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  cancelApprovals: () => approvals.cancelAll(),
  emit: (task) => hub.emit({ type: 'task', task }),
  // Milestone 4: set-of-marks screenshots, offered only with consent and a vision-capable model.
  look: (tabId) => pageVisualizer.look(tabId),
  visionCapable: async () => (await providers.getConfig()).supportsVision,
  onLook: (taskId, look) => looks.record(taskId, look),
  locateText: (tabId, text, signal) => ocrLocator.locate(tabId, text, signal),
  // The agent waits while a workflow run (its own steps excepted), a QA retest or a check of the run panel holds the browser.
  browserBusy: () => workflowRunner.activeLabel() ?? qaRetests.activeLabel() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel(),
  memory: new TaskMemory({ store: memoryStore, getSettings: () => settings.get() }),
  // M10 gate 4: used only by tasks started with agent.delegation.enabled; its own database, opened on first use.
  delegation: new DelegationService({
    store: () => {
      let db: Promise<IDBDatabase> | null = null;
      return new IndexedDbDelegationLogStore(() => (db ??= openDelegationDatabase().catch((e: unknown) => {
        db = null;
        throw e;
      })));
    },
    now: () => Date.now(),
    audit: (entry) => audit.append(entry),
    memory: memoryStore,
    redact: redactUrlsInText,
  }),
});

/* ---------------- Reusable workflows (Milestone 5) ---------------- */

const workflowDefinitions = new IndexedDbWorkflowDefinitionRepository(getDb);
const workflowRunner = new WorkflowRunner({
  definitions: workflowDefinitions,
  runs: new IndexedDbWorkflowRunRepository(getDb),
  // Same controller, policy, approvals, verification and audit as every other action.
  executeAction: (action, opts) => controller.executeAction(action, { initiator: 'workflow', ...opts }),
  pageObservation: true,
  tasks: orchestrator,
  getSettings: () => settings.get(),
  getTab: (tabId) => tabs.get(tabId).catch(() => undefined),
  emit: (run) => hub.emit({ type: 'workflowRun', run }),
  otherWork: () => qaRetests.activeLabel() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel(),
});

// Tasks that were running when the worker was last terminated become paused (never auto-restarted);
// then workflow runs are reconciled: an interrupted step is repeated only if idempotent, otherwise a person decides.
humanVerification = new VerificationService({
  tabs: chrome.tabs as never,
  windows: chrome.windows as never,
  notifications: async () => (chrome.notifications ? (chrome.notifications as never) : undefined),
  ...(chrome.alarms && { alarms: chrome.alarms as never }),
  iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
  getSettings: () => settings.get(),
  orchestrator,
  refreshBadge: () => void updateLoopBadge(),
});
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === VERIFICATION_ALARM) void humanVerification?.checkAll();
});
// A waiting task's tab finished loading (the owner may have completed the check): look again at once.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && humanVerification?.pendingCount()) void humanVerification.checkAll(tabId);
});
chrome.notifications?.onClicked.addListener((id) => {
  const taskId = VerificationService.taskIdOfNotification(id);
  if (taskId) void humanVerification?.focusTask(taskId).catch(() => undefined);
});
const taskRecovery = orchestrator.recover().catch((e: unknown) => log.error('task recovery failed', { error: String(e) }));
// Verification is independent of the workflow ledger. An unavailable page
// awaiting a human check must not delay recovery of every saved workflow.
void taskRecovery.then(() => humanVerification?.checkAll()).catch(() => log.error('human verification recovery failed'));
const workflowRecovery = taskRecovery.then(() => workflowRunner.recover()).catch(() => {
  throw new AgentError('INVALID_STATE', 'Workflow recovery could not finish. Reload BrowserAgent before starting or resuming a workflow.', true);
});
void workflowRecovery.catch(() => log.error('workflow recovery failed'));

/* ---------------- Google Sheets, local tables, table jobs (Milestone 3) ---------------- */

const E2E = import.meta.env.MODE === 'e2e';
// chrome.identity only exists once the optional "identity" permission is granted, so resolve it lazily.
const identity: IdentityApi = {
  getAuthToken: (d) => requireIdentity().getAuthToken(d) as ReturnType<IdentityApi['getAuthToken']>,
  removeCachedAuthToken: (d) => requireIdentity().removeCachedAuthToken(d),
  launchWebAuthFlow: (d) => requireIdentity().launchWebAuthFlow(d),
  getRedirectURL: (p) => (chrome.identity ? chrome.identity.getRedirectURL(p) : `https://${chrome.runtime.id}.chromiumapp.org/${p ?? ''}`),
};
function requireIdentity(): typeof chrome.identity {
  if (!chrome.identity) throw new AgentError('PERMISSION_REQUIRED', 'Allow Google sign-in (the "identity" permission) from the Data tab.');
  return chrome.identity;
}
// E2E builds use a fixed token against the mock Google API in tests/e2e/server.mjs. Never in production builds.
const e2eStrategy: TokenStrategy | undefined = E2E
  ? { method: 'test', acquire: async (scopes) => ({ token: 'e2e-token', expiresAt: Date.now() + 3_600_000, scopes }), invalidate: async () => undefined }
  : undefined;
const sessionArea = {
  get: (k: string) => chrome.storage.session.get(k),
  set: (items: Record<string, unknown>) => chrome.storage.session.set(items),
  remove: (k: string) => chrome.storage.session.remove(k),
};
const manifestClientId = (chrome.runtime.getManifest() as { oauth2?: { client_id?: string } }).oauth2?.client_id;
// E2E builds revoke against the mock (tests/e2e/server.mjs). Production uses Google's endpoint (default).
const e2eRevoke = E2E ? (t: string) => revokeToken(t, (_u, i) => fetch(`${E2E_ORIGIN}/mock-google/oauth2/revoke`, i)) : undefined;
// Connected account (#5 items 2, 9): read once per new token from tokeninfo (the e2e build uses the mock). Display only, never logged.
const tokeninfoUrl = E2E ? `${E2E_ORIGIN}/mock-google/oauth2/tokeninfo` : TOKENINFO_ENDPOINT;
const google = new GoogleAuth({ identity, session: sessionArea, local: chromeLocalArea(), ...(manifestClientId && { manifestClientId }), ...(e2eStrategy && { strategy: e2eStrategy }), ...(e2eRevoke && { revoke: e2eRevoke }), identityLookup: (t) => lookupGoogleAccount(t, (u, i) => fetch(u, i), tokeninfoUrl) });
const sheets = new SheetsClient(google, undefined, E2E ? { sheets: `${E2E_ORIGIN}/mock-google/sheets/v4`, drive: `${E2E_ORIGIN}/mock-google/drive/v3` } : GOOGLE_ENDPOINTS);
// CRM enrichment (#70): same authorized client. Idempotent reads (GET) are retried a
// bounded number of times; writes never are, so an uncertain write is reconciled by
// reading back instead of being resent (#76).
const crmEndpoints = E2E ? { sheets: `${E2E_ORIGIN}/mock-google/sheets/v4`, drive: `${E2E_ORIGIN}/mock-google/drive/v3` } : GOOGLE_ENDPOINTS;
const crmStore = new CrmStore(chromeLocalArea());
// Account isolation (#5 item 9): once the CRM is bound, every CRM request (retries included) is sent only with a token of the bound account.
// CRM work yields to verification in the shared Google request scheduler (#174 Google perf PR-2).
const crmSheets = new SheetsClient(accountBoundTokens(google, async () => (await crmStore.load()).config.accountId), undefined, crmEndpoints, { retries: 2, writeRetries: 0, lane: 'crm' });
// Application statuses (#364): bound to the account that linked the spreadsheet; writes are never retried.
const statusSheets = new SheetsClient(accountBoundTokens(google, () => statusSheet.accountId()), undefined, crmEndpoints, { retries: 2, writeRetries: 0, lane: 'crm' });
const business = new BusinessWorkbench({
  area: chromeLocalArea(), now: Date.now, newId,
  capture: async (tabId, url) => {
    const result = await controller.executeAction({ type: 'inspectPage', tabId }, { initiator: 'user', confidential: true, companyEvidenceAt: url });
    if (!result.success) throw new AgentError(result.error?.code ?? 'INVALID_STATE', 'The selected page could not be read. Check site access and choose the page again.', false);
    return result.result as CompanyPageCapture;
  },
  ...(E2E && { fixtureAddress: (url: string) => {
    const prefix = `${E2E_ORIGIN}/business-synthetic/`;
    return url.startsWith(prefix) ? `https://${url.slice(prefix.length)}` : url;
  } }),
});
const businessSheets = (accountId: string) => new SheetsClient(accountBoundTokens(google, async () => accountId), undefined, crmEndpoints, { retries: 2, writeRetries: 0, lane: 'crm' });
const companyDirectory = new BusinessDirectory({
  area: chromeLocalArea(), workbench: business, now: Date.now, newId: () => newId('business-write'), account: () => google.currentAccountId(),
  workbook: async (accountId, id) => (await businessSheets(accountId).getSpreadsheet(id)).sheets,
  transport: (accountId, ref) => {
    const client = businessSheets(accountId);
    const transport = sheetsClientTransport(client, ref);
    return {
      ...transport,
      // A stale worksheet title cannot redirect a write. Write literal strings to the reviewed numeric sheet id.
      writeValues: (cells) => client.batchUpdateSpreadsheet(ref.spreadsheetId, cells.map(({ row, col, value }) => ({
        updateCells: { start: { sheetId: ref.sheetId, rowIndex: row - 1, columnIndex: col - 1 }, rows: [{ values: [{ userEnteredValue: { stringValue: value } }] }], fields: 'userEnteredValue' },
      }))),
    };
  },
});
const statusSheet: StatusSheet = new StatusSheet({ area: chromeLocalArea(), title: async (id) => (await statusSheets.getSpreadsheet(id)).title, workbook: (id) => sheetsClientWorkbook(statusSheets, id), transport: (ref) => sheetsClientTransport(statusSheets, ref), account: () => google.currentAccountId() });
const crmImports = new ConnectionsStore();
const crm = new CrmService({ store: crmStore, imports: crmImports, transport: (ref) => sheetsClientTransport(crmSheets, ref), workbook: (id) => sheetsClientWorkbook(crmSheets, id), newId: () => newId('crm-'), audit: (e) => audit.append(e), sheetsEndpoint: crmEndpoints.sheets, ...(E2E && { extraApiHosts: ['127.0.0.1'] }), account: async (signIn) => (signIn ? google.currentAccountId() : (await google.account())?.accountId) });
const crmMarketing = async (minCohort: number) => buildCrmMarketingView(await crmStore.load(), Date.now(), minCohort, {
  profiles: async () => (await projects.list()).projects,
  latestOwnedRun: async (projectId) => {
    const { runs, keys } = await capabilityStore.read();
    const projectKey = keys[projectId];
    if (!projectKey) return undefined;
    const latest = runs.filter((r) => r.projectId === projectId && r.projectKey === projectKey &&
      r.capability === 'ux_audit' && r.endedAt !== undefined && r.report?.saved)
      .sort((a, b) => b.endedAt! - a.endedAt!)[0];
    if (!latest) return undefined;
    const recorded = await capabilityRunRepo.load(latest.planId);
    if (!recorded || recorded.run.status !== 'completed') return undefined;
    const { observations, leftOut } = observationsOf(recorded.items);
    const snapshot = await buildSnapshot(observations);
    // Rebuild the evidence from owned capability items. An imported QA
    // report can have a matching ID, but cannot replace these records.
    const run = createRun({
      id: latest.evidenceRunId, startedAt: latest.startedAt!, endedAt: recorded.run.updatedAt,
      status: 'completed', coverage: [],
    }, snapshot, leftOut);
    return run.ok ? { run: run.value, projectKey } : undefined;
  },
});

const crmConnections = new ConnectionsImport({ service: crm, store: crmImports, newId: () => newId('crm-import-') });

// Research reports to Google Drive (6.8): drive.file scope, confirmed and audited.
const reportPublisher = new ReportPublisher({
  repo: researchRepo,
  drive: new DriveClient(google, undefined, E2E ? { drive: `${E2E_ORIGIN}/mock-google/drive/v3`, upload: `${E2E_ORIGIN}/mock-google/upload/drive/v3` } : DRIVE_ENDPOINTS),
  auth: google,
  audit: (entry) => audit.append(entry),
  onChange: (a) => {
    void researchRepo.getProject(a.projectId).then((project) => project && hub.emit({ type: 'research', project }));
  },
});
void reportPublisher.recover().catch((e: unknown) => log.error('publication recovery failed', { error: String(e) }));

/* ---------------- Continuous research loop (Milestone 7) ---------------- */

const driveEndpoints = E2E ? { drive: `${E2E_ORIGIN}/mock-google/drive/v3`, upload: `${E2E_ORIGIN}/mock-google/upload/drive/v3` } : DRIVE_ENDPOINTS;
const loopRepo = new IndexedDbLoopRepository(getDb);
/** Expanded orchestration project registry (#28): local IndexedDB only (#44). */
const registryStore = new IndexedDbRegistryStore(getDb);
/**
 * Production read ports (#199) for linked pools' delivery and register gates: Drive with drive.readonly only,
 * Sheets reads only. Nothing here writes to Drive or Sheets, and no new scope or permission is requested.
 */
const loopDriveSource = new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] });
const loopReadPorts = createLoopReadPorts(loopDriveSource, sheets);
/**
 * A project bound to a Google account (verification profile `accountId`, #253) is read only with tokens of that account,
 * the changes feed included (`accountBoundTokens`: never interactive; another connected account gets no token).
 */
const loopSourcesFor = (accountId: string) => {
  const tokens = accountBoundTokens(google, () => accountId);
  return {
    drive: new DriveClient(tokens, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] }),
    sheets: new SheetsClient(tokens, undefined, E2E ? { sheets: `${E2E_ORIGIN}/mock-google/sheets/v4`, drive: `${E2E_ORIGIN}/mock-google/drive/v3` } : GOOGLE_ENDPOINTS),
  };
};
/**
 * Project-scoped verification (#201): one hub over the registry and the local verification profiles,
 * on the same read-only ports, its ledger seeded from the receipts the loop stored. The file index is a hint only.
 * Each delivery check or register gate is one pass with its own folder memo (#174, `sources`); the Drive changes
 * feed (#244, `changeTokens`, per project in chrome.storage.local) only chooses which assignments to check now.
 */
const verificationProfiles = new VerificationProfileStore(chromeLocalArea());
const verification = createBackgroundVerificationHub(
  // currentAccountId: the account the read ports act as (silent sign-in only, never a window); a project bound to another account reads nothing.
  { registry: registryStore, profiles: verificationProfiles, ports: loopReadPorts, sources: { drive: loopDriveSource, sheets }, sourcesFor: loopSourcesFor, changeTokens: new ChangeTokenStore(chromeLocalArea()), loops: loopRepo, fileIndex: new FileIndexStore(chromeLocalArea()), currentAccountId: () => google.currentAccountId([SCOPES.driveReadonly]) },
  (e) => log.warn('verification receipts not loaded', { error: String(e) }),
);
// Start-up configuration check only (counts, never project or folder IDs). Consumers take the hub from `verification.hub` after `ready`.
void verification.ready
  .then(() => verification.hub.isolation())
  .then((r) => {
    const errors = r.problems.filter((x) => x.severity === 'error').length;
    if (errors) log.warn('verification profiles overlap between projects', { errors });
  })
  .catch((e: unknown) => log.warn('verification isolation check failed', { error: String(e) }));
/** Coordinator rollover (#31): shared by the engine (dispatch freeze) and session tabs (coordinator tab held). */
const rolloverIntents = new IndexedDbRolloverStore(getDb);
const rolloverManager = new RolloverManager({ intents: rolloverIntents, registry: registryStore, now: () => Date.now() });
/** Versioned master prompts (#30): one library for the engine's briefings, the rollover handoff and the side-panel editor. */
const promptStore = new IndexedDbPromptStore(getDb);
const promptLibrary = new PromptLibrary(promptStore);
/**
 * Owner-editable research scheduling (#36): read at start-up and after every
 * change into the scheduler deps the engine reads on each plan. Usage-limit
 * cooldowns stay in the scheduler state and hold whatever these say.
 */
const schedulerSettings = new SchedulerSettingsStore(chromeLocalArea());
const schedulerDeps: { store: IndexedDbSchedulerStateStore; config?: SchedulerConfig } = { store: new IndexedDbSchedulerStateStore(getDb) };
void schedulerSettings
  .get()
  .then((c) => (schedulerDeps.config = c))
  .catch((e: unknown) => log.warn('scheduling settings not loaded; defaults used', { error: String(e) }));
schedulerSettings.onChange((c) => (schedulerDeps.config = c));
let loopTimer: ReturnType<typeof setTimeout> | undefined;
let stopKeepAlive: (() => void) | undefined;
/**
 * Research-loop page actions (item 63): at most `maxConcurrentBrowserActions`
 * typing/Send actions and `maxConcurrentInspections` read-only inspections at
 * once across every project. Always on the tab given (never the focused one).
 */
const loopChat = new LimitedChatDriver(new BrowserChatDriver({ tabs, navigation, content, getDomainPolicy: async () => (await settings.get()).domainPolicy }), {
  actions: () => schedulerDeps.config?.maxConcurrentBrowserActions ?? DEFAULT_MAX_BROWSER_ACTIONS,
  inspections: () => schedulerDeps.config?.maxConcurrentInspections ?? DEFAULT_MAX_INSPECTIONS,
});
/** Wave metrics and queue latency per project (bounded, local only). */
const waveMetrics = new WaveMetricsStore(chromeLocalArea());
/** Project admission (item 62): at most `maxActiveProjects` running loops step at once; the rest queue (persisted). */
const loopAdmission = new ProjectAdmission({
  area: chromeLocalArea(),
  maxActive: () => schedulerDeps.config?.maxActiveProjects ?? DEFAULT_MAX_ACTIVE_PROJECTS,
  onAdmit: (projectId, waitedMs) => void waveMetrics.record(projectId, [admissionSample(waitedMs, Date.now())], Date.now()).catch(() => undefined),
});
/**
 * Tab grouping (#66): chrome.tabs.group needs no extra permission. Titles,
 * colours, collapsing, group look-ups and the group events use
 * chrome.tabGroups ("tabGroups" permission); without that API groups stay
 * untitled and uncoloured, and stored group ids are not reconciled.
 */
const tabGroupsApi = (chrome as { tabGroups?: typeof chrome.tabGroups }).tabGroups;
const liveGroup = async (g: chrome.tabGroups.TabGroup): Promise<LiveTabGroup> => ({
  id: g.id,
  title: g.title ?? '',
  ...(isTabGroupColor(g.color) && { color: g.color }),
  collapsed: g.collapsed,
  tabIds: (await chrome.tabs.query({ groupId: g.id })).flatMap((t) => (t.id !== undefined ? [t.id] : [])),
});
const tabGroups: TabGroupsPort | undefined =
  typeof chrome.tabs.group === 'function'
    ? {
        group: (tabIds, groupId) => chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], ...(groupId !== undefined && { groupId }) }),
        ungroup: (tabIds) => chrome.tabs.ungroup(tabIds as [number, ...number[]]),
        groupOf: async (tabId) => {
          const g = (await chrome.tabs.get(tabId)).groupId;
          return g !== undefined && g >= 0 ? g : undefined;
        },
        ...(tabGroupsApi && {
          title: async (groupId: number, title: string) => void (await tabGroupsApi.update(groupId, { title: sessionGroupTitle(title) })),
          exists: (groupId: number) => tabGroupsApi.get(groupId).then(() => true, () => false),
          get: (groupId: number) => tabGroupsApi.get(groupId).then(liveGroup, () => undefined),
          // Every group, filtered by exact title here: chrome.tabGroups.query treats `title` as a pattern.
          query: async ({ title }: { title: string }) => Promise.all((await tabGroupsApi.query({})).filter((g) => (g.title ?? '') === title).map(liveGroup)),
          update: async (groupId: number, props: TabGroupProps) =>
            void (await tabGroupsApi.update(groupId, {
              ...(props.title !== undefined && { title: sessionGroupTitle(props.title) }),
              ...(props.color !== undefined && { color: props.color as chrome.tabGroups.Color }),
              ...(props.collapsed !== undefined && { collapsed: props.collapsed }),
            })),
          onRemoved: (listener: (groupId: number) => void) => tabGroupsApi.onRemoved.addListener((g) => listener(g.id)),
          onUpdated: (listener: (groupId: number) => void) => tabGroupsApi.onUpdated.addListener((g) => listener(g.id)),
        }),
      }
    : undefined;
/** Session tabs (#66): navigation only, local-only associations and preferences. */
const sessionTabs = new SessionTabService({
  tabs,
  waitForLoad: (tabId, ms) => navigation.waitForLoad(tabId, ms),
  isAllowed: async (url) => checkDomain(url, (await settings.get()).domainPolicy).allowed,
  // Read-only check for a sign-in page or CAPTCHA; never types or clicks.
  inspect: (tabId, platform) => loopChat.inspect(tabId, platform),
  ...(tabGroups && { groups: tabGroups }),
  store: chrome.storage.local,
  // Linked loops read their researcher pool (active coordinator generation, every researcher) from the registry on every plan.
  listProjects: async () => sessionTabProjectsFor(await loopRepo.listProjects(), { registry: registryStore, rollover: rolloverManager }),
  // A session tab that leaves its conversation or shows a sign-in/CAPTCHA holds a running loop before it types into it (#66).
  onAttention: (projectId, sessionId, attention, observed) => void loopEngine.sessionNeedsAttention(projectId, sessionId, attention, observed).catch((e: unknown) => log.warn('session attention not applied', { error: String(e) })),
});
/** Shared with the control centre's read-only overview (live leases and cooldowns). */
const loopSchedulerStore = schedulerDeps.store;
const loopLeases = new IndexedDbLeaseStore(getDb);
/**
 * Owner alerts (item 72, owner decision 2026-12-19): generic desktop
 * notifications (no URLs, IDs or prompt text; a project's local name only
 * when the owner opted in for it), at most one per loop and kind every five
 * minutes. The toolbar badge stays.
 */
const ownerAlertPrefs = new OwnerAlertPrefsStore(chrome.storage.local);
const notificationsApi = (chrome as { notifications?: typeof chrome.notifications }).notifications;
const ownerAlerts = new OwnerAlerts({
  prefs: () => ownerAlertPrefs.get(),
  ...(notificationsApi && {
    notifications: {
      create: async (id: string, o: { title: string; message: string }) => {
        await notificationsApi.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'), title: o.title, message: o.message, priority: 1 });
      },
    },
  }),
});
notificationsApi?.onClicked.addListener((id) => {
  if (!isOwnerAlertId(id)) return;
  void notificationsApi.clear(id);
  // The click is a user gesture: open the side panel on the Loop page, else the same page in a tab.
  void chrome.windows
    .getLastFocused()
    .then((w) => (w.id !== undefined ? chrome.sidePanel.open({ windowId: w.id }) : Promise.reject(new Error('no window'))))
    .catch(() => chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel/index.html#loop') }))
    .catch((e: unknown) => log.warn('owner alert click not handled', { error: String(e) }));
});
const observeAlerts = (p: LoopProject) => void ownerAlerts.observe(p).catch((e: unknown) => log.warn('owner alert failed', { error: String(e) }));
const loopEngine: ResearchLoopEngine = new ResearchLoopEngine({
  repo: loopRepo,
  // E2E builds poll the local mock chat pages faster; production keeps the defaults.
  ...(E2E && { timing: { replyQuietMs: 1_000, pollIntervalMs: 500, verifyIntervalMs: 1_000, verifyMaxIntervalMs: 3_000 } }),
  chat: loopChat,
  focusAttention: async ({ tabId, url }) => { await humanVerification?.focusResearchTab(tabId, url); },
  autoResumeChallenges: async () => (await settings.get()).humanVerification.autoResume,
  admission: loopAdmission,
  sessionTabs: { afterSave: (id, choice) => sessionTabs.afterSave(id, choice), reconcile: () => sessionTabs.reconcile() },
  // Read-only Drive access: metadata to find and check documents, text only if content checks are on.
  verifier: new DrivePublicationVerifier(new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveMetadata] }), new DriveClient(google, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] })),
  // Researcher pools, only for loops the owner links to a registry project. Drive and the register are read-only here.
  orchestration: {
    registry: registryStore,
    scheduler: schedulerDeps,
    leases: loopLeases,
    drive: loopReadPorts.drive,
    sheets: loopReadPorts.sheets,
    rollover: rolloverManager,
    prompts: promptLibrary,
    // One holder for this extension: the fencing token, persisted with each assignment, is what survives worker restarts.
    holder: 'research-loop-engine',
  },
  // Project-scoped gates (#201) for linked loops only: cross-project folders, registers and duplicates hold the assignment for the owner.
  verification: loopVerificationHook(verification),
  // Explicitly opted-in writer, separate from read-only verification. The
  // consent must still match the local registry and verification profile.
  recovery: async (p, scope) => {
    const id = p.orchestration?.registryProjectId;
    if (!id) return undefined;
    const profile = await verificationProfiles.get(id);
    const consent = profile?.recovery;
    if (!consent || !profile || !profile.accountId) return undefined;
    let excludedFolders: ReadonlySet<string> | undefined;
    const authorized = async () => {
      const [project, current, entries, profiles] = await Promise.all([
        registryStore.get(id), verificationProfiles.get(id), registryStore.list(), verificationProfiles.all(),
      ]);
      if (!project || project.archived || !current?.recovery || current.accountId !== consent.accountId ||
          current.recovery.accountId !== consent.accountId || current.recovery.rootFolderId !== scope.rootFolderId ||
          project.drive.folderId !== scope.rootFolderId || validateProfile(current, project).length ||
          Object.entries(scope.submissionFolders ?? {}).length !== Object.keys(consent.submissionFolders).length ||
          Object.entries(consent.submissionFolders).some(([r, f]) => current.recovery?.submissionFolders[r] !== f ||
            current.submissionFolders[r] !== f || scope.submissionFolders?.[r] !== f)) return false;
      const byId = new Map(profiles.map((x) => [x.projectId, x]));
      const exclusionNow = new Set(entries.flatMap((project) => project.id === id ? project.drive.libraryFolderIds :
        ownedFolders({ project, profile: byId.get(project.id) })));
      if (excludedFolders && (exclusionNow.size !== excludedFolders.size ||
          [...exclusionNow].some((folder) => !excludedFolders!.has(folder)))) return false;
      const isolation = checkProjectIsolation(entries.map((project) => ({ project, profile: byId.get(project.id) })));
      return !isolation.problems.some((x) => x.severity === 'error' && x.projectIds.includes(id));
    };
    if (!await authorized()) return undefined;
    const projects = await registryStore.list();
    const profiles = new Map((await verificationProfiles.all()).map((x) => [x.projectId, x]));
    excludedFolders = new Set(projects.flatMap((project) => project.id === id ? project.drive.libraryFolderIds :
      ownedFolders({ project, profile: profiles.get(project.id) })));
    if (!await authorized()) return undefined;
    const tokens = accountBoundTokens(google, () => consent.accountId);
    return { accountId: consent.accountId, excludedFolders, stillAuthorized: authorized,
      read: new DriveClient(tokens, undefined, driveEndpoints, { scopes: [SCOPES.driveReadonly] }),
      write: new DriveClient(tokens, undefined, driveEndpoints, { scopes: [SCOPES.driveFile] }),
    };
  },
  emit: (project) => {
    hub.emit({ type: 'loop', project });
    observeAlerts(project);
    void updateLoopBadge();
  },
  notify: (project) => {
    observeAlerts(project);
    void updateLoopBadge();
  },
  audit: (e) =>
    audit.append({
      timestamp: Date.now(),
      executionId: `loop_${e.projectId}`,
      initiator: 'workflow',
      actionType: 'chatMessage',
      // The message text is not recorded, only its length.
      action: { projectId: e.projectId, session: e.session, kind: e.kind, chars: e.chars },
      origin: new URL(e.url).origin,
      risk: 'sensitive',
      outcome: e.outcome,
      // #44: the audit trail records which kind of conversation, never its private link.
      targetSummary: `${e.session} conversation ${redactPrivate(e.url)}`,
    }),
  schedule: (ms) => {
    clearTimeout(loopTimer);
    loopTimer = setTimeout(() => void tickLoops(), ms);
  },
});
/**
 * Read-only resource monitor (item 69): no new permission. Tab counts, storage
 * estimate, heap where Chrome exposes it, worker event-loop lag; at most once a minute.
 */
const loopResources = new ResourceMonitor({
  listTabs: async () => (await chrome.tabs.query({})).flatMap((t) => (t.id === undefined ? [] : [{ id: t.id, ...(t.status && { status: t.status }), discarded: t.discarded === true }])),
  loopTabIds: async () => new Set((await loopRepo.listProjects()).flatMap((p) => [...Object.values(p.tabs), ...Object.values(p.researcherTabs ?? {})]).filter((n): n is number => typeof n === 'number')),
  storageEstimate: () => navigator.storage.estimate(),
  heap: () => (performance as Performance & { memory?: HeapFacts }).memory,
  admission: async () => {
    const v = await loopAdmission.view();
    return { active: v.active.length, queued: v.queue.length, max: v.max };
  },
  browserActions: () => loopChat.stats(),
});
/** One read at a time while the browser is short of memory (#347). */
const readPressure = monitorPressure(loopResources);
const loopCapacity = new LoopCapacity({ admission: loopAdmission, monitor: loopResources, metrics: waveMetrics, repo: loopRepo, chat: loopChat });
/** One engine tick, then wave metrics and a (rate-limited) resource sample. */
function tickLoops(): Promise<void> {
  return loopEngine
    .tick()
    .then(() => loopCapacity.afterTick())
    .catch((e: unknown) => log.warn('research loop tick failed', { error: String(e) }));
}
/** Keeps the worker alive while a loop runs, and shows "!" on the toolbar icon when a loop needs the user. */
async function updateLoopBadge(): Promise<void> {
  const loops = await loopRepo.listProjects().catch(() => []);
  const running = loops.some((p) => p.status === 'running');
  if (running && !stopKeepAlive) stopKeepAlive = startKeepAlive();
  if (!running && stopKeepAlive) {
    stopKeepAlive();
    stopKeepAlive = undefined;
  }
  const attention = loops.some((p) => p.status === 'awaiting_user' || (p.status === 'paused' && !!p.blockedReason) || (p.status === 'running' && !!p.attentionHold)) || !!humanVerification?.pendingCount();
  await chrome.action.setBadgeText({ text: attention ? '!' : '' }).catch(() => undefined);
}
/** Settle notifications from research chat pages (#174): step the loop now, at most once a second. */
const loopSettleWake = createSettleWake({
  runtimeId: chrome.runtime.id,
  wake: () => {
    clearTimeout(loopTimer);
    loopTimer = setTimeout(() => void tickLoops().then(updateLoopBadge), 0);
  },
});
// Long research outlives the worker: an alarm wakes it every minute to continue running loops.
chrome.alarms?.create('bia-research-loop', { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bia-research-loop') void tickLoops().then(() => checkLoopChallenges()).then(updateLoopBadge);
});
/** Loops held only by a human-verification check (#157): read-only look at the bound tab; the owner's setting decides. */
function checkLoopChallenges(tabId?: number): Promise<unknown> {
  return loopEngine.checkChallengeHolds(tabId).catch((e: unknown) => log.warn('loop challenge check failed', { error: String(e) }));
}
// The held tab finished loading (the owner may have completed the check): look at once.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete') void checkLoopChallenges(tabId);
});
/**
 * Coordinator rollover of loops, linked or not (#31): by hand, or automatic
 * after one owner approval per rollover (owner decision 2026-12-19), which
 * opens ChatGPT's new chat in a background tab through the same chat driver.
 */
let rolloverTimer: ReturnType<typeof setTimeout> | undefined;
const loopRollover: LoopRollover = new LoopRollover({
  engine: loopEngine,
  repo: loopRepo,
  registry: registryStore,
  manager: rolloverManager,
  intents: rolloverIntents,
  prompts: promptLibrary,
  chat: loopChat,
  // E2E builds poll the local mock chat pages faster; production keeps the defaults.
  ...(E2E && { autoTiming: { pollMs: 500, quietMs: 1_000, replyTimeoutMs: 60_000 } }),
  schedule: (ms) => {
    clearTimeout(rolloverTimer);
    rolloverTimer = setTimeout(() => void loopRollover.advanceAll(), ms);
  },
});
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bia-research-loop') void loopRollover.advanceAll();
});
// Session tabs Chrome refused to group (#196) are grouped later, without waiting for the next save.
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bia-research-loop') void sessionTabs.retryGrouping().catch(() => undefined);
});
// Projects with scheduled retests (#357) are looked at when they are due; each has its own interval in hours.
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'bia-research-loop') void qaRetests.lookForBuilds().catch((e: unknown) => log.warn('QA retest check failed', { error: String(e) }));
});
// A rollover interrupted by a restart is reconciled (and a committed one adopted) before any loop continues.
void loopRollover
  .recover()
  .catch((e: unknown) => log.error('coordinator rollover recovery failed', { error: String(e) }))
  // States present at start were alerted (or not) before the restart: only new ones alert.
  .then(async () => ownerAlerts.prime(await loopRepo.listProjects()))
  .then(() => loopEngine.recover())
  .then(updateLoopBadge)
  .catch((e: unknown) => log.error('research loop recovery failed', { error: String(e) }));
const localTables = new IndexedDbLocalTables(getDb);
const jobs = new TableJobRunner({
  repo: new IndexedDbJobRepository(getDb),
  openSource: async (ref) => {
    if (ref.kind === 'sheets') return new GoogleSheetTable(sheets, ref);
    const t = await localTables.get(ref.tableId);
    if (!t) throw new AgentError('NOT_FOUND', `Local table "${ref.name}" no longer exists.`);
    return new LocalTable(localTables, t);
  },
  tasks: orchestrator,
  executeAction: (action) => controller.executeAction(action, { initiator: 'workflow' }),
  // PERF-12: a job that opted in repeats a compiled row through the workflow runner (policy and approvals per action).
  rows: {
    startRow: async (i) => (await workflowRecovery, workflowRunner.startRow(i)),
    get: async (id) => (await workflowRecovery, workflowRunner.get(id)),
    resume: async (id) => (await workflowRecovery, workflowRunner.resume(id)),
    remove: async (id) => (await workflowRecovery, workflowRunner.remove(id)),
    // As for an agent task: a step waiting for approval is not performed, instead of holding up Pause or Stop.
    pause: async (id) => (await workflowRecovery, workflowRunner.pause(id)),
    stop: async (id) => (await workflowRecovery, workflowRunner.stop(id)),
  },
  tabUrl: async (tabId) => (await tabs.get(tabId).catch(() => undefined))?.url,
  getSettings: () => settings.get(),
  audit: (entry) => audit.append(entry),
  emit: (job) => hub.emit({ type: 'job', job }),
});
orchestrator.onUpdate((task) => jobs.onTaskUpdate(task));
workflowRunner.onEnd((run) => jobs.onRunEnd(run));
void workflowRecovery.then(() => jobs.recover()).catch((e: unknown) => log.error('job recovery failed', { error: String(e) }));

/* ---------------- Diagnostics (#144) ---------------- */

// Read-only self-test of the tab the panel names, and an allow-listed, redacted export.
const diagnostics = new Diagnostics({
  build: BUILD_INFO,
  getTab: async (tabId) => {
    const t = await chrome.tabs.get(tabId).catch(() => undefined);
    return t?.id === undefined ? undefined : { id: t.id, ...(t.url && { url: t.url }), ...(t.title !== undefined && { title: t.title }), ...(t.status && { status: t.status }) };
  },
  hostAccess: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
  content: { ensureInjected: (tabId) => content.ensureInjected(tabId), probe: (tabId) => content.probe(tabId) },
  // initiator 'user': the owner pressed the button; the self-test only issues inspectPage and snapshot with an explicit tabId.
  executeAction: (action) => controller.executeAction(action, { initiator: 'user' }),
  providerStatus: () => providerHealth.status(),
  getSettings: () => settings.get(),
  listTasks: (limit) => orchestrator.list(limit),
  recentLogs,
  userAgent: navigator.userAgent,
  researchCapacity: () => loopCapacity.diagnostics(),
});

approvals.onChange((e) => {
  if (e.type === 'requested') hub.emit({ type: 'approvalRequested', approval: e.approval });
  else hub.emit({ type: 'approvalResolved', id: e.id, approved: e.approved });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e: unknown) => log.warn('setPanelBehavior failed', { error: String(e) }));
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') settings.invalidate();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void tabs.forget(tabId);
  void projects.onTabRemoved(tabId).catch(() => undefined);
  void sessionTabs.onTabRemoved(tabId).catch(() => undefined);
  controller.frames.forgetTab(tabId);
  frameAccess.forget(tabId);
});

// Project tab groups (#66): a removed group's id is forgotten, an owner's recolour or collapse in Chrome is kept,
// and a session tab moved to another window has its project's group found again.
sessionTabs.watchGroups();
chrome.tabs.onAttached.addListener((tabId) => void sessionTabs.onTabAttached(tabId).catch(() => undefined));

// A session tab that leaves its conversation (sign-in, another chat) is marked as needing attention.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) void sessionTabs.onTabNavigated(tabId, info.url).catch(() => undefined);
});
// After a browser restart: adopt tabs Chrome restored; reopen missing ones only if the owner enabled it.
// The delay lets Chrome finish restoring its own tabs first, so they are adopted rather than duplicated.
// runtime.onStartup is not always delivered (it was not in automated Chromium with the same profile),
// so the first service-worker start of a browser session also counts: chrome.storage.session is empty
// then (it is also emptied when the extension is reloaded or updated). Runs at most once per session.
const SESSION_TABS_BOOT = 'loop.sessionTabs.boot';
let sessionTabsBoot: Promise<void> | undefined;
function restoreSessionTabsOnce(): Promise<void> {
  sessionTabsBoot ??= (async () => {
    if ((await chrome.storage.session.get(SESSION_TABS_BOOT))[SESSION_TABS_BOOT]) return;
    await chrome.storage.session.set({ [SESSION_TABS_BOOT]: Date.now() });
    setTimeout(() => void sessionTabs.restore().catch((e: unknown) => log.warn('session tab restore failed', { error: String(e) })), 5_000);
  })();
  return sessionTabsBoot;
}
chrome.runtime.onStartup.addListener(() => void restoreSessionTabsOnce().catch(() => undefined));
void restoreSessionTabsOnce().catch(() => undefined);
void sessionTabs.reconcile().catch(() => undefined);

/** A saved researcher pool (#66): the loops linked to it open their session tabs when the owner chose so. */
function sessionTabsAfterPoolSave(registryProjectId: string): Promise<void> {
  return openTabsAfterPoolSave(registryProjectId, {
    listProjects: () => loopRepo.listProjects(),
    getProject: (id) => loopRepo.getProject(id),
    afterSave: (id, choice) => sessionTabs.afterSave(id, choice, { recordNotice: true }),
    emit: (project) => hub.emit({ type: 'loop', project }),
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== EVENT_PORT_NAME) return;
  // #44: only our own extension pages receive events; a content script (web-page URL) or another extension is disconnected.
  if (!isExtensionPageSender(port.sender, chrome.runtime.id, chrome.runtime.getURL(''))) {
    port.disconnect();
    return;
  }
  hub.attach(port);
  // PERF-16 (#174): load the local Ollama model while the owner types (profile setting; loopback Ollama only, no content).
  void modelWarmUp.onPanelOpen();
  // Heartbeat messages from the panel keep the worker alive during long actions.
  port.onMessage.addListener(() => undefined);
});

const inbox = chromeInbox({
  projects, tabs, settings: () => settings.get(),
  trusted: storageRestrictions.then((results) => results.some((r) => r.area === 'session' && r.restricted)),
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url !== undefined || change.status === 'loading') void inbox.invalidateTab(tabId).catch(() => undefined);
});
chrome.tabs.onRemoved.addListener((tabId) => void inbox.invalidateTab(tabId).catch(() => undefined));
chrome.tabs.onReplaced.addListener((_added, removed) => void inbox.invalidateTab(removed).catch(() => undefined));

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  // A research chat page's reply settled (#174): a dataless nudge that only steps the loop sooner.
  if (loopSettleWake.handle(msg, sender)) return undefined;
  // Only accept requests from our own extension pages (side panel), never from content scripts,
  // which run inside web pages and could be influenced by them.
  // The same pure check as the event port (#44/#46 audit M1), so the gate is unit-tested in one place.
  if (!isExtensionPageSender(sender, chrome.runtime.id, chrome.runtime.getURL(''))) return undefined;
  if (inboxMessage(msg)) {
    if (sender.url !== chrome.runtime.getURL('sidepanel/index.html')) return undefined;
    void inbox.handle(msg.command).then(
      (data) => sendResponse({ ok: true, data }),
      (error: unknown) => sendResponse({ ok: false, error: {
        code: 'INVALID_STATE', retryable: false, message: inboxErrorMessage(error),
      } }),
    );
    return true;
  }
  const req = msg as UiRequest & { channel?: string };
  if (!req || typeof req.type !== 'string' || req.channel === 'bia') return undefined;
  routeRequest(req, { frameAccess, looks, controller, tabs, approvals, audit, settings, hub, orchestrator, providers, providerHealth, extensionOrigin, data: { google, sheets, tables: localTables, jobs, ...(E2E && { tokeninfoEndpoint: `${E2E_ORIGIN}/mock-google/oauth2/tokeninfo` }), afterConnect: () => crm.checkAccount() }, research: { sessions: researchSessions, projects: researchProjects, orchestrator: researchOrchestrator, publisher: reportPublisher, sourceVerifier, makeProvider: (c, k) => new OpenAICompatibleProvider(c, k) }, loop: { engine: loopEngine, google, sessionTabs, capacity: loopCapacity, registry: registryStore, overview: { registry: registryStore, leases: loopLeases, scheduler: { store: loopSchedulerStore } }, alerts: { prefs: ownerAlertPrefs, onEmergencyStop: (r) => void ownerAlerts.emergencyStop(r) } }, orchestration: { registry: registryStore, loops: loopRepo, prompts: promptLibrary, rollover: loopRollover, afterSave: sessionTabsAfterPoolSave, scheduler: schedulerSettings, profiles: verificationProfiles, recoveryAccount: async () => { await google.getToken([SCOPES.driveFile], false); return google.currentAccountId([SCOPES.driveFile]); }, backup: { loops: loopRepo, prompts: promptStore, sessionTabs } }, workflows: { definitions: workflowDefinitions, runner: workflowRunner, recovered: workflowRecovery, activeTabId: async () => (await tabs.getActive().catch(() => undefined))?.id, getTask: (id) => orchestrator.get(id) }, crm: { service: crm, marketing: crmMarketing, connections: crmConnections, sheets: crmSheets, readProfile: url => readSelectedProfile(tabs, url, async u => checkDomain(u, (await settings.get()).domainPolicy).allowed) }, memory: { store: memoryStore }, qa: { store: qaReportStore, loadPrivateAddresses: () => researchSessions.list() }, qaIssues: { publisher: qaIssuePublisher, targets: qaRepositories, tokens: githubTokens }, qaRetests, qaJourneys, qaPictures, projects, capabilities: capabilityRuns, diagnostics, verification: humanVerification, build: BUILD_INFO, candidate: { service: candidate }, business, companyDirectory, applicationSheet: { service: statusSheet, audit: (e) => audit.append(e) } }).then(sendResponse);
  return true;
});

log.info(`service worker started (${buildLabel()})`);

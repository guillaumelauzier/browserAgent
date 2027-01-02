import type { BrowserAction, ClickAtAction, ElementTarget, InspectPart, PageAction, WaitCondition } from './actions';
import type { ActionError, ActionResult, ChallengeSignal, PageChangeSummary, PageInspection, PageSnapshot, ResolvedElement, TabInfo, Verification } from './results';
import type { Settings, SettingsPatch } from './settings';
import type { RiskLevel } from '../../security/policy/types';
import type { ProviderConfigView, TaskRecord } from '../../agent/types';
import type { ProviderConfigPatch } from '../../agent/providers/ProviderStore';
import type { ProviderTestResult } from '../../agent/providers/providerFactory';
import type { ToolDiagnosticReport } from '../../agent/providers/toolCallDiagnostic';
import type { ProviderStatusView } from '../../agent/providers/ProviderHealth';
import type { LocalModelList } from '../../agent/providers/localProviders';
import type { GoogleAuthStatus, RevokeOutcome } from '../../integrations/google-sheets/GoogleAuth';
import type { GoogleVerification } from '../../integrations/google-sheets/googleVerify';
import type { DriveFile, SpreadsheetInfo } from '../../integrations/google-sheets/SheetsClient';
import type { LocalTableRecord, TableSourceRef } from '../../integrations/table/types';
import type { JobConfig, JobPreview, JobRecord, SourceInspection } from '../../jobs/types';
import type { PreviewResult, ProjectDraft } from '../../research/orchestration/configDraft';
import type { RegistryProject } from '../../research/orchestration/registry';
import type { RegistryBackupFile, RestorePlan, RestoreResult } from '../../research/orchestration/backupRestore';
import type { RegisterSharingView } from '../../research/verification/registerSharing';
import type { SchedulerSettingsSave, SchedulerSettingsView } from '../../research/orchestration/schedulerSettings';
import type { LoopRolloverView } from '../../research/loop/coordinatorRollover';
import type { LoopCapacityView } from '../../research/loop/capacity';
import type { PromptActivation, PromptCreateResult, PromptLibraryView } from '../../research/orchestration/promptLibrary';
import type { LoopAgent, LoopCommand, LoopCommandAck, LoopConfigInput, LoopProject, LoopProjectView, LoopSessionKey, LoopStatus } from '../../research/loop/types';
import type { RolloverView } from '../../research/loop/rolloverFlow';
import type { ExactOwnerAction } from '../../research/loop/exactLoop';
import type { LoopOverview } from '../../research/loop/overview';
import type { OwnerAlertPrefs } from '../../research/loop/ownerAlerts';
import type { OpenSessionsPlan, SessionTabLimits, SessionTabPreferences, SessionTabScope } from '../../research/loop/SessionTabPlan';
import type { AuthorizedStartGate, GroupCloseResult, GroupMoveResult, ProjectGroupView, SessionTabNotice, SessionTabRow } from '../../research/loop/sessionTabs';
import type { GroupCloseTab, ProjectGroupStyle, TabGroupColor } from '../../research/loop/projectTabGroups';
import type { ImportPlanView, TabCentreView, TabRunResult } from '../../research/loop/tabInventory';
import type { PublicationFolder, PublicationFormat, PublishPreview, ResearchArtifact, ResearchAssignment, ResearchBudget, ResearchProject, ResearchProjectView, ResearchProjectInput, ResearchSessionInput, ResearchSessionPatch, ResearchSessionView, SourceVerificationState } from '../../research/types';
import type { ProjectSources } from '../../research/ResearchProjects';
import type { SourceCheckRun } from '../../research/SourceVerifier';
import type { ShownLook } from '../../vision/LookStore';
import type { WorkflowDefinition, WorkflowRun } from '../../workflows/types';
import type { WorkflowSummary } from '../../workflows/WorkflowDefinitionRepository';
import type { RunView, WorkflowRunner } from '../../workflows/WorkflowRunner';
import type { UncertainDecision } from '../../workflows/checkpoints';
import type { WorkflowDraft } from '../../workflows/authoring';
import type { CaptureInput, FieldError } from '../../crm/capture';
import type { FitStatus } from '../../crm/fitRules';
import type { IcpTaxonomy } from '../../crm/icp';
import type { ContactFit } from '../../crm/projectIcp';
import type { FieldApproval } from '../../crm/plan';
import type { QueueImportIssue } from '../../crm/reviewQueue';
import type { CrmSchema } from '../../crm/schema';
import type { ImportView } from '../../crm/connections/importer';
import type { CrmView, ReviewAction } from '../../crm/service';
import type { SyncJob } from '../../crm/sync';
import type { MeasureOptions, PageMeasure } from '../../qa/visual/types';
import type { ApplicationSheetRequest, ApplicationSheetResponseMap } from './applicationSheetMessages';
import type { BusinessRequest, BusinessResponseMap } from './businessMessages';
import type { CompanyPageCapture } from '../../business/website/capture';
import type { CandidateRequest, CandidateResponseMap } from './candidateMessages';
import type { MemoryRequest, MemoryResponseMap } from './memoryMessages';
import type { QaIssueRequest, QaIssueResponseMap } from './qaIssueMessages';
import type { ProjectRequest, ProjectResponseMap } from './projectMessages';
import type { CapabilityRequest, CapabilityResponseMap } from './capabilityMessages';
import type { CapabilityRunView } from '../../capabilities/types';
import type { QaRequest, QaResponseMap } from './qaMessages';
import type { QaPictureRequest, QaPictureResponseMap } from './qaPictureMessages';
import type { QaJourneyRequest, QaJourneyResponseMap } from './qaJourneyMessages';
import type { QaRetestRequest, QaRetestResponseMap } from './qaRetestMessages';
import type { BuildInfo } from '../buildInfo';
import type { DiagnosticsFile, SelfTestResult } from './diagnostics';

export type LocalTableSummary = Pick<LocalTableRecord, 'id' | 'name' | 'createdAt' | 'updatedAt'> & { rows: number; columns: number };

export type Envelope<T> = { ok: true; data: T } | { ok: false; error: ActionError };

/* ------------------------------------------------------------------ */
/* Side panel → background                                             */
/* ------------------------------------------------------------------ */

export type Initiator = 'user' | 'agent' | 'workflow';

export type UiRequest =
  | BusinessRequest
  | { type: 'executeAction'; action: BrowserAction; initiator: Initiator; /** Candidate data (#363): keep it out of the timeline and the logs. */ confidential?: boolean }
  | { type: 'getActiveTab' }
  | { type: 'getSettings' }
  | { type: 'updateSettings'; patch: SettingsPatch }
  | { type: 'resolveApproval'; id: string; approved: boolean }
  | { type: 'getPendingApprovals' }
  | { type: 'getAuditLog'; limit?: number }
  | { type: 'clearAuditLog' }
  | { type: 'getTimeline' }
  /** Permission patterns of embedded frames on the tab that could not be read for lack of access (phase 4.3). */
  | { type: 'getFrameAccess'; tabId: number }
  /** `memoryProjectId`: explicit memory project for the task (#135); omitted, the site of the first page is used. */
  | { type: 'startTask'; instruction: string; tabId?: number; memoryProjectId?: string }
  | { type: 'approvePlan'; id: string; approved: boolean }
  | { type: 'pauseTask'; id: string }
  | { type: 'resumeTask'; id: string }
  | { type: 'stopTask'; id: string }
  | { type: 'answerTask'; id: string; text: string }
  /** Human verification (#157): bring the waiting task's tab to the front. */
  | { type: 'showVerificationTab'; id: string }
  /** Delegation (M10 gate 4): the tree a task belongs to (null when it does not delegate). */
  | { type: 'delegationView'; id: string }
  /** Delegation (M10 gate 4): the user's decision on an uncertain delegation command of the task's tree. */
  | { type: 'delegationResolveUncertain'; id: string; seq: number; decision: 'continue' | 'stop' }
  | { type: 'listTasks'; limit?: number }
  | { type: 'getTask'; id: string }
  | { type: 'deleteTask'; id: string }
  /** The screenshot last shown to the model for a task (memory only; null when none is kept). */
  | { type: 'getLastLook'; taskId: string }
  | { type: 'getProvider' }
  | { type: 'updateProvider'; patch: ProviderConfigPatch }
  | { type: 'testProvider' }
  /** One synthetic tool request, stage by stage: capability, request, response, tool call, arguments, execution (#144). */
  | { type: 'testToolCalling' }
  | { type: 'providerStatus'; force?: boolean }
  | { type: 'listLocalModels'; baseUrl: string }
  /** The background worker's build (#144), compared by the panel with its own. */
  | { type: 'getBuildInfo' }
  /** Read-only browser self-test on the given tab (#144); never the agent's working tab by default. */
  | { type: 'browserSelfTest'; tabId?: number }
  /** Diagnostics export, allow-listed and redacted (#144). */
  | { type: 'exportDiagnostics' }
  | { type: 'googleStatus' }
  | { type: 'googleSetClientId'; clientId: string }
  | { type: 'googleConnect'; browse?: boolean; freshConsent?: boolean }
  | { type: 'googleDisconnect' }
  /** Read-only check of the granted scopes (tokeninfo) with the token already held; never signs in (#76 setup wizard). */
  | { type: 'googleVerify' }
  | { type: 'sheetsOpen'; url: string }
  | { type: 'sheetsList'; query?: string }
  | { type: 'tablesList' }
  | { type: 'tableImport'; name: string; text: string }
  | { type: 'tableExport'; id: string }
  | { type: 'tableDelete'; id: string }
  | { type: 'sourceInspect'; source: TableSourceRef }
  | { type: 'jobPreview'; config: JobConfig }
  | { type: 'jobCreate'; config: JobConfig }
  | { type: 'jobApprovePlan'; id: string; approved: boolean }
  | { type: 'jobPause'; id: string }
  | { type: 'jobResume'; id: string }
  | { type: 'jobStop'; id: string }
  | { type: 'jobManual'; id: string; values?: Record<string, string>; skip?: boolean }
  | { type: 'jobRemap'; id: string; remap: Record<string, number> }
  | { type: 'jobsList'; limit?: number }
  | { type: 'jobDelete'; id: string }
  | { type: 'researchSessionsList' }
  | { type: 'researchSessionCreate'; input: ResearchSessionInput }
  | { type: 'researchSessionUpdate'; id: string; patch: ResearchSessionPatch }
  | { type: 'researchSessionDelete'; id: string }
  | { type: 'researchSessionTest'; id: string }
  | { type: 'researchProjectsList'; limit?: number }
  | { type: 'researchProjectCreate'; input: ResearchProjectInput }
  | { type: 'researchProjectGet'; id: string }
  | { type: 'researchReportBuild'; projectId: string }
  | { type: 'researchPublishPrepare'; artifactId: string }
  | { type: 'researchPublishConfirm'; prepareId: string; format: PublicationFormat; folder: PublicationFolder }
  | { type: 'researchPublishCheck'; artifactId: string; key: string }
  | { type: 'researchPublishRetry'; artifactId: string; key: string }
  | { type: 'researchProjectDelete'; id: string }
  | { type: 'researchProjectStart'; id: string }
  | { type: 'researchProjectStop'; id: string }
  | { type: 'researchProjectPause'; id: string }
  | { type: 'researchProjectResume'; id: string }
  | { type: 'researchProjectSetBudget'; id: string; budget: ResearchBudget }
  /** Changes the round deadline of an existing project (#6); null clears it. */
  | { type: 'researchProjectSetRoundDeadline'; id: string; roundDeadlineMs: number | null }
  | { type: 'researchRunApprove'; projectId: string; runId: string; skip?: string[]; edits?: Record<string, string> }
  | { type: 'researchCoordinatorRetry'; projectId: string }
  | { type: 'researchAssignmentResend'; id: string; confirmDuplicate?: boolean }
  | { type: 'researchAssignmentSubmit'; id: string; text: string }
  | { type: 'researchAssignmentSkip'; id: string }
  | { type: 'researchAssignmentCancel'; id: string }
  | { type: 'researchAssignmentRelayText'; id: string }
  | { type: 'researchProjectsSearch'; query?: string; includeArchived?: boolean; limit?: number }
  | { type: 'researchProjectArchive'; id: string; archived: boolean }
  | { type: 'researchSourcesList'; projectId: string }
  | { type: 'researchSourceVerify'; projectId: string; evidenceId: string; state: SourceVerificationState; note?: string }
  | { type: 'researchSourcesCheck'; projectId: string }
  | { type: 'researchSourcesCheckStatus'; projectId: string }
  | { type: 'researchSourcesCheckCancel'; projectId: string }
  /* Workflows (Milestone 5) */
  | { type: 'wfList' }
  | { type: 'wfGet'; workflowId: string; version?: number }
  | { type: 'wfPublish'; definition: unknown }
  | { type: 'wfRuns' }
  | { type: 'wfRunStart'; workflowId: string; version?: number; inputs: Record<string, unknown>; tabId?: number }
  | { type: 'wfRunGet'; runId: string }
  | { type: 'wfRunPause'; runId: string }
  | { type: 'wfRunResume'; runId: string }
  | { type: 'wfRunStop'; runId: string }
  | { type: 'wfRunContinue'; runId: string }
  | { type: 'wfRunResolve'; runId: string; decision: UncertainDecision }
  | { type: 'wfRunDelete'; runId: string }
  | { type: 'wfRunExport'; runId: string }
  /** A draft definition from a finished agent task (M5 phase 5.3); never published by this request. */
  | { type: 'wfDraftFromTask'; taskId: string }
  | { type: 'loopList' }
  | { type: 'loopCreate'; input: LoopConfigInput }
  | { type: 'loopUpdate'; id: string; input: LoopConfigInput }
  | { type: 'loopGet'; id: string }
  | { type: 'loopDelete'; id: string }
  | { type: 'loopLaunchPool'; id: string; input: import('../../research/loop/poolLaunch').PoolLaunchInput }
  | { type: 'loopInitialize'; id: string; reinitialize?: boolean }
  | { type: 'loopConfirmConfig'; id: string; accept: boolean }
  | { type: 'loopImportReply'; id: string; input: import('../../research/loop/replyImport').ReplyImport }
  | { type: 'loopStart'; id: string }
  | { type: 'loopPause'; id: string }
  | { type: 'loopResume'; id: string }
  | { type: 'loopStop'; id: string }
  | { type: 'loopRequestNext'; id: string }
  /** Opt-in researcher pool: link the loop to a registry project, or unlink it with null. */
  | { type: 'loopLinkRegistry'; id: string; registryProjectId: string | null }
  /** Coordinator rollover (#31) of a linked loop, driven by the owner one step at a time. */
  | { type: 'loopRolloverStatus'; id: string }
  | { type: 'loopRollover'; id: string; action: 'begin' | 'capture' | 'send' | 'check' | 'rollback'; url?: string }
  | { type: 'loopRetryCoordinator'; id: string; confirmDuplicate?: boolean }
  | { type: 'loopRetryAgent'; id: string; agent: LoopAgent; assignmentId?: string; turnId?: string; confirmDuplicate?: boolean }
  | { type: 'loopResolveUncertain'; turnId: string; sent: boolean }
  | { type: 'loopRequestPublication'; assignmentId: string }
  | { type: 'loopVerifyDrive'; id: string }
  | { type: 'loopAttest'; assignmentId: string; url: string }
  /** Exact mode: the owner settles one held assignment (see research/loop/exactLoop.ts ExactOwnerAction). */
  | { type: 'loopExactResolve'; assignmentId: string; action: ExactOwnerAction }
  | { type: 'loopOpenSession'; id: string; session: LoopSessionKey }
  | { type: 'loopDriveStatus' }
  | { type: 'loopDriveConnect'; content?: boolean; freshConsent?: boolean }
  | { type: 'loopCommand'; command: LoopCommand }
  | { type: 'loopEmergencyStop' }
  /** Read-only: project slots and queue, browser-action permits, resource sample and the project's wave metrics (items 62, 63, 69). */
  | { type: 'loopCapacity'; projectId?: string }
  /** Milestone 03 (#33): the project's provider-confirmation policy; `expectedMode` is the mode the owner saw (compare-and-set). */
  | { type: 'loopConfirmationPolicy'; id: string; mode: 'ask' | 'auto_exact'; folderName?: string; expectedMode: 'ask' | 'auto_exact' }
  /** Pauses every running loop (resumable, one by one). */
  | { type: 'loopPauseAll' }
  /** Control centre (read-only): every loop and project, or one. Never carries URLs, conversation keys or Drive IDs. */
  | { type: 'loopOverview'; projectId?: string }
  /** Owner alerts (item 72): local, per-project opt-in to name the project in desktop alerts. */
  | { type: 'loopAlertPrefs' }
  | { type: 'loopSetAlertPrefs'; projectId: string; notifyWithName: boolean }
  // CRM enrichment (#70). LinkedIn stays manual-only: no request here touches a page.
  | { type: 'crmView' }
  | { type: 'crmMarketing'; minCohort: number }
  | { type: 'crmConfigure'; sheet?: { url: string; sheetId: number }; schema?: CrmSchema; retentionDays?: number; taxonomy?: IcpTaxonomy; batchRows?: number; destinations?: import('../../crm/distribution').DestinationSpec[] }
  | { type: 'crmImport' }
  | { type: 'crmReview'; contactId: string; action: ReviewAction; confirmUnavailable?: boolean }
  | { type: 'crmCapture'; input: CaptureInput }
  /** One contact's fit per ICP segment and project (#339). Local, read-only. */
  | { type: 'crmFits'; contactId: string }
  /** The owner's own assessment; null returns to the rules. */
  | { type: 'crmReviewFit'; contactId: string; projectId: string; status: FitStatus | null }
  | { type: 'crmSelectedPreview'; selection: import('../../crm/selectedReview').Selection }
  | { type: 'crmPreview' }
  | { type: 'crmApprove'; jobId: string; approvals: FieldApproval[]; formatting: boolean; append?: string[] }
  | { type: 'crmCreateWorksheet'; title: string; url?: string }
  | { type: 'crmPause'; jobId: string }
  | { type: 'crmResume'; jobId: string }
  | { type: 'crmReconcile'; jobId: string }
  | { type: 'crmCancel'; jobId: string }
  | { type: 'crmDeleteContact'; contactId: string }
  | { type: 'crmPurge' }
  | { type: 'crmWipe' }
  | { type: 'crmExport' }
  | { type: 'crmInspectWorksheet'; url: string; sheetId: number; headerRow: number }
  | { type: 'crmJobStatus'; jobId: string }
  /** The owner confirms the connected Google account for the CRM configuration (#5 item 9). */
  | { type: 'crmBindAccount' }
  // Connections export import (#358). The panel reads the file; nothing is stored before `crmImportApprove`.
  | { type: 'crmImportBegin'; start: import('../../crm/connections/importer').ImportStart }
  | { type: 'crmImportRows'; id: string; batch: number; rows: import('../../crm/connections/exportFile').ImportRow[] }
  | { type: 'crmImportPreview'; id: string; rowsRead: number }
  | { type: 'crmImportDrop'; id: string }
  | { type: 'crmImportApprove'; id: string; newRows: boolean; fills: boolean }
  | { type: 'crmImportAnswer'; line: number; add: boolean }
  | { type: 'crmImportStatus' | 'crmImportPause' | 'crmImportResume' | 'crmImportReconcile' | 'crmImportCancel' }
  | { type: 'loopTabsPrefs' }
  | { type: 'loopTabsSetPrefs'; prefs: Partial<SessionTabPreferences> }
  | { type: 'loopTabsPreview'; scope: SessionTabScope; forceNewTab?: boolean; includeDisabled?: boolean }
  | { type: 'loopTabsOpen'; scope: SessionTabScope; forceNewTab?: boolean; includeDisabled?: boolean; confirmed?: boolean }
  | { type: 'loopTabsClose'; projectId: string; sessionId?: string }
  | { type: 'loopTabsStatus'; projectId: string }
  /** Tab control centre: every open tab, the configured projects and their research status. */
  | { type: 'loopTabsInventory' }
  | { type: 'loopTabsOpenUrl'; url: string; active?: boolean }
  | { type: 'loopTabsImportPreview'; text: string }
  | { type: 'loopTabsImport'; text: string; confirmed?: boolean }
  | { type: 'loopTabsFocus'; tabId: number }
  | { type: 'loopTabsCloseDuplicates'; tabIds: number[]; confirmed: boolean }
  /** Assigns an open conversation tab to a project session; `sessionId: 'new'` adds a researcher to a pool. */
  | { type: 'loopTabsAssign'; tabId: number; projectId: string; sessionId: string; expectedRevision?: number; confirmed?: boolean }
  /** Per-session pause or resume (nothing new is typed into a paused session). */
  | { type: 'loopTabsPauseSession'; projectId: string; sessionId: string; paused: boolean }
  /**
   * Runs a loop command for the projects behind the selected tabs or the
   * selected projects: start (through the authorized start gate), pause or
   * resume. With tabIds, pause and resume act on the selected sessions only.
   */
  | { type: 'loopTabsRun'; action: 'start' | 'pause' | 'resume'; tabIds?: number[]; projectIds?: string[]; expected?: Record<string, LoopStatus>; confirmed?: boolean }
  /* Project tab groups (#66 follow-up): appearance, identity, move and close. */
  /** Every project's tab group with its colour and collapsed state (reconciles group ids first). */
  | { type: 'loopTabsGroups' }
  /** The owner sets a project's group colour (one of Chrome's nine) or collapses/expands it. */
  | { type: 'loopTabsGroupStyle'; projectId: string; color?: TabGroupColor; collapsed?: boolean }
  /** Moves the open tabs mapped to the project's sessions into its group (never an unmapped tab). */
  | { type: 'loopTabsGroupMove'; projectId: string }
  /** The tabs closing the project's group would close or ungroup (nothing changes). */
  | { type: 'loopTabsGroupClosePreview'; projectId: string }
  /** After the owner confirmed: pauses the project's research (guarded by the status they saw), closes the tabs BrowserAgent opened and ungroups the rest. */
  | { type: 'loopTabsGroupClose'; projectId: string; expectedStatus: LoopStatus; confirmed: boolean }
  /* Expanded orchestration: project registry and editor (#28, #29). */
  | { type: 'orchList' }
  | { type: 'orchPreview'; draft: ProjectDraft }
  | { type: 'orchSave'; draft: ProjectDraft; confirmDestructive?: boolean }
  | { type: 'orchMigrateLegacy'; loopId: string }
  /* Coordinator rollover of a linked loop (#31): owner-initiated; the owner creates the new conversation and pastes its link. */
  | { type: 'orchRolloverStatus'; loopId: string }
  | { type: 'orchRolloverStart'; loopId: string }
  | { type: 'orchRolloverCapture'; loopId: string; url: string }
  | { type: 'orchRolloverConfirm'; loopId: string; reply: string }
  | { type: 'orchRolloverCancel'; loopId: string }
  /** The owner's one approval of an automatic coordinator replacement, bound to the rollover the card showed (none: a new one). */
  | { type: 'orchRolloverAuto'; loopId: string; rolloverId?: string }
  /* Versioned master prompt library (#30). `scope` is "global" or "project:<id>". */
  | { type: 'orchPromptList'; projectId?: string }
  | { type: 'orchPromptValidate'; template: string }
  | { type: 'orchPromptCreate'; scope: string; template: string; note?: string }
  | { type: 'orchPromptActivate'; scope: string; versionId: string }
  | { type: 'orchPromptRollback'; scope: string }
  /* Project setup wizard (#29, #66): read-only plan of the session tabs a draft would open once saved and linked. */
  | { type: 'wizardTabsPreview'; draft: ProjectDraft; loopId?: string }
  /* Registry backup and restore (#44 G6): owner-confirmed local file only; restore is planned, then applied on confirmation. */
  | { type: 'orchBackupExport'; confirmed: boolean }
  | { type: 'orchBackupPreview'; json: string }
  | { type: 'orchBackupRestore'; json: string; confirmed: boolean; stateToken: string }
  /* Research scheduling (#36): owner-editable limits, validated against fixed bounds; never lifts a usage-limit hold. */
  | { type: 'orchSchedulerGet' }
  | { type: 'orchSchedulerSet'; config: unknown }
  | { type: 'orchSchedulerReset' }
  /* A register worksheet shared by several projects (#42): the owner's setting in the project's local verification profile. */
  | { type: 'orchRecoveryGet'; projectId: string }
  | { type: 'orchRecoverySet'; projectId: string; revision: number; enabled: boolean; confirmed: boolean; folders: Record<string, string> }
  | { type: 'orchRegisterSharingGet'; projectId: string }
  | { type: 'orchRegisterSharingSet'; projectId: string; shared: boolean }
  // Project memory (M9, #10).
  | MemoryRequest
  // QA reports (#355).
  | QaRequest
  // GitHub issues for QA findings (#356).
  | QaIssueRequest
  // Retests of QA findings (#357).
  | QaRetestRequest
  | QaJourneyRequest
  // Pictures of the visual checks (#350).
  | QaPictureRequest
  // Project profiles and run plans (#344).
  | ProjectRequest
  // Runs of a registered feature (#370).
  | CapabilityRequest
  // Candidate profile (#342).
  | CandidateRequest
  | ApplicationSheetRequest;

export interface UiResponseMap extends MemoryResponseMap, ProjectResponseMap, QaResponseMap, QaIssueResponseMap, QaRetestResponseMap, QaJourneyResponseMap, QaPictureResponseMap, CapabilityResponseMap, CandidateResponseMap, ApplicationSheetResponseMap, BusinessResponseMap {
  executeAction: ActionResult;
  getActiveTab: TabInfo | null;
  getSettings: Settings;
  updateSettings: Settings;
  resolveApproval: boolean;
  getPendingApprovals: ApprovalRequest[];
  getAuditLog: AuditEntry[];
  clearAuditLog: true;
  getTimeline: TimelineEntry[];
  getFrameAccess: string[];
  startTask: TaskRecord;
  approvePlan: TaskRecord;
  pauseTask: TaskRecord;
  resumeTask: TaskRecord;
  stopTask: TaskRecord;
  answerTask: TaskRecord;
  showVerificationTab: null;
  delegationView: unknown;
  delegationResolveUncertain: TaskRecord;
  listTasks: TaskRecord[];
  getTask: TaskRecord;
  deleteTask: true;
  getLastLook: ShownLook | null;
  getProvider: ProviderConfigView;
  updateProvider: ProviderConfigView;
  testProvider: ProviderTestResult;
  testToolCalling: ToolDiagnosticReport;
  providerStatus: ProviderStatusView;
  listLocalModels: LocalModelList;
  getBuildInfo: BuildInfo;
  browserSelfTest: SelfTestResult;
  exportDiagnostics: DiagnosticsFile;
  googleStatus: GoogleAuthStatus;
  googleSetClientId: GoogleAuthStatus;
  googleConnect: GoogleAuthStatus;
  /** `revoke`: whether Google confirmed the revocation (absent from older workers). */
  googleDisconnect: GoogleAuthStatus & { revoke?: RevokeOutcome };
  googleVerify: GoogleVerification;
  sheetsOpen: SpreadsheetInfo;
  sheetsList: DriveFile[];
  tablesList: LocalTableSummary[];
  tableImport: LocalTableSummary;
  tableExport: { name: string; csv: string };
  tableDelete: true;
  sourceInspect: SourceInspection;
  jobPreview: JobPreview;
  jobCreate: JobRecord;
  jobApprovePlan: JobRecord;
  jobPause: JobRecord;
  jobResume: JobRecord;
  jobStop: JobRecord;
  jobManual: JobRecord;
  jobRemap: JobRecord;
  jobsList: JobRecord[];
  jobDelete: true;
  researchSessionsList: ResearchSessionView[];
  researchSessionCreate: ResearchSessionView;
  researchSessionUpdate: ResearchSessionView;
  researchSessionDelete: true;
  researchSessionTest: ResearchSessionView;
  researchProjectsList: ResearchProject[];
  researchProjectCreate: ResearchProject;
  researchProjectGet: ResearchProjectView;
  researchReportBuild: { markdown: string };
  researchPublishPrepare: PublishPreview;
  researchPublishConfirm: ResearchArtifact;
  researchPublishCheck: ResearchArtifact;
  researchPublishRetry: ResearchArtifact;
  researchProjectDelete: true;
  researchProjectStart: ResearchProject;
  researchProjectStop: ResearchProject;
  researchProjectPause: ResearchProject;
  researchProjectResume: ResearchProject;
  researchProjectSetBudget: ResearchProject;
  researchProjectSetRoundDeadline: ResearchProject;
  researchRunApprove: ResearchProject;
  researchCoordinatorRetry: ResearchProject;
  researchAssignmentResend: ResearchAssignment;
  researchAssignmentSubmit: ResearchAssignment;
  researchAssignmentSkip: ResearchAssignment;
  researchAssignmentCancel: boolean;
  researchAssignmentRelayText: { text: string; openUrl?: string; firstMessage: boolean; recapped?: number };
  researchProjectsSearch: ResearchProject[];
  researchProjectArchive: ResearchProject;
  researchSourcesList: ProjectSources;
  researchSourceVerify: ProjectSources;
  researchSourcesCheck: SourceCheckRun;
  researchSourcesCheckStatus: SourceCheckRun | null;
  researchSourcesCheckCancel: SourceCheckRun | null;
  wfList: WorkflowSummary[];
  wfGet: WorkflowDefinition;
  wfPublish: { workflowId: string; version: number; unchanged: boolean };
  wfRuns: WorkflowRun[];
  wfRunStart: WorkflowRun;
  wfRunGet: RunView;
  wfRunPause: WorkflowRun;
  wfRunResume: WorkflowRun;
  wfRunStop: WorkflowRun;
  wfRunContinue: WorkflowRun;
  wfRunResolve: WorkflowRun;
  wfRunDelete: true;
  wfRunExport: Awaited<ReturnType<WorkflowRunner['export']>>;
  wfDraftFromTask: WorkflowDraft;
  loopList: LoopProject[];
  loopCreate: LoopProject;
  loopUpdate: LoopProject;
  loopGet: LoopProjectView;
  loopDelete: true;
  loopLaunchPool: LoopProject;
  loopInitialize: LoopProject;
  loopConfirmConfig: LoopProject;
  loopImportReply: LoopProject;
  loopStart: LoopProject;
  loopPause: LoopProject;
  loopResume: LoopProject;
  loopStop: LoopProject;
  loopRequestNext: LoopProject;
  loopLinkRegistry: LoopProject;
  loopRolloverStatus: RolloverView | null;
  loopRollover: RolloverView | null;
  loopRetryCoordinator: LoopProject;
  loopRetryAgent: LoopProject;
  loopResolveUncertain: LoopProject;
  loopRequestPublication: LoopProject;
  loopVerifyDrive: LoopProject;
  loopAttest: LoopProject;
  loopExactResolve: LoopProject;
  loopOpenSession: true;
  loopDriveStatus: LoopDriveStatus;
  loopDriveConnect: LoopDriveStatus;
  loopCommand: LoopCommandAck;
  /** `stopping` (#265): stop recorded, nothing more is sent; the stored stop completes once a busy step ends. */
  loopEmergencyStop: { stopped: string[]; stopping: string[]; failed: { id: string; error: string }[] };
  loopCapacity: LoopCapacityView;
  loopConfirmationPolicy: LoopProject;
  loopPauseAll: { paused: string[]; failed: { id: string; error: string }[] };
  loopOverview: LoopOverview;
  loopAlertPrefs: OwnerAlertPrefs;
  loopSetAlertPrefs: OwnerAlertPrefs;
  orchList: RegistryProject[];
  orchPreview: PreviewResult;
  orchSave: RegistryProject;
  orchMigrateLegacy: RegistryProject;
  orchRolloverStatus: LoopRolloverView;
  orchRolloverStart: LoopRolloverView;
  orchRolloverCapture: LoopRolloverView;
  orchRolloverConfirm: LoopRolloverView;
  orchRolloverCancel: LoopRolloverView;
  orchRolloverAuto: LoopRolloverView;
  orchPromptList: PromptLibraryView;
  orchPromptValidate: string[];
  orchPromptCreate: PromptCreateResult;
  orchPromptActivate: PromptActivation;
  orchPromptRollback: PromptActivation;
  wizardTabsPreview: WizardTabsPreview;
  orchBackupExport: RegistryBackupFile;
  orchBackupPreview: RestorePlan;
  orchBackupRestore: RestoreResult;
  orchSchedulerGet: SchedulerSettingsView;
  orchSchedulerSet: SchedulerSettingsSave;
  orchSchedulerReset: SchedulerSettingsView;
  orchRecoveryGet: { enabled: boolean; folders: Record<string, string> };
  orchRecoverySet: { enabled: boolean; folders: Record<string, string> };
  orchRegisterSharingGet: RegisterSharingView;
  orchRegisterSharingSet: RegisterSharingView;
  crmView: CrmView;
  crmMarketing: import('../../crm/marketingView').MarketingView;
  crmConfigure: CrmView;
  crmImport: { view: CrmView; added: number; kept: number; issues: QueueImportIssue[] };
  crmReview: CrmView;
  crmFits: ContactFit[];
  crmReviewFit: ContactFit[];
  crmCapture: { ok: true; view: CrmView } | { ok: false; errors: FieldError[] };
  crmSelectedPreview: Awaited<ReturnType<import('../../crm/service').CrmService['previewSelected']>>;
  crmPreview: SyncJob;
  crmApprove: SyncJob;
  crmCreateWorksheet: CrmView;
  crmPause: SyncJob;
  crmResume: SyncJob;
  crmReconcile: SyncJob;
  crmCancel: SyncJob;
  crmDeleteContact: CrmView;
  crmPurge: { purged: number; view: CrmView };
  crmWipe: CrmView;
  crmExport: { name: string; csv: string };
  crmInspectWorksheet: { headers: string[] };
  crmJobStatus: { job: SyncJob; active: boolean; error?: string };
  crmBindAccount: CrmView;
  crmImportBegin: { id: string };
  crmImportRows: { rows: number };
  crmImportPreview: import('../../crm/connections/importer').ImportPreview;
  crmImportDrop: true;
  crmImportApprove: ImportView;
  crmImportAnswer: ImportView | null;
  crmImportStatus: ImportView | null;
  crmImportPause: ImportView | null;
  crmImportResume: ImportView | null;
  crmImportReconcile: ImportView | null;
  crmImportCancel: ImportView | null;
  loopTabsPrefs: SessionTabPreferences;
  loopTabsSetPrefs: SessionTabPreferences;
  loopTabsPreview: SessionTabPreview;
  loopTabsOpen: SessionTabOpenView;
  loopTabsClose: { closed: number; kept: number };
  /** `notice`: a warning from an automatic open (restore, pool save) still waiting for the owner. */
  loopTabsStatus: { rows: SessionTabRow[]; prefs: SessionTabPreferences; gate: AuthorizedStartGate; notice?: SessionTabNotice };
  loopTabsInventory: TabCentreView;
  loopTabsOpenUrl: { tabId: number; reused: boolean };
  loopTabsImportPreview: ImportPlanView;
  loopTabsImport: { plan: ImportPlanView; executed: boolean; opened: number; blocked: number; failed: number; warning?: string };
  loopTabsFocus: true;
  loopTabsCloseDuplicates: { closed: number; kept: number };
  loopTabsAssign: { projectId: string; sessionId: string; adopted: boolean };
  loopTabsPauseSession: LoopProject;
  loopTabsRun: TabRunResult;
  loopTabsGroups: ProjectGroupView[];
  loopTabsGroupStyle: ProjectGroupStyle;
  loopTabsGroupMove: GroupMoveResult;
  loopTabsGroupClosePreview: { projectId: string; loopStatus: LoopStatus; tabs: GroupCloseTab[] };
  loopTabsGroupClose: GroupCloseResult & { paused: boolean; status: LoopStatus };
}

/** A session tab plan as the UI sees it: roles, providers and references, never the conversation URLs. */
export type SessionTabPreview = Omit<OpenSessionsPlan, 'actions'>;

/** The setup wizard's tab preview (#29, #66): what saving and linking the draft would open. Planning only, no URLs. */
export type WizardTabsPreview =
  | { ok: false; problems: string[] }
  | {
      ok: true;
      plan: SessionTabPreview;
      prefs: SessionTabPreferences;
      limits: SessionTabLimits;
      /** The existing loop the plan is for; absent when the wizard will create one. */
      loop?: { id: string; name: string };
    };
export interface SessionTabOpenView {
  plan: SessionTabPreview;
  executed: boolean;
  opened: number;
  reused: number;
  needsAttention: number;
  failed: number;
  warning?: string;
}

/** Google Drive access for research-loop verification. */
export interface LoopDriveStatus {
  method?: import('../../integrations/google-sheets/GoogleAuth').AuthMethod | null;
  /** Public callback for the active unpacked extension. No client or account identifier. */
  redirectUrl?: string;
  configured: boolean;
  /** Can read file metadata (drive.metadata.readonly). */
  metadata: boolean;
  /** Can read document text (drive.readonly), for content checks. */
  content: boolean;
}

export type UiResponse<R extends UiRequest> = UiResponseMap[R['type']];

/* ------------------------------------------------------------------ */
/* Background → side panel (event port)                                */
/* ------------------------------------------------------------------ */

export const EVENT_PORT_NAME = 'bia-events';

export interface ApprovalRequest {
  id: string;
  createdAt: number;
  expiresAt: number;
  action: BrowserAction;
  /** Human-readable summary, e.g. 'Click button "Delete account" on example.com'. */
  summary: string;
  reasons: string[];
  origin?: string;
  target?: ResolvedElement;
  /** Point clicks: a zoomed crop of the page with a crosshair where the click lands. Shown locally only. */
  preview?: string;
}

export type TimelinePhase = 'started' | 'awaiting_approval' | 'completed' | 'failed' | 'blocked';

export interface TimelineEntry {
  id: string;
  /** Correlates entries of the same action execution. */
  executionId: string;
  timestamp: number;
  phase: TimelinePhase;
  summary: string;
  initiator: Initiator;
  risk?: RiskLevel;
  result?: ActionResult;
}

export type BackgroundEvent =
  | { type: 'timeline'; entry: TimelineEntry }
  | { type: 'approvalRequested'; approval: ApprovalRequest }
  | { type: 'approvalResolved'; id: string; approved: boolean }
  | { type: 'settingsChanged'; settings: Settings }
  | { type: 'task'; task: TaskRecord }
  | { type: 'job'; job: JobRecord }
  | { type: 'research'; project: ResearchProject }
  | { type: 'frameAccess'; tabId: number; patterns: string[] }
  | { type: 'workflowRun'; run: WorkflowRun }
  | { type: 'capabilityRun'; run: CapabilityRunView }

  | { type: 'loop'; project: LoopProject };

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

export interface AuditEntry {
  id?: number;
  timestamp: number;
  executionId: string;
  initiator: Initiator;
  actionType: BrowserAction['type'] | 'tableWrite' | 'publish' | 'chatMessage' | 'delegation';
  /** Redacted action (typed text replaced by its length). */
  action: Record<string, unknown>;
  origin?: string;
  risk: RiskLevel;
  outcome: 'success' | 'failure' | 'blocked' | 'rejected';
  verification?: Verification['status'];
  errorCode?: string;
  targetSummary?: string;
}

/* ------------------------------------------------------------------ */
/* Background → content script                                         */
/* ------------------------------------------------------------------ */

export interface SnapshotOptions {
  viewportOnly?: boolean;
  maxElements?: number;
  /** #238: hidden elements too, in document order. */
  includeHidden?: boolean;
  applicationForms?: boolean;
  /**
   * #346: the observation this document holds may answer, once it is checked against the page as it is now. Only for
   * the same `scope` (one task or run, so one project and account). Absent: always a new scan. `waitMs`: first wait,
   * at most this long, for the page to differ from the held observation.
   */
  reuse?: { scope: string; waitMs?: number };
}

export interface PerformResult {
  target?: ResolvedElement;
  result?: unknown;
  verification: Verification;
  changes?: PageChangeSummary;
}

export interface PageInfo {
  url: string;
  title: string;
  readyState: DocumentReadyState;
  documentId: string;
  /** In a ping reply: the commit of the content script's build (#144), so a script from another build is replaced. */
  build?: string;
}

export type ContentRequest =
  | { channel: 'bia'; type: 'ping' }
  | { channel: 'bia'; type: 'pageInfo' }
  /** Embedded frames: tokens this document received from its parent's content script. */
  | { channel: 'bia'; type: 'frameTokens' }
  | { channel: 'bia'; type: 'snapshot'; options: SnapshotOptions }
  | { channel: 'bia'; type: 'resolve'; target: ElementTarget }
  /** What is at a viewport point (read-only); refuses if the view changed since `expect`. */
  | { channel: 'bia'; type: 'hitTest'; x: number; y: number; expect: ClickAtAction['expect'] }
  | { channel: 'bia'; type: 'perform'; action: PageAction; timeoutMs: number }
  | { channel: 'bia'; type: 'extractText'; target?: ElementTarget; maxLength?: number }
  | { channel: 'bia'; type: 'companyPage'; expectedUrl: string }
  | { channel: 'bia'; type: 'inspect'; include: InspectPart[]; maxLinks: number; maxTextLength: number; mainOnly?: boolean }
  | { channel: 'bia'; type: 'waitFor'; condition: WaitCondition; timeoutMs: number }
  /** Human-verification challenge check (#157): read-only; null when the page shows none. */
  | { channel: 'bia'; type: 'challengeCheck' }
  /** What the page shows at the place the owner chose for the signed-in account (#344): read-only. */
  | { channel: 'bia'; type: 'accountText'; selector: string }
  /** Layout measurements for the visual checks (#350): read-only. */
  | { channel: 'bia'; type: 'qaVisual'; options: MeasureOptions }
  /** `settleMs` (#174): also report once (`CHAT_SETTLED_MESSAGE`) when no reply is being written and the page has been quiet that long. */
  | { channel: 'bia'; type: 'chatInspect'; platform: ChatPlatformId; settleMs?: number }
  | { channel: 'bia'; type: 'chatInsert'; platform: ChatPlatformId; text: string; expectedUrl?: string }
  | { channel: 'bia'; type: 'chatSubmit'; platform: ChatPlatformId; expected: string; expectedUrl?: string }
  /**
   * Milestone 03 (#33): press the single affirmative answer button inside the
   * latest response's confirmation container, only if the page still shows
   * exactly `expectedText`. Only the owner's `auto_exact` policy sends it.
   */
  | { channel: 'bia'; type: 'chatConfirm'; platform: ChatPlatformId; expectedText: string; expectedUrl?: string };

/**
 * Sent by the content script of a research chat page (#174) when the page
 * reports that a reply settled. It carries no data: the background only steps
 * the research loop early, which then reads the page and applies its full rule.
 */
export const CHAT_SETTLED_MESSAGE = { channel: 'bia-chat', type: 'chatSettled' } as const;

export function isChatSettledMessage(m: unknown): boolean {
  const o = m as { channel?: unknown; type?: unknown } | null;
  return !!o && typeof o === 'object' && o.channel === CHAT_SETTLED_MESSAGE.channel && o.type === CHAT_SETTLED_MESSAGE.type;
}

/* Research loop chat pages (Milestone 7). */
export type ChatPlatformId = 'chatgpt' | 'perplexity' | 'gemini';

/**
 * Fixed-shape, local-only DOM facts for an unreadable coordinator reply.
 * Counts and a public bundle commit only: no text, selectors supplied by the
 * page, attribute values, title, address, account data or screenshots.
 */
export interface ChatReadDiagnostic {
  ready: 'loading' | 'interactive' | 'complete' | 'unknown';
  visibility: 'visible' | 'hidden' | 'unknown';
  buildCommit: string;
  main: number;
  roleMain: number;
  articles: number;
  conversationTurns: number;
  legacyUser: number;
  legacyAssistant: number;
  alternateUser: number;
  alternateAssistant: number;
  markdown: number;
  pre: number;
  frames: number;
  /** Fixed counts/enums only; older content bundles may omit them. */
  semanticState?: 'not_applicable' | 'no_landmark' | 'no_controls' | 'ambiguous' | 'recognized';
  semanticUserAnchors?: number;
  semanticAssistantAnchors?: number;
  speakerLabels?: number;
  copyControls?: number;
  responseActions?: number;
  codeContainers?: number;
}

export interface ChatInspection {
  /** Present only when the ChatGPT reply reader cannot see a finished reply. */
  readDiagnostic?: ChatReadDiagnostic;
  url: string;
  title: string;
  composer: { found: boolean; length: number };
  /** A Send button is present and enabled. */
  canSend: boolean;
  /** A reply is being written (a Stop button or a current streaming indicator is shown). */
  generating: boolean;
  userCount: number;
  assistantCount: number;
  /** The last user message, whitespace-collapsed, at most 500 characters. */
  lastUserText: string;
  /** Fingerprint of the full whitespace-normalized newest user message. A preview alone cannot prove a long prompt. */
  lastUserFingerprint?: string;
  /** Full posted-message evidence immediately preceding the newest researcher user bubble. */
  previousUserFingerprint?: string;
  /** Extension markers (bia-…) found in the user's messages. */
  markers: string[];
  /** The full text of the last reply (untrusted). */
  lastAssistantText: string;
  /** Time since the page last changed. */
  quietMs: number;
  blocker?: { kind: 'login' | 'captcha' | 'error' | 'rate_limit'; message: string };
  /**
   * Deep-research status when the page shows one (#33, #34): a research plan
   * waiting for the user's approval, research running, or a finished report.
   * Absent on pages without deep-research markup. The extension never
   * approves a plan itself.
   */
  research?: { state: 'plan' | 'running' | 'done'; text: string };
  /*
   * Latest-response signals (Milestone 03, #33, #34). All optional, untrusted
   * and bounded; all read only from the LATEST assistant response (or what is
   * attached to it), never from earlier replies in the conversation. Absent
   * when the page shows none. The bounds are CHAT_SIGNAL_BOUNDS in
   * research/orchestration/adapters/notices.ts. Selectors and wording are
   * synthetic, matched against fixtures only; not live-verified.
   */
  /**
   * Optional follow-up suggestions offered under the latest reply ("Related",
   * suggestion chips). At most CHAT_SIGNAL_BOUNDS.suggestions items of at
   * most CHAT_SIGNAL_BOUNDS.suggestionChars characters. Never clicked by the
   * extension; they never make a reply unfinished.
   */
  suggestions?: string[];
  /**
   * A yes/no or approve/cancel prompt the provider shows and expects the user
   * to answer before it proceeds: buttons inside the latest reply, an open
   * dialog, or a final reply paragraph that explicitly asks for a yes/no
   * ("Shall I create the document? (yes/no)"). `text` is at most
   * CHAT_SIGNAL_BOUNDS.confirmationChars characters; `options` (at most
   * CHAT_SIGNAL_BOUNDS.confirmationOptions, each at most
   * CHAT_SIGNAL_BOUNDS.optionChars) are the button labels or offered answers.
   * Never answered automatically unless an explicit owner policy allows it.
   */
  confirmation?: {
    text: string;
    options: string[];
    /**
     * Where it was read (#33, optional): `buttons` inside a confirmation
     * container or open dialog, or `text` (the reply's final paragraph, no
     * button). A text request is never answered automatically.
     */
    via?: 'buttons' | 'text';
  };
  /**
   * The latest reply was stopped or cut off ("You stopped this response",
   * "Response stopped"): the notice text, at most
   * CHAT_SIGNAL_BOUNDS.noticeChars characters. Such a reply is never final.
   */
  interrupted?: string;
  /** The selected conversation's title (sidebar item or page heading), at most CHAT_SIGNAL_BOUNDS.titleChars characters. */
  conversationTitle?: string;
  /** The model picker's label as shown, at most CHAT_SIGNAL_BOUNDS.labelChars characters. */
  modelLabel?: string;
  /** The search or research mode label as shown, at most CHAT_SIGNAL_BOUNDS.labelChars characters. */
  modeLabel?: string;
  /**
   * Links inside the latest reply only: `https:` addresses only (never
   * `javascript:`, `data:` or `http:`), at most CHAT_SIGNAL_BOUNDS.links,
   * href at most CHAT_SIGNAL_BOUNDS.hrefChars and text at most
   * CHAT_SIGNAL_BOUNDS.linkTextChars characters.
   */
  links?: { href: string; text: string }[];
  /**
   * Citations or sources attached to the latest reply (Perplexity's source
   * cards), same rules and bounds as `links`.
   */
  sources?: { href: string; title: string }[];
  /**
   * Code blocks of the latest reply (exact mode, P0 "Exact Continuous Research
   * Loop"), in document order: `text` is the `<code>` element's text, i.e.
   * exactly what the page's Copy button copies; `lang` comes from a
   * `language-…` class; `before` is the text written between the previous
   * block (or the reply start) and this one, one line per paragraph, heading
   * or list item, bounded. At most CHAT_SIGNAL_BOUNDS.codeBlocks blocks of at
   * most CHAT_SIGNAL_BOUNDS.codeBlockChars characters; `before` keeps its last
   * CHAT_SIGNAL_BOUNDS.codeBlockBeforeChars characters. Untrusted.
   */
  codeBlocks?: { text: string; lang?: string; before?: string }[];
}


export interface ChatInsertResult {
  verified: boolean;
  method: 'insertText' | 'paste';
  length: number;
  expected: number;
}

/** Outcome of `chatConfirm` (#33): `refused` pressed nothing; `unclear` pressed but the request did not go away. */
export interface ChatConfirmResult {
  outcome: 'answered' | 'unclear' | 'refused';
  /** The label of the button pressed. */
  option?: string;
  reason?: string;
}

export interface ChatSubmitResult {
  sent: 'verified' | 'unclear';
  evidence: string[];
  userCount: number;
}

export interface ContentResponseMap {
  ping: PageInfo;
  pageInfo: PageInfo;
  frameTokens: string[];
  snapshot: PageSnapshot;
  resolve: ResolvedElement;
  hitTest: ResolvedElement;
  perform: PerformResult;
  extractText: { text: string; truncated: boolean };
  inspect: PageInspection;
  companyPage: CompanyPageCapture;
  waitFor: { satisfied: true; elapsedMs: number };
  challengeCheck: ChallengeSignal | null;
  accountText: { matches: number; text?: string };
  qaVisual: PageMeasure;
  chatInspect: ChatInspection;
  chatInsert: ChatInsertResult;
  chatSubmit: ChatSubmitResult;
  chatConfirm: ChatConfirmResult;
}

/** Distributive helper so callers can omit `channel`. */
export type ContentRequestBody = ContentRequest extends infer R ? (R extends ContentRequest ? Omit<R, 'channel'> : never) : never;

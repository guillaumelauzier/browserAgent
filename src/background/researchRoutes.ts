import type { ReportPublisher } from '../research/ReportPublisher';
import { AgentError, toActionError } from '../shared/types/results';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import type { ModelProvider, ModelProviderConfig } from '../agent/types';
import { testProvider } from '../agent/providers/providerFactory';
import { hasConsent, type SessionRegistry } from '../research/SessionRegistry';
import type { ResearchProjects } from '../research/ResearchProjects';
import type { ResearchOrchestrator } from '../research/ResearchOrchestrator';
import type { SourceVerifier } from '../research/SourceVerifier';

export interface ResearchDeps {
  sessions: SessionRegistry;
  projects: ResearchProjects;
  orchestrator: ResearchOrchestrator;
  publisher: Pick<ReportPublisher, 'prepare' | 'confirm' | 'check' | 'retry'>;
  makeProvider: (config: ModelProviderConfig, apiKey: string | undefined) => ModelProvider;
  /** Checks cited sources by reading them, after approval (#7). */
  sourceVerifier?: Pick<SourceVerifier, 'start' | 'status' | 'cancel'>;
  now?: () => number;
}

type ResearchRequest = Extract<UiRequest, { type: `research${string}` }>;

export function isResearchRequest(req: UiRequest): req is ResearchRequest {
  return req.type.startsWith('research');
}

/** Research sessions (6.1), projects (6.2) and running them (6.4). */
export async function routeResearch(req: ResearchRequest, d: ResearchDeps): Promise<UiResponseMap[ResearchRequest['type']]> {
  switch (req.type) {
    case 'researchSessionsList':
      return d.sessions.list();
    case 'researchSessionCreate':
      return d.sessions.create(req.input);
    case 'researchSessionUpdate':
      return d.sessions.update(req.id, req.patch);
    case 'researchSessionDelete':
      return d.sessions.remove(req.id);
    case 'researchSessionTest':
      return testSession(req.id, d);
    case 'researchProjectsList':
      return d.projects.list(req.limit);
    case 'researchProjectCreate':
      return d.projects.create(req.input);
    case 'researchProjectGet':
      return d.orchestrator.view(req.id);
    case 'researchPublishPrepare':
      return d.publisher.prepare(req.artifactId);
    case 'researchPublishConfirm':
      return d.publisher.confirm(req.prepareId, { format: req.format, folder: req.folder });
    case 'researchPublishCheck':
      return d.publisher.check(req.artifactId, req.key);
    case 'researchPublishRetry':
      return d.publisher.retry(req.artifactId, req.key);
    case 'researchReportBuild':
      return { markdown: await d.orchestrator.buildReport(req.projectId) };
    case 'researchProjectDelete':
      return d.orchestrator.remove(req.id);
    case 'researchProjectStart':
      return d.orchestrator.start(req.id);
    case 'researchProjectStop':
      return d.orchestrator.stop(req.id);
    case 'researchProjectPause':
      return d.orchestrator.pause(req.id);
    case 'researchProjectResume':
      return d.orchestrator.resume(req.id);
    case 'researchProjectSetBudget':
      return d.orchestrator.setBudget(req.id, req.budget);
    case 'researchProjectSetRoundDeadline':
      return d.orchestrator.setRoundDeadline(req.id, req.roundDeadlineMs ?? undefined);
    case 'researchRunApprove':
      return d.orchestrator.approve(req.projectId, req.runId, { ...(req.skip && { skip: req.skip }), ...(req.edits && { edits: req.edits }) });
    case 'researchCoordinatorRetry':
      return d.orchestrator.retryCoordinator(req.projectId);
    case 'researchAssignmentResend':
      return d.orchestrator.resend(req.id, req.confirmDuplicate === true);
    case 'researchAssignmentSubmit':
      return d.orchestrator.submitAnswer(req.id, req.text);
    case 'researchAssignmentSkip':
      return d.orchestrator.skip(req.id);
    case 'researchAssignmentCancel':
      return d.orchestrator.cancel(req.id);
    case 'researchAssignmentRelayText':
      return d.orchestrator.relayText(req.id);
    case 'researchProjectsSearch':
      return d.projects.search({ ...(req.query !== undefined && { query: req.query }), includeArchived: req.includeArchived === true, ...(req.limit !== undefined && { limit: req.limit }) });
    case 'researchProjectArchive':
      return req.archived ? d.projects.archive(req.id) : d.projects.unarchive(req.id);
    case 'researchSourcesList':
      return d.projects.sources(req.projectId);
    case 'researchSourceVerify':
      return d.projects.verifySource(req.projectId, req.evidenceId, { state: req.state, ...(req.note !== undefined && { note: req.note }) });
    case 'researchSourcesCheck':
      return verifier(d).start(req.projectId);
    case 'researchSourcesCheckStatus':
      return verifier(d).status(req.projectId);
    case 'researchSourcesCheckCancel':
      return verifier(d).cancel(req.projectId);
  }
}

function verifier(d: ResearchDeps): NonNullable<ResearchDeps['sourceVerifier']> {
  if (!d.sourceVerifier) throw new AgentError('INVALID_STATE', 'Source checking is not available.');
  return d.sourceVerifier;
}

/** Sends a fixed "Reply OK" prompt through the session's API. Needs consent for its origin. */
async function testSession(id: string, d: ResearchDeps) {
  const s = await d.sessions.record(id);
  if (s.transport !== 'api' || !s.api) throw new AgentError('INVALID_ACTION', 'Only API sessions can be tested. Manual sessions are used through their conversation URL.');
  if (!hasConsent(s)) throw new AgentError('CONSENT_REQUIRED', 'Confirm that prompts may be sent to this API before testing it.');
  const now = d.now ?? Date.now;
  const provider = d.makeProvider({ baseUrl: s.api.baseUrl, model: s.api.model, supportsVision: false, timeoutMs: Math.min(s.api.timeoutMs, 60_000) }, await d.sessions.apiKey(id));
  try {
    const r = await testProvider(provider);
    await d.sessions.recordCheck(id, { ok: true, at: now(), latencyMs: r.latencyMs });
  } catch (err) {
    await d.sessions.recordCheck(id, { ok: false, at: now(), message: toActionError(err).message });
  }
  return d.sessions.get(id);
}

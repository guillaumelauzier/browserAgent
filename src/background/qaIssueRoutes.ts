import type { GitHubTokenStore } from '../integrations/github/GitHubTokenStore';
import type { IssuePublisher, PreviewInput } from '../qa/issues/IssuePublisher';
import type { ProjectRepositories } from '../qa/issues/projectRepository';
import type { UiRequest } from '../shared/types/messages';
import type { QaIssueRequest, QaIssueResponseMap } from '../shared/types/qaIssueMessages';
import { AgentError } from '../shared/types/results';

export interface QaIssueDeps {
  publisher: IssuePublisher;
  targets: ProjectRepositories;
  tokens: GitHubTokenStore;
}

export const isQaIssueRequest = (req: UiRequest): req is QaIssueRequest => req.type.startsWith('qaIssue');

const FINGERPRINT_RE = /^qaf1_[0-9a-f]{32}$/;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
function checkFinding(fingerprint: unknown): void {
  if (typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint)) throw new AgentError('INVALID_ACTION', 'The finding is not valid.', false);
}
function checkInput(i: PreviewInput): PreviewInput {
  checkFinding(i?.fingerprint);
  if (!['create', 'comment', 'regression'].includes(i.action) || (i.retest !== undefined && typeof i.retest !== 'string') || !strings(i.evidence) || !Array.isArray(i.notSame)) throw new AgentError('INVALID_ACTION', 'The request is not valid.', false);
  return i;
}

/** GitHub issues for QA findings (#356). */
export async function routeQaIssue(req: QaIssueRequest, d: QaIssueDeps): Promise<QaIssueResponseMap[QaIssueRequest['type']]> {
  if ('fingerprint' in req) checkFinding(req.fingerprint);
  switch (req.type) {
    case 'qaIssueSetToken':
      await d.tokens.set(req.token);
      return null;
    case 'qaIssueSetRepository':
      // The key comes from the saved run, the repository from the owner's form.
      await d.targets.set((await d.publisher.state(req.runId, req.fingerprint)).projectKey, req.repository, req.labels);
      return null;
    case 'qaIssueState':
      return d.publisher.state(req.runId, req.fingerprint);
    case 'qaIssueMarkdown':
      return d.publisher.markdown(req.runId, req.fingerprint, req.evidence);
    case 'qaIssueCheck':
      return d.publisher.check(req.runId, req.fingerprint);
    case 'qaIssuePreview':
      return d.publisher.preview(checkInput(req.input));
    case 'qaIssuePublish':
      return d.publisher.publish(req.previewId, req.digest);
    case 'qaIssueReconcile':
      return d.publisher.reconcile(req.fingerprint);
    case 'qaIssueLink':
      return d.publisher.link(req.runId, req.fingerprint, req.number);
    case 'qaIssueUnlink':
      await d.publisher.unlink(req.fingerprint);
      return null;
  }
}

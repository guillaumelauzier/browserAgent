import type { IssueCheck, IssuePreview, IssueState, PostLink, PreviewInput, PublishResult, ReconcileResult } from '../../qa/issues/IssuePublisher';

/** Side-panel requests for GitHub issues (#356). Only `qaIssuePublish` posts anything. */
export type QaIssueRequest =
  /** Never returned again. Empty removes it. */
  | { type: 'qaIssueSetToken'; token: string }
  | { type: 'qaIssueSetRepository'; runId: string; fingerprint: string; repository: string; labels: string[] }
  | { type: 'qaIssueState'; runId: string; fingerprint: string }
  | { type: 'qaIssueMarkdown'; runId: string; fingerprint: string; evidence: string[] }
  | { type: 'qaIssueCheck'; runId: string; fingerprint: string }
  | { type: 'qaIssuePreview'; input: PreviewInput }
  /** The owner's approval of exactly this preview. */
  | { type: 'qaIssuePublish'; previewId: string; digest: string }
  | { type: 'qaIssueReconcile'; fingerprint: string }
  | { type: 'qaIssueLink'; runId: string; fingerprint: string; number: number }
  | { type: 'qaIssueUnlink'; fingerprint: string };

export interface QaIssueResponseMap {
  qaIssueSetToken: null;
  qaIssueSetRepository: null;
  qaIssueState: IssueState;
  qaIssueMarkdown: string;
  qaIssueCheck: IssueCheck;
  qaIssuePreview: IssuePreview;
  qaIssuePublish: PublishResult;
  qaIssueReconcile: ReconcileResult;
  qaIssueLink: PostLink;
  qaIssueUnlink: null;
}

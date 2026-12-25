import type { Comparison } from '../../qa/retest/compare';
import type { HistoryEntry } from '../../qa/retest/history';
import type { RunConditions } from '../../qa/retest/pins';
import type { PortfolioRow } from '../../qa/retest/portfolio';
import type { ProjectInput } from '../../qa/retest/project';
import type { OwnerResult, PlanInput, RetestDetail, RetestPlan, RetestState, StartResult } from '../../qa/retest/RetestService';

/** Side-panel requests for retests (#357). Only `qaRetestStart` and `qaRetestBuild` can open a page. */
export type QaRetestRequest =
  | { type: 'qaRetestState' }
  | { type: 'qaRetestDetail'; runId: string }
  | { type: 'qaRetestSaveProject'; runId: string; project: ProjectInput }
  | { type: 'qaRetestSaveConditions'; runId: string; conditions: RunConditions }
  | { type: 'qaRetestPlan'; input: PlanInput }
  /** The owner's start of exactly this plan. */
  | { type: 'qaRetestStart'; input: PlanInput; digest: string; /** For a plan with `changes`. */ confirmChanges?: boolean }
  /** A build the owner pasted. Handled like a notification from outside. */
  | { type: 'qaRetestBuild'; projectKey: string; build: string }
  /** The stop switch, and lifting it. */
  | { type: 'qaRetestStop' }
  | { type: 'qaRetestAllow' }
  | { type: 'qaRetestRecord'; runId: string; fingerprint: string; requestId: string; result: OwnerResult }
  | { type: 'qaRetestCompare'; before: string; after: string }
  | { type: 'qaRetestSaveComparison'; before: string; after: string }
  | { type: 'qaRetestPortfolio' };

export interface QaRetestResponseMap {
  qaRetestState: RetestState;
  qaRetestDetail: RetestDetail;
  qaRetestSaveProject: null;
  qaRetestSaveConditions: null;
  qaRetestPlan: RetestPlan;
  qaRetestStart: StartResult;
  qaRetestBuild: StartResult;
  qaRetestStop: null;
  qaRetestAllow: null;
  qaRetestRecord: HistoryEntry;
  qaRetestCompare: Comparison;
  /** How many results were new. */
  qaRetestSaveComparison: number;
  qaRetestPortfolio: PortfolioRow[];
}

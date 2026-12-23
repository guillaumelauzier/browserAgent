/**
 * What a reviewer decided about a recommendation (#353). Decisions are kept
 * apart from the review, by recommendation ID, so running the review again
 * keeps them. Each one carries what it was about, so the original stays
 * visible even when the page has changed. Texts are redacted before they are
 * kept, and checked again when read back.
 */
import { redactText, WITHHELD_TEXT } from '../findings/text';
import type { Evaluation, Recommendation } from './contract';
import { proposalText } from './guard';

export const DECISIONS = ['accept', 'reject', 'edit'] as const;
export type DecisionKind = (typeof DECISIONS)[number];

export interface ReviewerDecision {
  readonly recommendationId: string;
  readonly decision: DecisionKind;
  /** The reviewer's own version. Only for `edit`; nothing checks its facts. */
  readonly text?: string;
  readonly reason: string;
  readonly reviewer: string;
  readonly at: number;
  readonly original: { readonly evidenceId: string; readonly quote: string; readonly proposed: string; readonly audienceVersion?: string };
}

export type DecisionResult = { ok: true; decision: ReviewerDecision } | { ok: false; reason: string };

const MAX_TEXT = 1_000;
const MAX_NAME = 120;

function checked(d: ReviewerDecision): DecisionResult {
  const no = (reason: string): DecisionResult => ({ ok: false, reason });
  if (!/^qcr_[a-p]{14}$/.test(d.recommendationId) || !/^qce_[a-p]{14}$/.test(d.original.evidenceId)) return no('The decision does not name a recommendation.');
  if (!DECISIONS.includes(d.decision)) return no('Choose accept, reject or edit.');
  if (!Number.isSafeInteger(d.at) || d.at < 0) return no('The time of the decision is not valid.');
  const keep = (v: unknown, max = MAX_TEXT) => redactText(v, max);
  const usable = (s: string) => s !== '' && s !== WITHHELD_TEXT;
  const reason = keep(d.reason);
  const reviewer = keep(d.reviewer, MAX_NAME);
  const text = d.decision === 'edit' ? keep(d.text) : undefined;
  if (!usable(reason)) return no('Give a reason.');
  if (!usable(reviewer)) return no('Give the name of the reviewer.');
  if (text !== undefined && !usable(text)) return no('Give the text you want instead.');
  const version = d.original.audienceVersion === undefined ? undefined : keep(d.original.audienceVersion, MAX_NAME);
  return {
    ok: true,
    decision: Object.freeze({
      recommendationId: d.recommendationId,
      decision: d.decision,
      ...(text !== undefined ? { text } : {}),
      reason,
      reviewer,
      at: d.at,
      original: Object.freeze({ evidenceId: d.original.evidenceId, quote: keep(d.original.quote), proposed: keep(d.original.proposed), ...(version ? { audienceVersion: version } : {}) }),
    }),
  };
}

export function decide(evaluation: Evaluation, recommendation: Recommendation, input: { decision: DecisionKind; text?: string; reason: string; reviewer: string; at: number }): DecisionResult {
  if (!evaluation.recommendations.includes(recommendation)) return { ok: false, reason: 'This recommendation is not part of the review.' };
  return checked({
    ...input,
    recommendationId: recommendation.id,
    original: { evidenceId: recommendation.existing.evidenceId, quote: recommendation.existing.quote, proposed: proposalText(recommendation.proposal), ...(evaluation.audience.version ? { audienceVersion: evaluation.audience.version } : {}) },
  });
}

/** Reads a saved decision. Private data in it is redacted again; anything malformed is refused. */
export function restoreDecision(stored: unknown): DecisionResult {
  try {
    return checked(stored as ReviewerDecision);
  } catch {
    return { ok: false, reason: 'The saved decision is malformed.' };
  }
}

export interface DecidedRecommendation {
  readonly recommendation: Recommendation;
  readonly decision?: ReviewerDecision;
  /** The page, the proposal or the audience's version is no longer what was decided on. */
  readonly changedSince: boolean;
}

/** Joins a review with the decisions made so far. The newest decision counts. */
export function withDecisions(evaluation: Evaluation, decisions: readonly ReviewerDecision[]): { current: DecidedRecommendation[]; /** Decisions whose recommendation is no longer made. */ past: ReviewerDecision[] } {
  const newest = new Map<string, ReviewerDecision>();
  for (const d of [...decisions].sort((a, b) => a.at - b.at)) newest.set(d.recommendationId, d);
  const current = evaluation.recommendations.map((recommendation) => {
    const decision = newest.get(recommendation.id);
    if (!decision) return { recommendation, changedSince: false };
    const { quote, proposed, audienceVersion } = decision.original;
    // Compared as it was kept, after redaction.
    const changedSince = quote !== redactText(recommendation.existing.quote, MAX_TEXT) || proposed !== redactText(proposalText(recommendation.proposal), MAX_TEXT) || (recommendation.audienceId !== undefined && audienceVersion !== evaluation.audience.version);
    return { recommendation, decision, changedSince };
  });
  const made = new Set(evaluation.recommendations.map((r) => r.id));
  return { current, past: [...newest.values()].filter((d) => !made.has(d.recommendationId)) };
}

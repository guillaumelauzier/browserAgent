/**
 * Provider adapter contract for the orchestration layer (#32, #33, #34).
 *
 * Adapters are pure decision layers over what the content-side ChatPage
 * reports (ChatInspection) through the existing ChatDriver: they never touch
 * the DOM, never navigate and never click. They say what state a provider
 * page is in, whether a message may be typed, when a reply is finished, and
 * what the owner must do by hand when automation must stop. Nothing here
 * switches accounts, bypasses a sign-in, CAPTCHA or usage limit, or approves
 * a research plan on the owner's behalf.
 */
import type { ChatInspection, ChatPlatformId } from '../../../shared/types/messages';
import type { ChatTurn, TurnBaseline } from '../../loop/types';

export type AdapterState =
  /** Composer found, nothing generating, no blocker: a message may be typed. */
  | 'ready'
  /** A reply is streaming, or a finished-looking reply is not stable yet. */
  | 'generating'
  /** Submitted, but no new reply has appeared yet. */
  | 'awaiting_reply'
  /** A new reply is stable and nothing is generating. */
  | 'complete'
  | 'login_required'
  | 'captcha'
  /** Usage limit or quota notice: pause until the cooldown, never switch accounts. */
  | 'quota_limited'
  | 'error'
  /** The page is not the conversation this session is bound to. */
  | 'wrong_conversation'
  /** Gemini: the page is signed in to a different Google account index (/u/N). */
  | 'account_mismatch'
  /** A deep-research plan waits for the owner's approval (never approved automatically). */
  | 'plan_awaiting_approval'
  /** Deep research is running. */
  | 'research_in_progress'
  /**
   * The provider asks the user to confirm an operation (yes/no, approve or
   * cancel) before it goes on (Milestone 03). Owner approval is needed; it
   * is never answered automatically unless an explicit owner policy allows
   * that exact operation.
   */
  | 'confirmation_requested'
  /** The latest reply was stopped or cut off; it is never read as final (Milestone 03). */
  | 'interrupted'
  /** ChatGPT: the conversation reached its context limit (consumed by rollover, #31). */
  | 'context_exhausted'
  /** The page could not be read with confidence (for example the composer was not found: selector drift). */
  | 'unknown';

export interface Classification {
  state: AdapterState;
  /** What was observed, in words (page text truncated). */
  evidence: string;
  /** For quota_limited: how long the page says to wait, when it says. */
  retryAfterMs?: number;
  /** What the owner should do when the extension must stop; set on every non-automatic state. */
  manualFallback?: string;
  /** For complete: the finished reply text (untrusted). */
  reply?: string;
  /** Completion tracking to keep for the next poll (see ReplyWatch). */
  poll?: CompletionPoll;
  /** For confirmation_requested: what the provider asks (untrusted, bounded) and the answers it offers. */
  confirmation?: { text: string; options: string[] };
  /** Optional follow-up suggestions shown under the latest reply (never acted on). */
  suggestions?: number;
}

/** The session a page must show before anything is typed or read. */
export interface ConversationExpectation {
  /** The researcher's or coordinator's configured conversation URL. */
  url: string;
  /** Gemini: bound Google account index (ResearcherAgent.account.index). */
  accountIndex?: number;
}

/** Hash of the last reply text seen, and since when it has been unchanged. */
export interface CompletionPoll {
  hash: string;
  since: number;
  length: number;
}

/** Completion tracking for a submitted turn (same rule as the M7 engine). */
export interface ReplyWatch {
  /** Message counts just before the turn was submitted. */
  baseline: TurnBaseline;
  poll?: CompletionPoll;
  now: number;
  /** How long the reply must stay unchanged; default 4 s. */
  quietMs?: number;
}

/** The parts of a dispatch-ledger turn the submit decision needs. */
export type SubmitTurn = Pick<ChatTurn, 'text' | 'url' | 'marker' | 'fingerprint' | 'conversationKey' | 'ack' | 'attemptLog'>;

export type SubmitDecision =
  | { action: 'type' }
  /** Something may already have gone out: look for the turn's marker; never retype blindly. */
  | { action: 'reconcile'; found: boolean; reason: string }
  /** Not now; poll again (after `retryAfterMs` when given). */
  | { action: 'wait'; reason: string; retryAfterMs?: number }
  /** Only the owner can unblock this. */
  | { action: 'manual'; reason: string; instructions: string }
  /** The turn must not be typed into this page at all. */
  | { action: 'refuse'; reason: string };

/**
 * Actions the extension never performs automatically. Exception:
 * `confirm_provider_operation` only under an explicit per-project owner
 * policy that matches the approved assignment exactly; `click_suggestion`
 * is never automatic.
 */
export type SensitiveAction = 'approve_research_plan' | 'switch_account' | 'sign_in' | 'solve_captcha' | 'upgrade_plan' | 'confirm_provider_operation' | 'click_suggestion';

export interface ProviderAdapter {
  readonly provider: ChatPlatformId;
  classify(ins: ChatInspection, expected: ConversationExpectation, watch?: ReplyWatch): Classification;
  manualInstructions(state: AdapterState): string;
}

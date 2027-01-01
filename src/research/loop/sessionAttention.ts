/**
 * Sessions that need the owner while a loop runs (#66).
 *
 * A conversation can stop being usable mid-wave: the provider signs the
 * owner out, shows a CAPTCHA, lands on another Google account (/u/N) or on
 * another page. The engine must then stop typing into that conversation and
 * wait for the owner. This module only decides; the engine persists and acts.
 *
 * It reuses the existing checks rather than adding new ones:
 *   - conversation identity (`sameConversation`) and the Gemini account check
 *     of the provider adapter (`checkGeminiAccount`, #34);
 *   - the sign-in/CAPTCHA address rule of the session tabs (#117,
 *     `blockerFromUrl`) and the page's own blocker banner;
 *   - the session tab state (#117, `SessionTabAttention`) when a tab is noticed
 *     leaving its conversation between steps.
 *
 * Who blocks follows the pool session check (#120): the coordinator and every
 * required researcher hold the loop; an optional researcher is only a warning,
 * because the wave barrier does not wait for it.
 */
import type { ChatInspection } from '../../shared/types/messages';
import { checkGeminiAccount } from '../orchestration/adapters/gemini';
import { decideConfirmation, reviewMessage, type ConfirmationInput, type ConfirmationReview } from './confirmationPolicy';
import { conversationIdentity, sameConversation } from './identity';
import type { SessionTabAttention } from './SessionTabPlan';
import { blockerFromUrl } from './sessionTabs';
import { SESSION_LABEL, type ChatTurn, type LoopProject, type LoopSessionKey } from './types';

export type AttentionKind =
  | 'signed_out'
  | 'captcha'
  | 'wrong_account'
  | 'wrong_conversation'
  /** Milestone 03: the provider asks the owner to confirm an operation (yes/no) before it goes on. */
  | 'provider_confirmation'
  /** Milestone 03: the provider's latest reply was stopped or cut off. */
  | 'interrupted';

export interface SessionAttention {
  kind: AttentionKind;
  /** Owner-facing; may name the page address the tab shows (local only, like every turn error). */
  message: string;
  /** provider_confirmation (#33): the parsed operation and its checks against the approved assignment. */
  review?: ConfirmationReview;
}

/** A browser-observed tab and address, held only until its focus is attempted. */
export interface AttentionTab {
  tabId: number;
  url: string;
}

/** Recognize attention on the bound conversation or a trusted verification redirect. */
export function canFocusHumanAttention(expectedUrl: string, observedUrl: string, kind: AttentionKind): boolean {
  if (kind !== 'captcha' && kind !== 'signed_out') return false;
  const binding = conversationIdentity(expectedUrl);
  if (!binding) return false;
  if (sameConversation(expectedUrl, observedUrl)) return true;
  if (blockerFromUrl(observedUrl) !== (kind === 'signed_out' ? 'login' : 'captcha')) return false;
  try {
    const observed = new URL(observedUrl);
    if (observed.username || observed.password) return false;
    return observed.origin === new URL(expectedUrl).origin
      || (kind === 'signed_out' && binding.platform === 'gemini' && observed.origin === 'https://accounts.google.com');
  } catch {
    return false;
  }
}

/** A session the loop holds for (stored on the project until the owner resumes and the check passes). */
export interface AttentionSession {
  session: LoopSessionKey;
  /** Researcher pools: the stable researcher ID. */
  researcherId?: string;
  kind: AttentionKind;
  /** provider_confirmation (#33): what was asked and how it compares with the assignment (shown to the owner). */
  review?: ConfirmationReview;
  /** captcha (#157): the session asked again soon after a completed check, so only the owner's Resume continues. */
  repeated?: true;
}

/** A check that comes back within this time of a completed one never continues by itself (as for agent tasks). */
export const CHALLENGE_REPEAT_WINDOW_MS = 10 * 60_000;

/** The key of a held session in `LoopProject.challengeClears`. */
export const attentionKey = (s: Pick<AttentionSession, 'session' | 'researcherId'>): string => s.researcherId ?? s.session;

/**
 * Whether the rest of the active wave can keep working on other sessions.
 * Researcher holds never open the required-delivery barrier.
 */
export function holdsOnlyItsSessions(p: Pick<LoopProject, 'phase' | 'attentionHold' | 'orchestration'>): boolean {
  const s = p.attentionHold?.sessions ?? [];
  return p.phase === 'researching' && s.length > 0 &&
    s.every((h) => h.session !== 'coordinator' && (h.kind === 'captcha' || !!p.orchestration));
}

/** A held session is rechecked through its explicit owner or challenge-resume path. */
export function sessionHeld(p: Pick<LoopProject, 'attentionHold'>, s: Pick<AttentionSession, 'session' | 'researcherId'>): boolean {
  return !!p.attentionHold?.sessions.some((h) => attentionKey(h) === attentionKey(s));
}

/** Marks a captcha hold that came back soon after a completed check. Other kinds are returned unchanged. */
export function markRepeated(s: AttentionSession, clears: Readonly<Record<string, number>> | undefined, now: number): AttentionSession {
  const cleared = clears?.[attentionKey(s)];
  return s.kind === 'captcha' && cleared !== undefined && now - cleared < CHALLENGE_REPEAT_WINDOW_MS ? { ...s, repeated: true } : s;
}

/**
 * What the page says about the session, or undefined when it is the
 * configured conversation, on the bound account, without a sign-in or CAPTCHA.
 * `label` names the session in the message.
 */
export function pageAttention(ins: Pick<ChatInspection, 'url' | 'blocker'>, expectedUrl: string, label: string, accountIndex?: number): SessionAttention | undefined {
  const account = checkGeminiAccount(ins.url, { url: expectedUrl, ...(accountIndex !== undefined && { accountIndex }) });
  if (account) return { kind: 'wrong_account', message: `${label}: ${account} Nothing is typed into it; open the conversation in the bound account yourself, then resume.` };
  if (!sameConversation(ins.url, expectedUrl)) {
    const byUrl = blockerFromUrl(ins.url);
    if (byUrl === 'login') return { kind: 'signed_out', message: `The ${label} tab shows a sign-in page instead of the configured conversation. Sign in yourself, then resume.` };
    if (byUrl === 'captcha') return { kind: 'captcha', message: `The ${label} tab shows a human-verification check instead of the configured conversation. Complete it yourself, then resume.` };
    // Same wording as before #66: the dashboard and tests rely on it.
    return { kind: 'wrong_conversation', message: `The ${label} tab now shows ${ins.url}, not the configured conversation ${expectedUrl}.` };
  }
  if (ins.blocker?.kind === 'login') return { kind: 'signed_out', message: ins.blocker.message };
  if (ins.blocker?.kind === 'captcha') return { kind: 'captcha', message: ins.blocker.message };
  return undefined;
}

/** The session tab state (#117) a running loop reacts to. Policy and load failures are not about the session itself. */
export function tabAttentionKind(a: SessionTabAttention): AttentionKind | undefined {
  switch (a) {
    case 'login':
      return 'signed_out';
    case 'captcha':
      return 'captcha';
    case 'unexpected_navigation':
      return 'wrong_conversation';
    default:
      return undefined;
  }
}

export const ATTENTION_TEXT: Record<AttentionKind, string> = {
  signed_out: 'is signed out',
  captcha: 'needs human verification (CAPTCHA)',
  wrong_account: 'is on another account',
  wrong_conversation: 'shows another page or conversation',
  provider_confirmation: 'asks for confirmation',
  interrupted: 'stopped its reply',
};

/** Why a loop shows a hold that keeps only its own sessions waiting (#157). */
export function sessionHoldReason(sessions: readonly AttentionSession[], othersWorking: boolean, details?: ReadonlyMap<string, string>): string {
  const causes = sessions.map((s) => {
    const who = s.researcherId ? `Researcher ${s.researcherId}` : SESSION_LABEL[s.session];
    const detail = details?.get(attentionKey(s));
    return `${who} ${ATTENTION_TEXT[s.kind]}${detail && s.kind !== 'captcha' ? `: ${detail}` : '.'}`;
  });
  return `${causes.join(' ')} Nothing is typed into ${sessions.length > 1 ? 'those conversations' : 'that conversation'}. ${othersWorking ? 'The other researchers keep working; the next wave waits for it.' : 'The other researchers are done; the wave waits for it.'} Resolve the issue in the assigned conversation, then resume.`;
}

/**
 * How a turn that hit the problem is blocked: identity problems are
 * conversation blocks, a sign-in or CAPTCHA needs the owner's sign-in, and a
 * provider confirmation or stopped reply needs the owner's decision.
 */
export const blockKindOf = (k: AttentionKind): NonNullable<ChatTurn['blockKind']> =>
  k === 'wrong_account' || k === 'wrong_conversation' ? 'conversation' : k === 'signed_out' || k === 'captcha' ? 'auth' : 'other';

/* ------------------------------------------------------------------ */
/* Provider confirmations and stopped replies (Milestone 03)            */
/* ------------------------------------------------------------------ */

/** Who the reply belongs to; the policy seam reads it (assignment, project policy) in later milestones. */
export interface ReplyHoldContext {
  /** Owner-facing name of the session ("Perplexity", "ChatGPT"). */
  label: string;
  session: LoopSessionKey;
  researcherId?: string;
  assignmentId?: string;
  /**
   * Provider confirmations (#33): the platform, the project's policy, the
   * approved assignment and its confirmation ledger. Absent (resume checks,
   * turns without an assignment): every confirmation holds.
   */
  confirmation?: Omit<ConfirmationInput, 'confirmation'>;
}

/**
 * What the engine does with a new, quiet reply that shows a provider
 * confirmation request or a stopped reply.
 *  - `proceed`: nothing to hold for; the reply is read as usual.
 *  - `hold`: the turn is held for the owner (#66 attention path): nothing is
 *    typed, the project waits in `awaiting_user`, and resume checks again.
 * A later owner policy (Perplexity, opt-in `auto_exact`) adds its own
 * variant here; until then every confirmation is held.
 */
export type ReplyHoldDecision =
  | { action: 'proceed' }
  | { action: 'hold'; attention: SessionAttention }
  /**
   * Perplexity, owner policy `auto_exact` only (#33): the request matches the
   * approved assignment exactly and was never answered: press `answer` once
   * (dispatch ledger first). `attention` is the hold to use if that fails.
   */
  | { action: 'confirm'; answer: string; review: ConfirmationReview; attention: SessionAttention };

/**
 * The single "hold for owner" decision for provider confirmations and
 * stopped replies (Milestone 03). Never answers a confirmation, never clicks
 * a suggestion; optional follow-up suggestions never hold.
 */
export function replyHold(ins: Pick<ChatInspection, 'confirmation' | 'interrupted' | 'generating' | 'research'>, ctx: ReplyHoldContext): ReplyHoldDecision {
  if (ctx.session !== 'coordinator' && ins.research?.state === 'plan') {
    return {
      action: 'hold',
      attention: { kind: 'provider_confirmation', message: '[PROVIDER_PLAN_APPROVAL] Review the research plan and start it yourself in the assigned conversation, then resume.' },
    };
  }
  if (ins.generating) return { action: 'proceed' };
  if (ins.confirmation) {
    const options = ins.confirmation.options.length ? ` (answers offered: ${ins.confirmation.options.join(' / ')})` : '';
    const text = ins.confirmation.text.length > 300 ? `${ins.confirmation.text.slice(0, 300)}…` : ins.confirmation.text;
    if (ctx.confirmation) {
      // Milestone 03 (#33): parsed and compared with the approved assignment; answered only under auto_exact, exactly once.
      const d = decideConfirmation({ ...ctx.confirmation, confirmation: ins.confirmation });
      const attention: SessionAttention = { kind: 'provider_confirmation', message: reviewMessage(ctx.label, d.review, ins.confirmation.text, ins.confirmation.options), review: d.review };
      return d.action === 'answer' ? { action: 'confirm', answer: d.answer, review: d.review, attention } : { action: 'hold', attention };
    }
    return {
      action: 'hold',
      attention: {
        kind: 'provider_confirmation',
        message: `${ctx.label} asks for confirmation before it goes on${options}: "${text}". The reply is not read as finished and nothing is answered automatically; review the request in the conversation and answer it yourself, or decline it, then resume.`,
      },
    };
  }
  if (ins.interrupted) {
    return {
      action: 'hold',
      attention: {
        kind: 'interrupted',
        message: `${ctx.label}'s latest reply was stopped before it finished ("${ins.interrupted.slice(0, 120)}"). It is not read as finished; regenerate or continue it yourself in the conversation, or retry, then resume.`,
      },
    };
  }
  return { action: 'proceed' };
}

/** Adds `s` to the held sessions (one entry per session; the latest kind wins). */
export function holdSession(list: readonly AttentionSession[] | undefined, s: AttentionSession): AttentionSession[] {
  const same = (x: AttentionSession) => x.session === s.session && x.researcherId === s.researcherId;
  return [...(list ?? []).filter((x) => !same(x)), s];
}

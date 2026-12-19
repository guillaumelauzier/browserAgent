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
import { sameConversation } from './identity';
import type { SessionTabAttention } from './SessionTabPlan';
import { blockerFromUrl } from './sessionTabs';
import type { ChatTurn, LoopSessionKey } from './types';

export type AttentionKind = 'signed_out' | 'captcha' | 'wrong_account' | 'wrong_conversation';

export interface SessionAttention {
  kind: AttentionKind;
  /** Owner-facing; may name the page address the tab shows (local only, like every turn error). */
  message: string;
}

/** A session the loop holds for (stored on the project until the owner resumes and the check passes). */
export interface AttentionSession {
  session: LoopSessionKey;
  /** Researcher pools: the stable researcher ID. */
  researcherId?: string;
  kind: AttentionKind;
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
};

/** How a turn that hit the problem is blocked: identity problems are conversation blocks, the rest need a sign-in. */
export const blockKindOf = (k: AttentionKind): NonNullable<ChatTurn['blockKind']> => (k === 'wrong_account' || k === 'wrong_conversation' ? 'conversation' : 'auth');

/** Adds `s` to the held sessions (one entry per session; the latest kind wins). */
export function holdSession(list: readonly AttentionSession[] | undefined, s: AttentionSession): AttentionSession[] {
  const same = (x: AttentionSession) => x.session === s.session && x.researcherId === s.researcherId;
  return [...(list ?? []).filter((x) => !same(x)), s];
}

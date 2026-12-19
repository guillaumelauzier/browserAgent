/**
 * Gemini adapter for researcher sessions (#34).
 *
 * Verifies the Google account index (/u/N) the researcher is bound to and the
 * conversation, the composer and completion; reports deep-research plan,
 * progress and completion; detects sign-in, CAPTCHA, errors and usage limits.
 *
 * A deep-research plan waits for the owner: approving it ("Start research")
 * starts work on the owner's account and quota, so it is a sensitive action
 * the extension never performs. Drive publishing is a separate capability
 * learned from evidence (researcher.ts), never assumed from the session.
 */
import type { ChatInspection } from '../../../shared/types/messages';
import { conversationIdentity } from '../../loop/identity';
import { classifyPage } from './common';
import { researcherInstructions } from './researcher';
import type { AdapterState, Classification, ConversationExpectation, ProviderAdapter, ReplyWatch, SensitiveAction } from './types';

const GEMINI_HOST = 'gemini.google.com';

/**
 * The Google account index a Gemini URL is signed in with: N for /u/N/…, 0
 * for an address without one, undefined for a non-Gemini or unreadable URL.
 */
export function geminiAccountIndex(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== GEMINI_HOST) return undefined;
  const m = u.pathname.match(/^\/u\/(\d{1,2})(?:\/|$)/);
  return m ? Number(m[1]) : 0;
}

/**
 * Account mismatch: the configured URL disagrees with the researcher's bound
 * account, or the page is on another account index than the configured one
 * (Google redirects to /u/N when the signed-in accounts change).
 */
export function checkGeminiAccount(pageUrl: string, expected: ConversationExpectation): string | undefined {
  const configured = geminiAccountIndex(expected.url);
  if (configured === undefined) return undefined;
  if (expected.accountIndex !== undefined && expected.accountIndex !== configured) {
    return `The configured conversation is on Google account ${configured}, but this researcher is bound to account ${expected.accountIndex}. Fix the registry entry.`;
  }
  const page = geminiAccountIndex(pageUrl);
  if (page !== undefined && page !== configured && conversationIdentity(pageUrl)?.platform === 'gemini') {
    return `The page is signed in to Google account ${page}, not account ${configured} that this researcher is bound to.`;
  }
  return undefined;
}

/** Actions the Gemini adapter never performs automatically. */
export const GEMINI_SENSITIVE_ACTIONS: readonly SensitiveAction[] = ['approve_research_plan', 'switch_account', 'sign_in', 'solve_captcha', 'upgrade_plan', 'confirm_provider_operation', 'click_suggestion'];

/** Always false: plan approval, account switching and the like belong to the owner. */
export function mayPerformAutomatically(action: SensitiveAction): boolean {
  return !GEMINI_SENSITIVE_ACTIONS.includes(action);
}

export const geminiAdapter: ProviderAdapter = {
  provider: 'gemini',
  classify(ins: ChatInspection, expected: ConversationExpectation, watch?: ReplyWatch): Classification {
    const manual = (s: AdapterState) => geminiAdapter.manualInstructions(s);
    return classifyPage('gemini', ins, expected, manual, watch, {
      identity: (page, exp) => {
        const problem = checkGeminiAccount(page.url, exp);
        return problem ? { state: 'account_mismatch', evidence: problem, manualFallback: manual('account_mismatch') } : undefined;
      },
    });
  },
  manualInstructions(state: AdapterState): string {
    switch (state) {
      case 'account_mismatch':
        return 'Gemini is open on a different Google account than the one this researcher is bound to. Open the conversation in the bound account yourself (or correct the binding in the registry), then resume. The extension never switches accounts.';
      case 'plan_awaiting_approval':
        return 'Gemini proposed a deep-research plan. Review it in the conversation and, if it fits the assignment, click "Start research" yourself (or edit the plan). The extension never approves a plan; it resumes watching once research is running.';
      default:
        return researcherInstructions('gemini', state);
    }
  },
};

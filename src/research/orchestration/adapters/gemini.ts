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
 *
 * Milestone 03: the reply is read from the message body only (profiles.ts),
 * a stopped reply or a confirmation request is held for the owner, suggestion
 * chips are never clicked, Gemini extensions ("@Google Drive") are the
 * researcher's own business and never operated by the extension, and the
 * model and tool labels are evidence: a drift warns and never blocks. A file
 * Gemini creates outside the assignment's folder is caught by the independent
 * delivery check (deliveryReceipt.ts), not here.
 */
import type { ChatInspection } from '../../../shared/types/messages';
import { conversationIdentity } from '../../loop/identity';
import { driftWarning, labelDrift, pageLabels, type PageLabels } from '../../loop/labelDrift';
import { classifyPage } from './common';
import { researcherInstructions } from './researcher';
import type { AdapterState, Classification, ConversationExpectation, ProviderAdapter, ReplyWatch, SensitiveAction } from './types';

const GEMINI_HOST = 'gemini.google.com';

/**
 * What a Gemini researcher page must show. `model` and `mode` are the
 * optional labels configured for this researcher (owner decision
 * 2026-12-19): a different label shown on the page is recorded as evidence
 * with a warning and never blocks; the extension never changes the picker.
 */
export interface GeminiExpectation extends ConversationExpectation, PageLabels {}

/**
 * Evidence about the model picker and the selected tool, and a warning when
 * either differs from the configured label. Labels are cleaned, bounded,
 * untrusted page text; the conversation title is never put in evidence.
 */
export function geminiLabelEvidence(ins: Pick<ChatInspection, 'modelLabel' | 'modeLabel'>, expected: PageLabels = {}): string {
  const shown = pageLabels(ins);
  const parts: string[] = [];
  if (shown.model) parts.push(`Model shown: "${shown.model}".`);
  if (shown.mode) parts.push(`Tool shown: "${shown.mode}".`);
  for (const d of labelDrift(shown, expected, 'configured')) parts.push(`Warning: ${driftWarning('Gemini', d)}`);
  return parts.join(' ');
}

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
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== GEMINI_HOST || u.port || u.username || u.password) return undefined;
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
  if (page !== undefined && page !== configured && (conversationIdentity(pageUrl)?.platform === 'gemini' ||
      /^\/(?:u\/\d{1,2}\/)?(?:app|gem)\/?$/.test(new URL(pageUrl).pathname))) {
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
    const c = classifyPage('gemini', ins, expected, manual, watch, {
      identity: (page, exp) => {
        const problem = checkGeminiAccount(page.url, exp);
        return problem ? { state: 'account_mismatch', evidence: problem, manualFallback: manual('account_mismatch') } : undefined;
      },
    });
    // A finished reply carries the model and tool it was written with (evidence; drift warns, never blocks).
    if (c.state !== 'complete') return c;
    const { model, mode } = expected as GeminiExpectation;
    const labels = geminiLabelEvidence(ins, { ...(model && { model }), ...(mode && { mode }) });
    return labels ? { ...c, evidence: `${c.evidence} ${labels}` } : c;
  },
  manualInstructions(state: AdapterState): string {
    switch (state) {
      case 'account_mismatch':
        return 'Gemini is open on a different Google account than the one this researcher is bound to. Open the conversation in the bound account yourself (or correct the binding in the registry), then resume. The extension never switches accounts.';
      case 'interrupted':
        return 'Gemini\'s latest reply was stopped before it finished ("You stopped this response"). Regenerate it or ask Gemini to continue, yourself, in the conversation, or retry the assignment, then resume. A stopped reply is never read as finished, and the extension never picks one of Gemini\'s other drafts.';
      case 'plan_awaiting_approval':
        return 'Gemini proposed a deep-research plan. Review it in the conversation and, if it fits the assignment, click "Start research" yourself (or edit the plan). The extension never approves a plan; it resumes watching once research is running.';
      default:
        return researcherInstructions('gemini', state);
    }
  },
};

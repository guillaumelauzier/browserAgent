/**
 * Automatic coordinator replacement after one owner approval (#31, owner
 * decision 2026-12-19): pure decisions for `LoopRollover`'s automatic steps.
 * Nothing here touches a page; the flow (coordinatorRollover.ts) reads pages
 * through the ChatDriver and records every step on the rollover intent.
 */
import type { ChatInspection } from '../../shared/types/messages';
import type { ActionError } from '../../shared/types/results';
import { AUTO_INACTIVE, TERMINAL_ROLLOVER, type AutoRolloverRecord, type AutoRolloverStep, type RolloverIntent } from '../orchestration/rollover';
import { conversationIdentity, E2E_ORIGIN } from './identity';

const E2E = import.meta.env.MODE === 'e2e';
/** The e2e mock chat pages (tests/e2e/mockChat.mjs). Never used in a production build. */
const E2E_NEW_CHAT = `${E2E_ORIGIN}/mock-chat/chatgpt/new`;

/** Timing of the automatic flow. The reply deadline bounds both the address capture and the confirmation. */
export interface AutoRolloverTiming {
  /** How soon to look at the page again while waiting. */
  pollMs: number;
  /** From the send: how long ChatGPT has to give the chat an address and the coordinator to confirm. */
  replyTimeoutMs: number;
  /** How long a reply must stay unchanged before it is read (adapter completion rule). */
  quietMs: number;
}

export const DEFAULT_AUTO_TIMING: AutoRolloverTiming = { pollMs: 3_000, replyTimeoutMs: 5 * 60_000, quietMs: 4_000 };

/** At most two typing attempts: the second only when the first was definitively not sent. */
export const MAX_AUTO_SEND_ATTEMPTS = 2;

/**
 * The ChatGPT new-chat page on the same origin as the coordinator being
 * replaced, or undefined when that coordinator is not a ChatGPT conversation.
 * A conversation inside a custom GPT or a project still opens the plain new
 * chat of that origin.
 */
export function newChatUrlFor(coordinatorUrl: string): string | undefined {
  const id = conversationIdentity(coordinatorUrl);
  if (!id || id.platform !== 'chatgpt') return undefined;
  const origin = new URL(coordinatorUrl.trim()).origin;
  if (E2E && origin === E2E_ORIGIN) return E2E_NEW_CHAT;
  return `${origin}/`;
}

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

const path = (u: URL) => u.pathname.replace(/\/+$/, '') || '/';

/** Whether the page is the new-chat page that was opened (same origin and path; not a conversation yet). */
export function isNewChatPage(pageUrl: string, newChatUrl: string): boolean {
  const a = parse(pageUrl);
  const b = parse(newChatUrl);
  return !!a && !!b && a.origin === b.origin && path(a) === path(b) && !conversationIdentity(pageUrl);
}

export type NewChatCheck = { ok: true } | { ok: false; reason: string };

/**
 * The session check before anything is typed into the new chat: the page is
 * the opened new-chat page (a sign-in redirect is not), no sign-in, CAPTCHA,
 * error or usage-limit notice, a message box, and an empty chat. The ChatGPT
 * account cannot be read from the page, so the owner's signed-in tab is used
 * as it is; another account is not detectable here. `draftAllowed`: the
 * message box may hold the extension's own partial text from a first attempt
 * that was definitively not sent (typing replaces it).
 */
export function checkNewChatPage(ins: Pick<ChatInspection, 'url' | 'blocker' | 'composer' | 'generating' | 'userCount' | 'assistantCount' | 'readDiagnostic'>, newChatUrl: string, draftAllowed = false): NewChatCheck {
  if (ins.blocker?.kind === 'captcha') return { ok: false, reason: 'ChatGPT asks for a human-verification check. The extension never solves it.' };
  if (ins.blocker?.kind === 'login') return { ok: false, reason: 'ChatGPT is not signed in in this browser profile.' };
  if (!isNewChatPage(ins.url, newChatUrl)) {
    const page = parse(ins.url);
    const want = parse(newChatUrl);
    if (!page || !want || page.origin !== want.origin) return { ok: false, reason: 'The new-chat page went to another site (for example a sign-in page).' };
    if (conversationIdentity(ins.url)) return { ok: false, reason: 'The page opened an existing conversation instead of a new chat.' };
    return { ok: false, reason: 'The page is not the ChatGPT new-chat page.' };
  }
  if (ins.blocker) return { ok: false, reason: `ChatGPT shows a notice: ${ins.blocker.message.slice(0, 200)}` };
  if (!ins.composer.found) return { ok: false, reason: 'The ChatGPT message box was not found (not signed in, a dialog covers it, or the page changed).' };
  if (ins.generating || ins.userCount > 0 || ins.assistantCount > 0 || (ins.readDiagnostic?.conversationTurns ?? 0) > 0 || ins.readDiagnostic?.semanticState === 'ambiguous') {
    return { ok: false, reason: 'The new chat is not empty or its transcript could not be verified. Open a verified empty chat.' };
  }
  if (ins.composer.length > 0 && !draftAllowed) return { ok: false, reason: 'The message box already holds text; nothing is typed over a draft.' };
  return { ok: true };
}

/**
 * Whether a failed submit definitively sent nothing: the composer did not
 * hold the exact text, or Send was missing or disabled (nothing was clicked).
 * Anything else may have gone out and is never retyped.
 */
export function definitelyNotSent(e: Pick<ActionError, 'code'>): boolean {
  return e.code === 'INVALID_STATE' || e.code === 'TARGET_NOT_FOUND' || e.code === 'TARGET_NOT_INTERACTABLE';
}

/**
 * Why the owner's approval cannot be recorded, or undefined. The approval
 * names the rollover the owner saw (none yet: a new one is started for it),
 * so a stale click never approves another rollover, and one rollover is
 * approved at most once.
 */
export function autoApprovalProblem(current: Pick<RolloverIntent, 'id' | 'state' | 'auto'> | undefined, bind: { rolloverId?: string }): string | undefined {
  if (!current) return bind.rolloverId ? 'That rollover has ended. Approve again for a new one.' : undefined;
  if (bind.rolloverId !== current.id) return 'The rollover changed since you looked. Reload the card and approve again.';
  if (current.auto) return 'Automatic replacement was already approved once for this rollover; an approval is never reused.';
  if (current.state !== 'requested') return 'This rollover is past its first step. Continue it by hand, or cancel it.';
  return undefined;
}

/** Whether the automatic flow still has work to do for this intent. */
export function autoActive(i: Pick<RolloverIntent, 'auto'> | undefined): boolean {
  return !!i?.auto && !AUTO_INACTIVE.includes(i.auto.step);
}

/** Steps during which the owner's manual capture and confirmation are refused: the extension is acting on the page. */
const AUTO_BUSY: readonly AutoRolloverStep[] = ['approved', 'opening', 'opened', 'checked', 'sending', 'sent'];

/** Why a manual step is refused now, or undefined. */
export function manualStepProblem(i: Pick<RolloverIntent, 'auto'>): string | undefined {
  return i.auto && AUTO_BUSY.includes(i.auto.step) ? 'Automatic replacement is running for this rollover. Wait for it, or cancel the rollover.' : undefined;
}

export const AUTO_STEP_LABEL: Record<AutoRolloverStep, string> = {
  approved: 'approved: starting',
  opening: 'opening a new ChatGPT chat',
  opened: 'checking the new chat',
  checked: 'sending the handoff',
  sending: 'sending the handoff',
  sent: 'waiting for the new chat address',
  unclear: 'on hold: the send could not be confirmed',
  captured: 'waiting for the confirmation',
  held: 'on hold for you',
  done: 'finished',
};

/** What the side panel shows of the automatic flow. Never a URL, a tab or the prompt. */
export interface AutoRolloverSummary {
  step: AutoRolloverStep;
  label: string;
  approvedAt: number;
  sendAttempts: number;
  /** Why it stopped or is on hold. */
  stopped?: string;
}

export function autoSummary(a: AutoRolloverRecord): AutoRolloverSummary {
  return { step: a.step, label: AUTO_STEP_LABEL[a.step], approvedAt: a.approval.at, sendAttempts: a.sendAttempts, ...(a.stopped && { stopped: a.stopped }) };
}

/** Whether a finished intent still has an automatic record to close. */
export function autoToClose(i: Pick<RolloverIntent, 'auto' | 'state'>): boolean {
  return autoActive(i) && TERMINAL_ROLLOVER.includes(i.state);
}

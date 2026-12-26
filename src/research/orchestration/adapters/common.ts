/**
 * Shared adapter logic (#32–#34): page classification, quota cooldowns,
 * completion detection and the submit decision. Pure functions over
 * ChatInspection; provider files add their own identity and status checks.
 */
import type { ChatInspection, ChatPlatformId } from '../../../shared/types/messages';
import { mayTypeWithoutConfirmation, intentProblem, promptFingerprint } from '../../loop/dispatch';
import { conversationIdentity, sameConversation } from '../../loop/identity';
import { blockerFromUrl } from '../../loop/sessionTabs';
import { findErrorNotice, isDraftLengthNotice, MAX_INSPECTED_REPLY_CHARS, QUOTA_RE } from './notices';
import type { AdapterState, Classification, ConversationExpectation, ReplyWatch, SubmitDecision, SubmitTurn } from './types';

export const DEFAULT_REPLY_QUIET_MS = 4_000;
/** Longest cooldown taken from page text; anything longer is capped (the owner can resume earlier). */
export const MAX_COOLDOWN_MS = 7 * 24 * 3_600_000;
/** Replies longer than this are never read as a quota or context notice (they are research). */
export const MAX_NOTICE_REPLY_CHARS = 400;

const PLATFORM_NAME: Record<ChatPlatformId, string> = { chatgpt: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
export const platformName = (p: ChatPlatformId) => PLATFORM_NAME[p];

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…` : s);

/* ------------------------------------------------------------------ */
/* Quota                                                               */
/* ------------------------------------------------------------------ */

const UNIT_MS: [RegExp, number][] = [
  [/^(?:d|days?|jours?|tagen?|días?|dias?)$/iu, 86_400_000],
  [/^(?:h|hrs?|hours?|heures?|std|stunden?|horas?)$/iu, 3_600_000],
  [/^(?:m|mins?|minutes?|minuten?|minutos?)$/iu, 60_000],
  [/^(?:s|secs?|seconds?|secondes?|sek|sekunden?|segundos?)$/iu, 1_000],
];
const UNIT = '(?:days?|d|jours?|tagen?|días?|dias?|hours?|hrs?|h|heures?|std|stunden?|horas?|minutes?|mins?|m|minuten?|minutos?|seconds?|secs?|s|secondes?|sek|sekunden?|segundos?)';
const DURATION_RE = new RegExp(
  `(?<![\\p{L}])(?:in|after|dans|nach|en|dentro de|después de)\\s+(?:about\\s+|approximately\\s+|around\\s+|~\\s*|environ\\s+|etwa\\s+|ungefähr\\s+|unos\\s+|unas\\s+|aproximadamente\\s+)?((?:\\d{1,4}\\s*${UNIT}(?![\\p{L}])\\.?(?:\\s*(?:,|and|et|und|y)\\s*|\\s+)?)+)`,
  'iu',
);

/** The wait a quota notice names ("try again in 2 hours 30 minutes"), capped, or undefined. */
export function parseCooldownMs(text: string): number | undefined {
  const m = text.match(DURATION_RE);
  if (!m?.[1]) return undefined;
  let total = 0;
  for (const part of m[1].matchAll(/(\d{1,4})\s*([\p{L}]+)/giu)) {
    const unit = UNIT_MS.find(([re]) => re.test(part[2]!));
    if (unit) total += Number(part[1]) * unit[1];
  }
  return total > 0 ? Math.min(total, MAX_COOLDOWN_MS) : undefined;
}

/**
 * A usage-limit notice on the page: the blocker banner, or a short new reply
 * that is itself the notice. Long replies are research and never count, nor
 * does a reply that is still streaming (its first words may be the start of
 * research about limits) or deep-research content.
 */
export function detectQuota(ins: ChatInspection, newReply = false): { evidence: string; retryAfterMs?: number } | undefined {
  const b = ins.blocker;
  const sources: string[] = [];
  if (b && (b.kind === 'rate_limit' || b.kind === 'error')) sources.push(b.message);
  const reply = ins.lastAssistantText.trim();
  if (newReply && replyMayBeNotice(ins) && reply && reply.length <= MAX_NOTICE_REPLY_CHARS) sources.push(reply);
  for (const text of sources) {
    if (isDraftLengthNotice(text)) continue;
    if (!(b?.kind === 'rate_limit' && text === b.message) && !QUOTA_RE.test(text)) continue;
    const retryAfterMs = parseCooldownMs(text);
    return { evidence: `Usage limit notice: ${short(text)}`, ...(retryAfterMs !== undefined && { retryAfterMs }) };
  }
  return undefined;
}

/**
 * Whether the last reply may be read as a site notice at all: not while it is
 * still streaming and not while a deep-research plan or run is shown (the
 * reply is then the plan or the research itself).
 */
export function replyMayBeNotice(ins: Pick<ChatInspection, 'generating' | 'research'>): boolean {
  return !ins.generating && (!ins.research || ins.research.state === 'done');
}

/* ------------------------------------------------------------------ */
/* Classification                                                      */
/* ------------------------------------------------------------------ */

export interface ClassifyHooks {
  /** Provider identity checks before the conversation check (Gemini account index). */
  identity?: (ins: ChatInspection, expected: ConversationExpectation) => Classification | undefined;
  /** Provider notices checked before quota and errors (ChatGPT context exhaustion). */
  notice?: (ins: ChatInspection, newReply: boolean) => Classification | undefined;
}

const newReplyOf = (ins: ChatInspection, watch?: ReplyWatch) => !!watch && ins.assistantCount > watch.baseline.assistantCount;

/**
 * The provider-independent state of a page. Order matters: anything that
 * needs the owner (CAPTCHA, sign-in, another account or conversation, quota,
 * a plan to approve) wins over streaming and completion.
 */
export function classifyPage(
  provider: ChatPlatformId,
  ins: ChatInspection,
  expected: ConversationExpectation,
  manual: (s: AdapterState) => string,
  watch?: ReplyWatch,
  hooks: ClassifyHooks = {},
): Classification {
  const stop = (state: AdapterState, evidence: string, extra: Partial<Classification> = {}): Classification => ({ state, evidence, manualFallback: manual(state), ...extra });
  const name = platformName(provider);

  if (ins.blocker?.kind === 'captcha') return stop('captcha', ins.blocker.message);
  if (ins.blocker?.kind === 'login') return stop('login_required', ins.blocker.message);

  const exp = conversationIdentity(expected.url);
  if (!exp || exp.platform !== provider) return stop('wrong_conversation', `The configured address is not an existing ${name} conversation.`);
  const idHook = hooks.identity?.(ins, expected);
  if (idHook) return idHook;
  if (!sameConversation(ins.url, expected.url)) {
    // A sign-in or challenge page the content side did not recognise is still recognised by its address.
    const byUrl = blockerFromUrl(ins.url);
    if (byUrl === 'login') return stop('login_required', `${name} shows a sign-in page instead of the conversation.`);
    if (byUrl === 'captcha') return stop('captcha', `${name} shows a human-verification page instead of the conversation.`);
    return stop('wrong_conversation', ins.url ? `The page shows a different ${name} page or conversation than the one this session is bound to.` : 'The page address could not be read.');
  }

  const newReply = newReplyOf(ins, watch) && replyMayBeNotice(ins);
  const notice = hooks.notice?.(ins, newReply);
  if (notice) return notice;
  const quota = detectQuota(ins, newReply);
  if (quota) return stop('quota_limited', quota.evidence, quota.retryAfterMs !== undefined ? { retryAfterMs: quota.retryAfterMs } : {});
  if (ins.blocker?.kind === 'error' || ins.blocker?.kind === 'rate_limit') return stop('error', `${name} shows an error: ${short(ins.blocker.message)}`);
  // A failed generation rendered as the reply itself ("Something went wrong. Regenerate").
  const failed = newReply && ins.lastAssistantText.trim().length <= MAX_NOTICE_REPLY_CHARS ? findErrorNotice(ins.lastAssistantText) : undefined;
  if (failed) return stop('error', `${name} replied with an error notice: "${failed}"`);

  if (ins.research?.state === 'plan') return stop('plan_awaiting_approval', `${name} shows a research plan waiting for approval: ${short(ins.research.text)}`);
  // Milestone 03: a provider question or a stopped reply needs the owner; neither is ever a finished reply.
  if (ins.confirmation && !ins.generating) return stop('confirmation_requested', `${name} asks for confirmation before it goes on: ${short(ins.confirmation.text)}${ins.confirmation.options.length ? ` (answers offered: ${ins.confirmation.options.join(' / ')})` : ''}`, { confirmation: ins.confirmation });
  if (ins.interrupted && !ins.generating && watch && newReplyOf(ins, watch)) return stop('interrupted', `${name}'s latest reply was stopped: "${short(ins.interrupted, 120)}"`);
  if (ins.research?.state === 'running') return { state: 'research_in_progress', evidence: `${name} is researching${ins.research.text ? `: ${short(ins.research.text)}` : '.'}` };

  if (!ins.composer.found && !ins.generating) return stop('unknown', `The ${name} message box was not found; the site may have changed or a dialog covers it.`);
  if (ins.generating) return { state: 'generating', evidence: `${name} is writing a reply.` };
  if (watch) return completion(ins, watch, name);
  return { state: 'ready', evidence: `The ${name} conversation is open and the message box is ready.` };
}

/**
 * Start of the quiet window a page reports: the time of its last DOM change,
 * `now − quietMs`. The content side measures `quietMs` with a MutationObserver
 * installed before it is first read, so it never claims a quiet period it did
 * not observe. A missing or negative value counts as "changed just now".
 */
export function quietSince(now: number, quietMs: number | undefined): number {
  return now - (typeof quietMs === 'number' && Number.isFinite(quietMs) && quietMs > 0 ? quietMs : 0);
}

/**
 * Completion: nothing generating, more replies than before the turn, and the
 * same reply text on two polls at least `quietMs` apart while the page itself
 * was quiet. The window may start at the page's last change (`quietSince`).
 * Mirrors the M7 engine's rule (ResearchLoopEngine.pollTurn).
 */
export function completion(ins: ChatInspection, watch: ReplyWatch, name = 'The assistant'): Classification {
  const quietMs = watch.quietMs ?? DEFAULT_REPLY_QUIET_MS;
  const text = ins.lastAssistantText;
  const hasReply = ins.assistantCount > watch.baseline.assistantCount && text.trim().length > 0;
  if (!hasReply || ins.generating) {
    const poll = watch.poll?.hash === 'waiting' ? watch.poll : { hash: 'waiting', since: watch.now, length: 0 };
    return { state: ins.generating ? 'generating' : 'awaiting_reply', evidence: ins.generating ? `${name} is writing a reply.` : `No new reply from ${name} yet.`, poll };
  }
  // The content side returns at most MAX_INSPECTED_REPLY_CHARS: a reply that long was cut and is never read as finished.
  if (text.length >= MAX_INSPECTED_REPLY_CHARS) {
    return { state: 'unknown', evidence: `${name}'s reply is too long to read in full (${text.length} characters or more); it was not read.`, manualFallback: 'The reply is too long for the extension to read in full. Copy what you need from the conversation by hand.' };
  }
  const hash = promptFingerprint(text);
  // The page has not changed for `ins.quietMs`, so this text has been there at least that long (#174).
  // Only for the first text seen or the same text: a text that changed since the last poll starts now.
  const pageSince = quietSince(watch.now, ins.quietMs);
  const firstText = !watch.poll || watch.poll.hash === 'waiting';
  const poll = watch.poll?.hash === hash ? { ...watch.poll, since: Math.min(watch.poll.since, pageSince) } : { hash, since: firstText ? pageSince : watch.now, length: text.length };
  if (watch.now - poll.since >= quietMs && ins.quietMs >= Math.min(quietMs, 2_000)) {
    const n = ins.suggestions?.length ?? 0;
    const extra = n ? ` ${n} optional follow-up suggestion${n === 1 ? '' : 's'} (not acted on).` : '';
    return { state: 'complete', evidence: `${name} finished its reply (${text.length} characters).${extra}`, reply: text, poll, ...(n && { suggestions: n }) };
  }
  return { state: 'generating', evidence: `${name}'s reply is settling (${text.length} characters).`, poll };
}

/* ------------------------------------------------------------------ */
/* Submit decision                                                     */
/* ------------------------------------------------------------------ */

/**
 * Whether a recorded turn may be typed into the page now. Refuses another
 * conversation or a changed prompt; after any sign the turn may already have
 * gone out (ledger, #39) it only reconciles by looking for the turn's marker,
 * never retypes; waits on streaming, research and quota; hands every
 * owner-only state to the owner; never overwrites a draft in the composer.
 */
export function decideSubmit(turn: SubmitTurn, ins: ChatInspection, expected: ConversationExpectation, c: Classification): SubmitDecision {
  const problem = intentProblem(turn, expected.url);
  if (problem) return { action: 'refuse', reason: problem };
  if (!sameConversation(ins.url, turn.url)) {
    // Another account (or a sign-in page) needs the owner; any other page is simply never typed into.
    if (c.state === 'account_mismatch' || c.state === 'login_required' || c.state === 'captcha') return { action: 'manual', reason: c.evidence, instructions: c.manualFallback ?? c.evidence };
    return { action: 'refuse', reason: 'The page is not the conversation this message was prepared for; nothing is typed.' };
  }
  if (!mayTypeWithoutConfirmation(turn)) {
    const found = !!turn.marker && ins.markers.includes(turn.marker);
    return {
      action: 'reconcile',
      found,
      reason: found
        ? 'The message was found in the conversation: it was sent. Record it as sent; do not type it again.'
        : turn.marker
          ? 'The message may already have been sent and its marker is not visible yet. Check the conversation before sending again.'
          : 'The message may already have been sent and has no marker to look for. Ask the owner whether it went out.',
    };
  }
  const manualOf = (reason: string): SubmitDecision => ({ action: 'manual', reason, instructions: c.manualFallback ?? reason });
  switch (c.state) {
    case 'ready':
    case 'complete':
      break;
    case 'generating':
    case 'awaiting_reply':
    case 'research_in_progress':
      return { action: 'wait', reason: c.evidence };
    case 'quota_limited':
      return { action: 'wait', reason: c.evidence, ...(c.retryAfterMs !== undefined && { retryAfterMs: c.retryAfterMs }) };
    case 'wrong_conversation':
      return { action: 'refuse', reason: c.evidence };
    default:
      return manualOf(c.evidence);
  }
  if (!ins.composer.found) return manualOf('The message box was not found.');
  if (ins.composer.length > 0) return manualOf('The message box already holds unsent text; it is not overwritten. Clear or send it yourself, then resume.');
  return { action: 'type' };
}

/**
 * Durable dispatch ledger for chat turns (issue #39).
 *
 * The engine already writes a turn down before typing it (write-ahead
 * `submitting`) and checks the conversation for the turn's marker after a
 * crash. This module adds what that record lacked to make every send
 * accountable and replay-proof:
 *
 *  - a fingerprint of the exact prompt, fixed when the intent is recorded:
 *    the text typed must be the text that was approved and recorded;
 *  - the conversation's identity, fixed with it: a turn is never typed into a
 *    conversation other than the one it was prepared for (for example after
 *    the configuration changed while it waited);
 *  - an acknowledgment saying how the send was confirmed;
 *  - an attempt log, so every typing attempt, unclear click and reconciliation
 *    can be audited after the fact.
 *
 * Pure functions: the engine persists the turn after each call.
 */
import { conversationIdentity } from './identity';
import type { ChatInspection } from '../../shared/types/messages';
import type { ChatTurn, DispatchAttempt, DispatchAckVia } from './types';

export const MAX_ATTEMPT_LOG = 30;

function fnv1a(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * Fingerprint of a prompt: two independent 32-bit FNV-1a hashes plus the
 * length. Not a security hash; it detects accidental or unrecorded changes to
 * the text between the intent and the send. Whitespace is significant: the
 * text is typed verbatim.
 */
export function promptFingerprint(text: string): string {
  return `v1:${text.length}:${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x01000193 ^ text.length)}`;
}

/** The displayed history can reflow paragraphs and add zero-width editor artifacts. */
export function normalizePostedText(text: string): string {
  return text.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

/** Full-message proof for local comparison; never expose the complete message in diagnostics. */
export function postedFingerprint(text: string): string {
  return promptFingerprint(normalizePostedText(text));
}

/** Older saved attempts have no independent evidence of the preceding bubble. */
export function previousUserMatches(baseline: ChatTurn['baseline'], ins: Pick<ChatInspection, 'previousUserFingerprint'>): boolean {
  return baseline?.lastUserFingerprint === undefined || baseline.lastUserFingerprint === ins.previousUserFingerprint;
}

/** `platform:key` of the conversation a URL identifies, or undefined. */
export function conversationKey(url: string | undefined): string | undefined {
  const id = conversationIdentity(url);
  return id ? `${id.platform}:${id.key}` : undefined;
}

/** Fixes the turn's fingerprint and conversation at creation (the intent). */
export function sealIntent(turn: ChatTurn): ChatTurn {
  turn.fingerprint = promptFingerprint(turn.text);
  const key = conversationKey(turn.url);
  if (key) turn.conversationKey = key;
  return turn;
}

/**
 * Why the turn must not be typed now, or undefined when it may be. Checked
 * immediately before the write-ahead. A turn without a fingerprint was
 * recorded by an older version and is sealed on first use instead.
 */
export function intentProblem(turn: Pick<ChatTurn, 'text' | 'fingerprint' | 'conversationKey' | 'url'>, configuredUrl: string | undefined): string | undefined {
  if (turn.fingerprint && turn.fingerprint !== promptFingerprint(turn.text)) {
    return 'The prepared message changed after it was recorded, so it was not sent. Prepare it again.';
  }
  const expected = turn.conversationKey ?? conversationKey(turn.url);
  const now = conversationKey(configuredUrl);
  if (!expected || !now || expected !== now) {
    return 'The configured conversation changed after this message was prepared, so it was not sent to either conversation. Check the configuration, then retry.';
  }
  return undefined;
}

export function recordAttempt(turn: ChatTurn, outcome: DispatchAttempt['outcome'], at: number, note?: string): void {
  const log = (turn.attemptLog ??= []);
  log.push({ at, outcome, ...(note && { note: note.slice(0, 300) }) });
  if (log.length > MAX_ATTEMPT_LOG) log.splice(0, log.length - MAX_ATTEMPT_LOG);
}

/** Records how a send was confirmed. The first acknowledgment wins; later ones do not rewrite history. */
export function acknowledge(turn: ChatTurn, via: DispatchAckVia, at: number): void {
  if (turn.ack) return;
  turn.ack = { at, via };
}

const MAY_HAVE_GONE_OUT: readonly DispatchAttempt['outcome'][] = ['sent', 'unclear', 'interrupted', 'found_in_history', 'not_found_after_restart'];

/**
 * Whether a pending turn may be typed without a person's confirmation: never
 * once it was acknowledged, nor after any sign it may have gone out, unless a
 * person decided afterwards (said it was not sent, or asked to send again).
 */
export function mayTypeWithoutConfirmation(turn: Pick<ChatTurn, 'ack' | 'attemptLog'>): boolean {
  const log = turn.attemptLog ?? [];
  let i = log.length - 1;
  while (i >= 0 && log[i]!.outcome !== 'user_not_sent' && log[i]!.outcome !== 'user_resend') i--;
  if (turn.ack && i < 0) return false;
  return !log.slice(i + 1).some((a) => MAY_HAVE_GONE_OUT.includes(a.outcome));
}

/* ------------------------------------------------------------------ */
/* Provider confirmations (Milestone 03, #33)                           */
/* ------------------------------------------------------------------ */

/**
 * One provider confirmation the extension answered (or set out to answer)
 * for an assignment under the owner's `auto_exact` policy. Written BEFORE
 * the answer button is pressed (write-ahead, outcome `answering`) and kept
 * whatever happens next: any entry, whatever its outcome, means a later
 * confirmation for the same assignment is never answered automatically.
 */
export interface ConfirmationLedgerEntry {
  at: number;
  /** confirmationFingerprint of the parsed operation. */
  fingerprint: string;
  /** The turn whose reply asked. */
  turnId: string;
  outcome: 'answering' | 'answered' | 'unclear' | 'refused';
  /** The button label pressed (untrusted page text, bounded). */
  option?: string;
  note?: string;
}

export const MAX_CONFIRMATION_LEDGER = 20;

/** Fingerprint of a parsed provider operation: kind, filename, folder and IDs, case and spacing aside. */
export function confirmationFingerprint(op: { kind: string; filename?: string; folder?: { name?: string; id?: string }; ids: readonly string[] }): string {
  const n = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return promptFingerprint(['op1', op.kind, n(op.filename), n(op.folder?.name), op.folder?.id ?? '', [...op.ids].map(n).sort().join(',')].join('|'));
}

/** Records the intent to answer, before anything is pressed. Returns the entry to settle later. */
export function recordConfirmationIntent(ledger: ConfirmationLedgerEntry[], e: Omit<ConfirmationLedgerEntry, 'outcome'>): ConfirmationLedgerEntry {
  const entry: ConfirmationLedgerEntry = { ...e, outcome: 'answering' };
  ledger.push(entry);
  if (ledger.length > MAX_CONFIRMATION_LEDGER) ledger.splice(0, ledger.length - MAX_CONFIRMATION_LEDGER);
  return entry;
}

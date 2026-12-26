/**
 * Provider capability checks and remediation limits (issue #41).
 *
 * What a conversation can actually do is learned from evidence, never assumed:
 *  - drive_publish: a document verified in Drive through the API proves the
 *    agent can publish there; an agent saying it could not publish, or a
 *    reported document that never appears, is evidence against it;
 *  - session_access: sign-in or CAPTCHA pages block the session;
 *  - quota: a rate-limit or usage-cap notice blocks new prompts for a cooldown;
 *  - ui: the message box cannot be found (the site changed or a dialog covers it).
 *
 * Each capability is unknown / available / partial / blocked with dated
 * evidence, stored on the project. A blocked capability holds new prompts for
 * that conversation and asks the owner, instead of resending. The extension
 * never uploads a document on an agent's behalf, and remediation is a short,
 * bounded follow-up that keeps the assignment id, never the full prompt again.
 *
 * Pure functions; the engine saves the project when they report a change.
 */
import { isDraftLengthNotice, isMisclassifiedDraftQuota } from '../orchestration/adapters/notices';
import type { ChatInspection } from '../../shared/types/messages';
import { SESSION_LABEL, type CapabilityKind, type CapabilityRecord, type CapabilityState, type LoopProject, type LoopSessionKey, type TurnKind } from './types';

/** Publication follow-ups per assignment before only the owner can act. */
export const MAX_PUBLICATION_FOLLOWUPS = 2;
/** How long a rate-limit notice holds new prompts when the page gives no time. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000;

export const CAPABILITY_LABEL: Record<CapabilityKind, string> = {
  drive_publish: 'Drive publishing',
  session_access: 'Signed in',
  quota: 'Usage limit',
  ui: 'Page controls',
};

export function capability(p: LoopProject, session: LoopSessionKey, kind: CapabilityKind): CapabilityRecord {
  return p.capabilities?.[session]?.[kind] ?? { state: 'unknown', evidence: 'Not observed yet.', at: 0 };
}

/** Sets a capability. Returns true when the state or evidence changed (the caller saves). */
export function setCapability(p: LoopProject, session: LoopSessionKey, kind: CapabilityKind, state: CapabilityState, evidence: string, at: number, until?: number): boolean {
  const prev = p.capabilities?.[session]?.[kind];
  if (prev && prev.state === state && prev.evidence === evidence && prev.until === until) return false;
  const rec: CapabilityRecord = { state, evidence: evidence.slice(0, 300), at };
  if (until !== undefined) rec.until = until;
  p.capabilities ??= {};
  (p.capabilities[session] ??= {})[kind] = rec;
  return true;
}

/** Updates session, quota and page-control capabilities from what the page shows. */
export function observeInspection(p: LoopProject, session: LoopSessionKey, ins: Pick<ChatInspection, 'blocker' | 'composer'>, at: number, cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS): boolean {
  let changed = false;
  const b = ins.blocker;
  if (b && (b.kind === 'login' || b.kind === 'captcha')) {
    changed = setCapability(p, session, 'session_access', 'blocked', `${b.kind === 'login' ? 'Sign-in' : 'CAPTCHA'} page: ${b.message}`, at) || changed;
    return changed;
  }
  changed = setCapability(p, session, 'session_access', 'available', 'The conversation opened while signed in.', at) || changed;
  if (b?.kind === 'rate_limit' && !isDraftLengthNotice(b.message)) {
    const q = capability(p, session, 'quota');
    // Keep the original cooldown while the notice stays up; do not extend it on every poll.
    const until = q.state === 'blocked' && !isMisclassifiedDraftQuota(q.evidence) && q.until && q.until > at ? q.until : at + cooldownMs;
    changed = setCapability(p, session, 'quota', 'blocked', `Usage limit notice: ${b.message}`, at, until) || changed;
  } else {
    const q = capability(p, session, 'quota');
    if (q.state === 'blocked' && isMisclassifiedDraftQuota(q.evidence)) changed = setCapability(p, session, 'quota', 'unknown', 'The previous notice described a draft length error, not a usage quota.', at) || changed;
    else if (q.state === 'blocked' && (!q.until || q.until <= at)) changed = setCapability(p, session, 'quota', 'available', 'No usage limit notice after the cooldown.', at) || changed;
  }
  if (!ins.composer.found && !b) changed = setCapability(p, session, 'ui', 'blocked', 'The message box was not found; the site may have changed.', at) || changed;
  else if (ins.composer.found) changed = setCapability(p, session, 'ui', 'available', 'The message box was found.', at) || changed;
  return changed;
}

export type PublicationEvidence =
  | { kind: 'verified'; fileName: string }
  | { kind: 'agent_failed' }
  | { kind: 'not_found'; reported: boolean; message: string };

/** Updates drive_publish from a verification result. User-attested documents prove nothing about the agent. */
export function observePublication(p: LoopProject, session: LoopSessionKey, e: PublicationEvidence, at: number): boolean {
  switch (e.kind) {
    case 'verified':
      return setCapability(p, session, 'drive_publish', 'available', `Document "${e.fileName}" verified in Drive.`, at);
    case 'agent_failed':
      return setCapability(p, session, 'drive_publish', 'blocked', 'The agent reported that it could not publish to Drive.', at);
    case 'not_found': {
      // A claimed but missing document is a partial capability (it may write elsewhere, or not at all).
      const prev = capability(p, session, 'drive_publish');
      const state: CapabilityState = prev.state === 'blocked' ? 'blocked' : 'partial';
      return setCapability(p, session, 'drive_publish', state, `${e.reported ? 'Reported a document that was not found' : 'No document found'}: ${e.message}`, at);
    }
  }
}

/**
 * Why no new message may be typed into this conversation now, or undefined.
 * Drive publishing only holds research prompts; the other capabilities hold
 * every message. A blocked quota whose cooldown passed no longer holds.
 */
export function dispatchHold(p: LoopProject, session: LoopSessionKey, kind: TurnKind, at: number): string | undefined {
  const who = SESSION_LABEL[session];
  const access = capability(p, session, 'session_access');
  if (access.state === 'blocked') return `${who}: ${access.evidence} Sign in, then resume.`;
  const quota = capability(p, session, 'quota');
  if (quota.state === 'blocked' && !isMisclassifiedDraftQuota(quota.evidence) && quota.until && quota.until > at) {
    return `${who} is at its usage limit until about ${new Date(quota.until).toISOString().slice(11, 16)} UTC (${quota.evidence}). Nothing new is sent before then.`;
  }
  const ui = capability(p, session, 'ui');
  if (ui.state === 'blocked') return `${who}: ${ui.evidence} Check the page, then resume.`;
  if (kind === 'research') {
    const drive = capability(p, session, 'drive_publish');
    if (drive.state === 'blocked') return `${who} cannot publish to Google Drive (${drive.evidence}). Fix its Drive access, then resume; no new research is sent until then.`;
  }
  return undefined;
}

/**
 * The owner resumed (all sessions) or retried one session: its blocked
 * capabilities are re-checked from scratch, with the old evidence kept in the note.
 */
export function resetBlocked(p: LoopProject, at: number, only?: LoopSessionKey): boolean {
  let changed = false;
  for (const session of Object.keys(p.capabilities ?? {}) as LoopSessionKey[]) {
    if (only && session !== only) continue;
    for (const [kind, rec] of Object.entries(p.capabilities![session] ?? {}) as [CapabilityKind, CapabilityRecord][]) {
      if (rec.state !== 'blocked') continue;
      changed = setCapability(p, session, kind, 'unknown', `Owner resumed after: ${rec.evidence}`, at) || changed;
    }
  }
  return changed;
}

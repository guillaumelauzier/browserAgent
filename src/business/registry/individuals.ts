/**
 * Hands the check of a person over to an approved provider (#368). The reviewer
 * opens the provider and works there. BrowserAgent sends nothing, takes no
 * document and keeps only the provider, its case reference, a status and the
 * review date and role.
 */
import { checkSourceUrl } from '../../research/sources';
import type { BusinessRecord, IndividualCheck } from '../types';
import { validateBusinessRecord, type BusinessValidationOptions } from '../validate';

export interface VerificationChannel {
  /** Provider id, also listed in `verificationProviders`. */
  id: string;
  /** Start page that the reviewer opens. It carries no data about the person. */
  startUrl: string;
  paid: boolean;
  /** ISO country codes the provider covers. */
  countries: readonly string[];
}

export type HandoffRefusal = 'role_not_authorized' | 'channel_not_approved' | 'country_not_supported' | 'payment_not_approved' | 'start_page_not_allowed';

export interface HandoffRequest {
  channelId: string;
  country: string;
  reviewerRole: string;
  /** A separate approval for this one paid check. */
  paymentApproved?: boolean;
}

/** May this check be handed over, and where does the reviewer go? Opens nothing. */
export function planHandoff(channels: readonly VerificationChannel[], r: HandoffRequest, o: BusinessValidationOptions): { ok: true; startUrl: string } | { ok: false; reason: HandoffRefusal } {
  const fail = (reason: HandoffRefusal) => ({ ok: false, reason }) as const;
  if (!o.reviewerRoles?.includes(r.reviewerRole)) return fail('role_not_authorized');
  const channel = channels.find((c) => c.id === r.channelId);
  if (!channel || !o.verificationProviders?.includes(channel.id)) return fail('channel_not_approved');
  if (!channel.countries.includes(r.country)) return fail('country_not_supported');
  if (channel.paid && !r.paymentApproved) return fail('payment_not_approved');
  const url = checkSourceUrl(channel.startUrl);
  // A query or fragment could carry personal data to the provider.
  if (!url.ok || !url.url.startsWith('https://') || /[?#]/.test(channel.startUrl)) return fail('start_page_not_allowed');
  return { ok: true, startUrl: url.url };
}

/** Handoff dates, kept next to the record so that open checks expire too. */
export interface Handoff {
  checkId: string;
  startedAt: number;
}

export type IndividualResult = { ok: true; record: BusinessRecord } | { ok: false; errors: string[] };

function store(record: BusinessRecord, check: IndividualCheck, o: BusinessValidationOptions): IndividualResult {
  const checks = record.individualChecks.filter((c) => c.id !== check.id);
  const valid = validateBusinessRecord({ ...record, individualChecks: [...checks, check] }, o);
  return valid.ok ? { ok: true, record: valid.record } : { ok: false, errors: valid.errors.map((e) => `${e.path}: ${e.message}`) };
}

/** The reviewer started a case with the provider and enters its reference. */
export function recordHandoff(record: BusinessRecord, x: { checkId: string; providerId: string; reference: string }, o: BusinessValidationOptions): IndividualResult {
  if (record.individualChecks.some((c) => c.id === x.checkId && c.status === 'complete')) return { ok: false, errors: ['This check is already complete.'] };
  return store(record, { id: x.checkId, status: 'pending', provider: { id: x.providerId, reference: x.reference } }, o);
}

/** The reviewer finished the check at the provider. "Complete" does not say how it ended. */
export function completeIndividualCheck(record: BusinessRecord, x: { checkId: string; reviewerRole: string }, o: BusinessValidationOptions): IndividualResult {
  const check = record.individualChecks.find((c) => c.id === x.checkId);
  if (check?.status !== 'pending' || !check.provider) return { ok: false, errors: ['Only a check that is pending with a provider can be completed.'] };
  return store(record, { ...check, status: 'complete', review: { reviewerRole: x.reviewerRole, reviewedAt: o.now } }, o);
}

const DAY = 24 * 60 * 60_000;
/** Confirmed by the owner on 2026-12-23 (#368). */
export const INDIVIDUAL_RETENTION_MS = { pending: 90 * DAY, complete: 365 * DAY } as const;

/** Removes checks whose time is up. An open check without a known start is removed too: its age cannot be shown. */
export function expireIndividualChecks(record: BusinessRecord, handoffs: readonly Handoff[], now: number, keep: { pending: number; complete: number } = INDIVIDUAL_RETENTION_MS): { record: BusinessRecord; handoffs: Handoff[]; removed: number } {
  const kept = record.individualChecks.filter((c) => {
    if (c.status === 'not_started' && !c.provider) return true;
    if (c.review) return now - c.review.reviewedAt <= keep.complete;
    const started = handoffs.find((h) => h.checkId === c.id)?.startedAt;
    return started !== undefined && now - started <= keep.pending;
  });
  return { record: { ...record, individualChecks: kept }, handoffs: handoffs.filter((h) => kept.some((c) => c.id === h.checkId)), removed: record.individualChecks.length - kept.length };
}

/**
 * CRM contact review queue (#71).
 *
 * Authorized CRM rows (for example the owner's Google Sheet, including cells
 * whose LinkedIn link is a hyperlink) become queue items. The owner opens
 * each profile themselves with a normal link, looks at it, and records what
 * they saw. The extension never opens, reads or clicks LinkedIn on its own.
 */
import { contactIdFor, identityKeys, identityKeysDisagree, normalizeCrmId } from './identity';
import { profileUrlFromCell } from './profileUrl';
import { isInconclusive, type ReviewOutcome, type ReviewStatus, type SheetCell } from './types';

export interface ReviewItem {
  /** Stable contact ID (`crm:<id>` or `li:<slug>`). */
  id: string;
  crmId?: string;
  /** Normalized https://www.linkedin.com/in/<slug>, when the row has a valid one. */
  profileUrl?: string;
  /** Why the profile link was rejected, when it was. */
  profileUrlProblem?: string;
  /** Name shown in the queue (from the CRM row); may be blank. */
  displayName: string;
  /** 1-based sheet row at import time (a hint only, never an identity). */
  rowHint: number;
  status: ReviewStatus;
  /**
   * Outcome behind the status (and the status text written to the sheet):
   * the last conclusive outcome, or the last inconclusive one while no
   * conclusive outcome was ever recorded. An inconclusive revisit never
   * replaces a conclusive outcome (#76).
   */
  outcome?: ReviewOutcome;
  /** The most recent outcome the owner recorded, inconclusive ones included (shown as a note). */
  lastAttemptOutcome?: ReviewOutcome;
  /** Owner-recorded attempts (inconclusive ones included). */
  attempts: number;
  updatedAt: number;
  /** ISO date (YYYY-MM-DD) of the last conclusive review. */
  verifiedOn?: string;
}

export interface QueueColumns {
  /** 1-based column indexes. */
  profileUrl: number;
  crmId?: number;
  name?: number;
}

export interface QueueImportIssue {
  row: number;
  problem: 'no_identity' | 'invalid_profile_url' | 'duplicate' | 'identity_conflict';
  detail?: string;
}

export interface QueueImportResult {
  items: ReviewItem[];
  added: number;
  kept: number;
  issues: QueueImportIssue[];
  /**
   * Contacts whose ID changed at this import (old ID → new ID), for example
   * a row that gained a CRM ID (`li:<slug>` → `crm:<id>`). What is kept
   * under the old ID must move to the new one (#76, P4).
   */
  remap: Map<string, string>;
}

export const MAX_QUEUE_ITEMS = 5_000;

/**
 * Builds the queue from data rows (the header row excluded; `firstRow` is the
 * sheet row number of `rows[0]`). Existing items keep their status and
 * history; duplicates of an earlier row are reported, not queued twice.
 */
export function importReviewQueue(rows: SheetCell[][], cols: QueueColumns, existing: readonly ReviewItem[], opts: { firstRow: number; now: number }): QueueImportResult {
  const byKey = new Map<string, ReviewItem>();
  const ambiguous = new Set<string>();
  for (const item of existing) {
    for (const key of new Set([item.id, ...identityKeys(item.crmId, item.profileUrl)])) {
      if (byKey.has(key)) ambiguous.add(key);
      else byKey.set(key, item);
    }
  }
  const seen = new Set<string>();
  const items: ReviewItem[] = [];
  const issues: QueueImportIssue[] = [];
  let added = 0;
  let kept = 0;
  const remap = new Map<string, string>();
  rows.forEach((cells, i) => {
    const row = opts.firstRow + i;
    if (cells.every((c) => !c.value.trim() && !c.link)) return;
    const crmId = cols.crmId ? normalizeCrmId(cells[cols.crmId - 1]?.value) : undefined;
    const profile = profileUrlFromCell(cells[cols.profileUrl - 1]);
    const profileUrl = profile.ok ? profile.url : undefined;
    const id = contactIdFor(crmId, profileUrl);
    if (!id) {
      issues.push(profile.ok || profile.reason === 'empty' ? { row, problem: 'no_identity' } : { row, problem: 'invalid_profile_url', detail: profile.reason });
      return;
    }
    const keys = identityKeys(crmId, profileUrl);
    if (keys.some((k) => seen.has(k))) {
      issues.push({ row, problem: 'duplicate' });
      return;
    }
    keys.forEach((k) => seen.add(k));
    if (!profile.ok && profile.reason !== 'empty') issues.push({ row, problem: 'invalid_profile_url', detail: profile.reason });
    if (items.length >= MAX_QUEUE_ITEMS) return;
    const displayName = (cols.name ? cells[cols.name - 1]?.value ?? '' : '').trim().slice(0, 200);
    const previous = [...new Set(keys.flatMap((k) => byKey.get(k) ?? []))];
    const prev = previous[0];
    if (previous.length > 1 || keys.some((k) => ambiguous.has(k)) ||
        (prev && identityKeysDisagree(keys, [prev.id, ...identityKeys(prev.crmId, prev.profileUrl)]))) {
      issues.push({ row, problem: 'identity_conflict' });
      return;
    }
    const base: ReviewItem = prev
      ? { ...prev, id, displayName, rowHint: row }
      : { id, displayName, rowHint: row, status: 'pending', attempts: 0, updatedAt: opts.now };
    if (prev && prev.id !== id) remap.set(prev.id, id);
    if (prev) kept++;
    else added++;
    const item: ReviewItem = { ...base };
    if (crmId) item.crmId = crmId;
    else delete item.crmId;
    if (profileUrl) {
      item.profileUrl = profileUrl;
      delete item.profileUrlProblem;
    } else {
      delete item.profileUrl;
      if (!profile.ok && profile.reason !== 'empty') item.profileUrlProblem = profile.reason;
    }
    items.push(item);
  });
  return { items, added, kept, issues, remap };
}

const isoDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Records what the owner observed for one contact.
 * - contact info found / none available → reviewed
 * - profile confirmed unavailable or deleted → unavailable
 * - login wall, rate limit, permission error, transient failure → stays
 *   pending (never treated as unavailable or as "no contact info")
 */
export function recordOutcome(item: ReviewItem, outcome: ReviewOutcome, now: number): ReviewItem {
  const next: ReviewItem = { ...item, outcome, lastAttemptOutcome: outcome, attempts: item.attempts + 1, updatedAt: now };
  if (isInconclusive(outcome)) {
    // Keep an earlier conclusive result: an inconclusive visit never changes the
    // status, the outcome behind it or the status text written to the sheet.
    const conclusive = item.status === 'reviewed' || item.status === 'unavailable';
    next.status = conclusive ? item.status : 'pending';
    if (conclusive) next.outcome = item.outcome && !isInconclusive(item.outcome) ? item.outcome : item.status === 'unavailable' ? 'profile_unavailable' : item.outcome;
    return next;
  }
  next.status = outcome === 'profile_unavailable' ? 'unavailable' : 'reviewed';
  next.verifiedOn = isoDay(now);
  return next;
}

export function skipItem(item: ReviewItem, now: number): ReviewItem {
  return { ...item, status: 'skipped', updatedAt: now };
}

/**
 * Back to pending: the owner withdraws the recorded result, so its outcome and
 * verification date go too and are no longer proposed for the sheet (#76).
 */
export function reopenItem(item: ReviewItem, now: number): ReviewItem {
  const next: ReviewItem = { ...item, status: 'pending', updatedAt: now };
  delete next.outcome;
  delete next.lastAttemptOutcome;
  delete next.verifiedOn;
  return next;
}

/**
 * The outcome that still applies. A pending contact has no conclusive one:
 * items reopened before #76 cleared it on reopen may still store it.
 */
export function currentOutcome(item: Pick<ReviewItem, 'status' | 'outcome'>): ReviewOutcome | undefined {
  return item.status === 'pending' && !isInconclusive(item.outcome) ? undefined : item.outcome;
}

/** Human-readable status text written to the CRM status column. */
export function statusText(item: Pick<ReviewItem, 'status' | 'outcome'>): string {
  if (item.status === 'skipped') return 'Skipped';
  // A confirmed-unavailable (red) row always says so, also for items stored
  // before #76 kept the conclusive outcome apart from a later inconclusive visit.
  if (item.status === 'unavailable') return 'Profile unavailable (confirmed)';
  if (item.status === 'reviewed' && isInconclusive(item.outcome)) return 'Reviewed';
  switch (currentOutcome(item)) {
    case 'contact_info_found':
      return 'Reviewed: contact info recorded';
    case 'no_contact_info':
      return 'Reviewed: no contact info available';
    case 'profile_unavailable':
      return 'Profile unavailable (confirmed)';
    case 'login_wall':
      return 'Not verified: login wall';
    case 'rate_limited':
      return 'Not verified: rate limited';
    case 'permission_error':
      return 'Not verified: permission error';
    case 'transient_error':
      return 'Not verified: temporary error';
    default:
      return 'Pending review';
  }
}

export function queueCounts(items: readonly ReviewItem[]): Record<ReviewStatus, number> {
  const c: Record<ReviewStatus, number> = { pending: 0, reviewed: 0, unavailable: 0, skipped: 0 };
  for (const i of items) c[i.status]++;
  return c;
}

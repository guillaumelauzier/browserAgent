/**
 * Temporary Google read failures (#36, #42). The clients already retry a read
 * within about two seconds. A longer interruption (a network change, a computer
 * waking up, a short outage) says nothing about a document or the register, so
 * the loop waits and reads again, for a bounded time, instead of stopping the
 * project until the owner selects Resume.
 *
 * This only decides between waiting and asking the owner. It never opens a
 * gate: a check that could not be read is not a pass. Sign-in, permission,
 * missing-file, folder and quota problems are never temporary.
 */

/** How long reads may keep failing before the owner is asked. */
export const READ_OUTAGE_LIMIT_MS = 10 * 60_000;
/** Longest wait between two attempts. */
export const READ_OUTAGE_MAX_WAIT_MS = 60_000;
const FIRST_WAIT_MS = 5_000;
/** No attempt for this long (browser closed, computer asleep): the earlier failures are another interruption. */
const SEPARATE_AFTER_MS = 5 * 60_000;

export interface ReadOutage {
  since: number;
  attempts: number;
  nextAt: number;
}

const TEMPORARY_STATUS: ReadonlySet<unknown> = new Set([408, 429, 500, 502, 503, 504]);
const QUOTA_REASONS: ReadonlySet<unknown> = new Set(['dailyLimitExceeded', 'quotaExceeded', 'storageQuotaExceeded', 'dailyLimitExceededUnreg', 'RATE_LIMIT_EXCEEDED_QUOTA']);

/** Whether a failed Google read is likely to work again by itself. Anything not recognised is not temporary. */
export function temporaryReadFailure(e: { code: string; retryable?: boolean; details?: Record<string, unknown> | undefined }): boolean {
  const { kind, reason } = e.details ?? {};
  if (e.code !== 'DATA_SOURCE_ERROR' && e.code !== 'TIMEOUT') return false;
  if (kind === 'quota' || QUOTA_REASONS.has(reason)) return false;
  if (kind === 'rate_limit') return true;
  const status = e.details?.status ?? e.details?.httpStatus;
  if (status !== undefined) return TEMPORARY_STATUS.has(status);
  if (kind !== undefined && kind !== 'unavailable') return false;
  return e.code === 'TIMEOUT' || e.retryable === true;
}

/** The outage after one more failed read, or undefined once it has lasted too long and the owner must be asked. */
export function nextReadOutage(current: ReadOutage | undefined, now: number): ReadOutage | undefined {
  const same = current && now - current.nextAt < SEPARATE_AFTER_MS ? current : undefined;
  if (same && now - same.since >= READ_OUTAGE_LIMIT_MS) return undefined;
  const attempts = (same?.attempts ?? 0) + 1;
  return { since: same?.since ?? now, attempts, nextAt: now + Math.min(READ_OUTAGE_MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(6, attempts - 1)) };
}

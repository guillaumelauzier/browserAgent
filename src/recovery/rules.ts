/** Pure rules of the item-run recovery adapter (issue #345). */
import { promptFingerprint } from '../research/loop/dispatch';
import { AgentError, type ErrorCode } from '../shared/types/results';
import type { HandoffKind, ItemRecord, ItemState, ReconcileAnswer, RecoveryItem, RecoveryPlan, UnresolvedItem, WriteIntent, WriteReceipt } from './types';

/** The destination answered and refused the write: it certainly did not happen. Thrown inside `submit` only on such an answer. */
export class WriteRejected extends Error {
  constructor(message: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'WriteRejected';
  }
}

/** A person has to log in, solve a challenge or grant a permission. The run waits; nothing is automated. */
export class HandoffRequired extends Error {
  constructor(readonly kind: HandoffKind, message: string) {
    super(message);
    this.name = 'HandoffRequired';
  }
}

/** Another worker owns the run now, or this worker's lease ran out. This worker must stop. */
export class RunLeaseLost extends AgentError {
  constructor(readonly why: string) {
    super('INVALID_STATE', `This worker no longer owns the run (${why}). Open the run again to continue.`, false);
    this.name = 'RunLeaseLost';
  }
}

export interface RetryLimits {
  /** Attempts per item, the first included. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}
export const DEFAULT_RETRY: RetryLimits = { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 60_000 };

/** Exponential backoff with jitter over the upper half. A Retry-After is a minimum and is never shortened. */
export function backoffMs(failures: number, limits: RetryLimits, random: () => number, retryAfterMs?: number): number {
  const full = Math.min(limits.maxDelayMs, limits.baseDelayMs * 2 ** Math.max(0, failures - 1));
  return Math.max(Math.round(full / 2 + random() * (full / 2)), retryAfterMs ?? 0);
}

/** Retry-After carried by an error: WriteRejected, or the Google clients' `details.retryAfterMs` / `retryAfterSec`. */
export function retryAfterOf(e: unknown): number | undefined {
  const d = e instanceof AgentError ? e.details : undefined;
  const sec = d?.['retryAfterSec'];
  const ms = e instanceof WriteRejected ? e.retryAfterMs : (d?.['retryAfterMs'] ?? (typeof sec === 'number' ? sec * 1000 : undefined));
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** Codes worth another try even when not flagged retryable, for work that had no effect: the tab closed, the page was not ready. */
const TRY_AGAIN: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['TIMEOUT', 'NAVIGATION_FAILED', 'CONTENT_SCRIPT_UNAVAILABLE', 'TAB_NOT_FOUND', 'STALE_REF', 'TARGET_NOT_FOUND', 'TARGET_NOT_INTERACTABLE', 'TARGET_OCCLUDED', 'APPROVAL_STALE']);

/** For a failure that certainly had no external effect. Refusals (policy, approval) are final. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof WriteRejected) return e.retryable;
  if (e instanceof AgentError) return e.retryable || TRY_AGAIN.has(e.code);
  return true; // a network error or an unknown one; attempts are bounded
}

export function handoffOf(e: unknown): { kind: HandoffKind; message: string } | undefined {
  if (e instanceof HandoffRequired) return { kind: e.kind, message: e.message };
  if (!(e instanceof AgentError)) return undefined;
  if (e.code === 'AUTH_REQUIRED') return { kind: 'login', message: e.message };
  if (e.code === 'PERMISSION_REQUIRED' || e.code === 'CONSENT_REQUIRED') return { kind: 'permission', message: e.message };
  return undefined;
}

export const errorOf = (e: unknown): { code: string; message: string } => ({
  code: e instanceof AgentError ? e.code : e instanceof Error ? e.name : 'INTERNAL',
  message: (e instanceof Error ? e.message : String(e)).slice(0, 500),
});

/** Why a receipt does not prove this intent, or undefined when it does. */
export function receiptProblem(intent: WriteIntent, r: WriteReceipt | undefined): string | undefined {
  if (!r?.id) return 'There is no receipt.';
  if (r.destination !== intent.destination) return 'The receipt is for a different destination.';
  if (r.account !== intent.account) return 'The receipt is for a different account.';
  if (r.contentDigest !== undefined && r.contentDigest !== intent.contentDigest) return 'The receipt is for different content.';
  return undefined;
}

/** Whether an answer proves that the write did not happen: only that allows sending again. */
export function provesNotLanded(intent: WriteIntent, a: ReconcileAnswer): boolean {
  return a.landed === 'no' && a.destination === intent.destination && a.account === intent.account && a.proof.trim() !== '';
}

const digest = (parts: readonly unknown[]): string => promptFingerprint(JSON.stringify(parts));

/** Everything that decides what a run does, so a plan that changed without a new revision is noticed too. */
export function planDigest(plan: RecoveryPlan): string {
  return digest([plan.revision, plan.items.map((i) => [i.id, i.kind, i.destination, i.contentDigest, i.targetVersion ?? null, i.after ?? []])]);
}

/** Whether a record still describes the planned item. A write changes its own target, so its version does not count. */
export function sameWork(a: Pick<ItemRecord, 'kind' | 'destination' | 'contentDigest' | 'targetVersion'>, b: Pick<RecoveryItem, 'kind' | 'destination' | 'contentDigest' | 'targetVersion'>): boolean {
  return a.kind === b.kind && a.destination === b.destination && a.contentDigest === b.contentDigest && (a.kind === 'write' || a.targetVersion === b.targetVersion);
}

const ID = /^[^\s:][^\n\r]{0,299}$/;

export function planProblem(plan: RecoveryPlan): string | undefined {
  if (![plan.runId, plan.projectId, plan.revision, plan.account].every((s) => typeof s === 'string' && s.trim())) return 'The run, project, plan revision and account are required.';
  const seen = new Set<string>();
  for (const i of plan.items) {
    if (!ID.test(i.id)) return `Item id "${i.id}" is not valid.`;
    if (seen.has(i.id)) return `Item "${i.id}" is in the plan twice.`;
    if (!i.destination || !i.contentDigest) return `Item "${i.id}" has no destination or content fingerprint.`;
    const missing = (i.after ?? []).find((d) => !seen.has(d));
    if (missing !== undefined) return `Item "${i.id}" must come after "${missing}", which is not earlier in the plan.`;
    seen.add(i.id);
  }
  return undefined;
}

export const SETTLED: ReadonlySet<ItemState> = new Set<ItemState>(['confirmed', 'failed', 'skipped']);

/** Items that wait for something that will not happen on its own (directly or through another blocked item). */
export function blockedItems(items: readonly RecoveryItem[], records: ReadonlyMap<string, ItemRecord>): Set<string> {
  const out = new Set<string>();
  for (const i of items) {
    if (records.get(i.id)?.state !== 'pending') continue;
    if ((i.after ?? []).some((d) => out.has(d) || ['held', 'failed', 'skipped'].includes(records.get(d)?.state ?? ''))) out.add(i.id);
  }
  return out;
}

export function unresolvedItems(items: readonly RecoveryItem[], records: ReadonlyMap<string, ItemRecord>): UnresolvedItem[] {
  const blocked = blockedItems(items, records);
  const out: UnresolvedItem[] = [];
  for (const r of [...records.values()].sort((a, b) => a.index - b.index)) {
    const base = { itemId: r.itemId, destination: r.intent?.destination ?? r.destination, state: r.state, attempt: r.attempt };
    if (r.state === 'held') out.push({ ...base, why: r.hold?.reason ?? 'outcome_unknown', message: r.hold?.message ?? '' });
    else if (r.state === 'uncertain' || r.state === 'submitting') out.push({ ...base, why: 'uncertain', message: r.error?.message ?? 'It may or may not have happened.' });
    else if (r.state === 'failed') out.push({ ...base, why: 'failed', message: r.error?.message ?? '' });
    else if (blocked.has(r.itemId)) out.push({ ...base, why: 'blocked', message: 'An item it depends on was not completed.' });
  }
  return out;
}

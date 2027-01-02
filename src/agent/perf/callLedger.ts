/**
 * Model call records as the single source of every model count and duration
 * (#245). A request (one call of the orchestrator's instrumented provider) gets
 * its record the moment it is counted, marked `in_flight`, and the record is
 * settled in place when the request ends: answered, failed, aborted. Counts,
 * the sum of request durations, the time requests were in flight and their
 * concurrency are folded from those records, never from a separate counter.
 *
 * `recent` keeps the latest records for display; a record dropped from it is
 * folded into `TaskMetrics.evicted` first, so totals stay exact.
 *
 * Numbers, enums and fixed purpose labels only: no prompt, answer, page text
 * or URL is ever stored here.
 */
import type { CallFold, ModelCallRecord, TaskMetrics } from '../types';

/** Records kept in `TaskMetrics.recent` (older settled ones are folded into `evicted`). */
export const RECENT_CALL_RECORDS = 20;

export type CallOutcomeClass = 'completed' | 'failed' | 'aborted' | 'in_flight';

export const emptyFold = (): CallFold => ({
  requests: 0,
  completed: 0,
  failed: 0,
  aborted: 0,
  inFlight: 0,
  retried: 0,
  retryRequestMs: 0,
  resends: 0,
  cumulativeMs: 0,
  settledMs: 0,
  planningMs: 0,
  inferenceMs: 0,
  answerMs: 0,
  windowMs: 0,
  peakConcurrency: 0,
});

/** Error codes of a request that was cancelled rather than failed. */
const ABORT_CODES = new Set(['CANCELLED', 'ABORTED', 'INTERRUPTED']);

/** How a record's request ended, as one of four classes. */
export function outcomeClass(r: ModelCallRecord): CallOutcomeClass {
  if (r.outcome === 'in_flight') return 'in_flight';
  if (r.outcome === 'aborted' || (r.error !== undefined && ABORT_CODES.has(r.error))) return 'aborted';
  if (r.outcome === 'timeout' || r.outcome === 'error' || r.error !== undefined) return 'failed';
  return 'completed';
}

/** The request retried the previous one (records before #245 said so with outcome 'retry'). */
export const isRetry = (r: ModelCallRecord): boolean => r.retryOf !== undefined || r.outcome === 'retry';

/** A record's duration: settled records their measured time, an in-flight one the time since it was sent. */
export const durationOf = (r: ModelCallRecord, now: number): number => (r.outcome === 'in_flight' ? Math.max(0, now - r.at) : Math.max(0, r.ms));

/**
 * Folds records into counts and durations, on top of `base` (records folded
 * before). The union of request intervals and the peak concurrency come from a
 * sweep over the intervals; time inside the span `base` covers is not counted
 * twice. Peak concurrency with `base` is the larger of the two peaks (overlap
 * between a kept and a dropped record is not seen; requests of one task never
 * overlap in the orchestrator today).
 */
export function foldCalls(records: readonly ModelCallRecord[], now: number, base?: CallFold): CallFold {
  const f: CallFold = { ...(base ?? emptyFold()) };
  if (f.retried === 0) f.retryRequestMs = 0;
  const intervals: [number, number][] = [];
  for (const r of records) {
    const ms = durationOf(r, now);
    f.requests++;
    const c = outcomeClass(r);
    if (c === 'completed') f.completed++;
    else if (c === 'failed') f.failed++;
    else if (c === 'aborted') f.aborted++;
    else f.inFlight++;
    if (isRetry(r)) {
      f.retried++;
      if (f.retryRequestMs !== undefined) f.retryRequestMs += ms;
    }
    f.resends += Math.max(0, r.resends ?? 0);
    f.cumulativeMs += ms;
    if (c !== 'in_flight') f.settledMs += ms;
    if (r.phase === 'planning') f.planningMs += ms;
    else if (r.phase === 'answer') f.answerMs += ms;
    else f.inferenceMs += ms;
    intervals.push([r.at, r.at + ms]);
  }
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Union of these intervals, less the span `base` already covers. That span is taken as fully covered: only a request
  // still in flight while more than RECENT_CALL_RECORDS others start and settle (overlap) could fall in a gap of it.
  const from = base?.coveredFrom;
  const until = base?.coveredUntil;
  const merged: [number, number][] = [];
  for (const [a, b] of intervals) {
    const last = merged.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  for (const [a, b] of merged) {
    const overlap = from !== undefined && until !== undefined ? Math.max(0, Math.min(b, until) - Math.max(a, from)) : 0;
    f.windowMs += b - a - overlap;
  }
  if (merged.length) {
    f.coveredFrom = Math.min(from ?? Number.POSITIVE_INFINITY, merged[0]![0]);
    f.coveredUntil = Math.max(until ?? Number.NEGATIVE_INFINITY, merged.at(-1)![1]);
  }
  // Peak: ends before starts at the same instant (back-to-back requests are not concurrent).
  const events = intervals.flatMap(([a, b]): [number, number][] => [[a, 1], [b, -1]]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let open = 0;
  for (const [, d] of events) {
    open += d;
    f.peakConcurrency = Math.max(f.peakConcurrency, open);
  }
  if (f.requests > 0 && f.peakConcurrency === 0) f.peakConcurrency = 1; // zero-length requests still ran one at a time
  return f;
}

/** Every record of a task folded: dropped ones (`evicted`) plus the ones kept in `recent`. */
export const callTotals = (m: Pick<TaskMetrics, 'recent' | 'evicted'> | undefined, now: number): CallFold => foldCalls(m?.recent ?? [], now, m?.evicted);

/**
 * Adds a record to `recent`. When more than `cap` records are kept, the oldest
 * settled ones are folded into `evicted` and dropped; an in-flight record is
 * never dropped (it is settled in place later).
 */
export function appendCallRecord(m: TaskMetrics, record: ModelCallRecord, cap = RECENT_CALL_RECORDS): void {
  const recent = [...m.recent, record];
  while (recent.length > cap) {
    const i = recent.findIndex((r) => r.outcome !== 'in_flight');
    if (i < 0) break;
    const [dropped] = recent.splice(i, 1);
    // Settled records have a fixed duration, so the fold does not depend on the time it is made.
    m.evicted = foldCalls([dropped!], dropped!.at + dropped!.ms, m.evicted);
  }
  m.recent = recent;
}

/** Replaces the in-flight record of request `call` with its settled form; false when it is not in `recent`. */
export function settleCallRecord(m: TaskMetrics, call: number, settled: ModelCallRecord): boolean {
  const i = m.recent.findIndex((r) => r.call === call && r.outcome === 'in_flight');
  if (i < 0) return false;
  const recent = [...m.recent];
  recent[i] = settled;
  m.recent = recent;
  return true;
}

/**
 * Records left in flight by a background worker that ended mid-request (the
 * request ended with it): settled as aborted, with the time up to `lastSeen`
 * (the task's last save, a lower bound), and counted the way the run would
 * have counted a cancelled request. Returns how many were settled.
 */
export function abortLostCalls(m: TaskMetrics | undefined, lastSeen: number): number {
  if (!m) return 0;
  let n = 0;
  m.recent = m.recent.map((r) => {
    if (r.outcome !== 'in_flight') return r;
    n++;
    const ms = Math.max(0, lastSeen - r.at);
    m.model.failures++;
    m.model.totalMs += ms;
    m.model.maxMs = Math.max(m.model.maxMs, ms);
    if (m.stages) {
      if (r.phase === 'planning') m.stages.planningMs += ms;
      else m.stages.inferenceMs += ms;
    }
    return { ...r, outcome: 'aborted', error: 'INTERRUPTED', ms };
  });
  return n;
}

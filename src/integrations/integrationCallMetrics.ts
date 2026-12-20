/**
 * Google integration call metrics (#174 Google perf PR-1; #5 items 22, 25).
 *
 * DriveClient, SheetsClient and GoogleAuth report one `IntegrationCallRecord`
 * per logical call: which API, what kind of call, how it ended, how long it
 * took, how many retries and how long it waited between them, and whether
 * Google rate-limited it. Records are numbers and enums only. They are built
 * field by field from fixed vocabularies (see `sanitizeIntegrationCall`), so
 * a URL, a file, folder or spreadsheet id, a range, an e-mail address or a
 * token can never enter them, whatever a caller passes.
 *
 * The records stay in a bounded in-memory ring of this worker
 * (`recentIntegrationCalls`); nothing is persisted or sent anywhere. This
 * module is separate from callMetrics.ts: model-call fields are not reused.
 */
import { AgentError } from '../shared/types/results';
import type { IntegrationApi, IntegrationCallRecord, IntegrationLane, IntegrationOp, IntegrationStatusClass } from '../agent/types';

export type IntegrationCallSink = (record: IntegrationCallRecord) => void;

const APIS: ReadonlySet<IntegrationApi> = new Set(['drive', 'sheets', 'oauth']);
const OPS: ReadonlySet<IntegrationOp> = new Set(['meta', 'list', 'export', 'values', 'grid', 'write', 'format', 'token']);
const LANES: ReadonlySet<IntegrationLane> = new Set(['default', 'verification', 'crm']);
const STATUSES: ReadonlySet<IntegrationStatusClass> = new Set(['ok', 'auth', 'denied', 'not_found', 'rate_limited', 'client_error', 'server_error', 'network', 'timeout', 'redirect', 'error']);

/** Records kept in the ring; the oldest are dropped first. */
export const INTEGRATION_CALL_RING_SIZE = 500;

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

/**
 * A record rebuilt from allow-listed fields only: enums are checked against
 * their vocabularies (anything else becomes 'error' / is refused), numbers are
 * finite and non-negative. Unknown fields are dropped. Undefined when the api
 * or op is not one of the known values.
 */
export function sanitizeIntegrationCall(raw: unknown): IntegrationCallRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!APIS.has(r.api as IntegrationApi) || !OPS.has(r.op as IntegrationOp)) return undefined;
  const out: IntegrationCallRecord = {
    at: count(r.at),
    api: r.api as IntegrationApi,
    op: r.op as IntegrationOp,
    lane: LANES.has(r.lane as IntegrationLane) ? (r.lane as IntegrationLane) : 'default',
    status: STATUSES.has(r.status as IntegrationStatusClass) ? (r.status as IntegrationStatusClass) : 'error',
    ms: count(r.ms),
    retries: count(r.retries),
    waitedMs: count(r.waitedMs),
    rateLimited: r.rateLimited === true,
  };
  if (r.shared === true) out.shared = true;
  return out;
}

/** A bounded ring of integration call records. */
export class IntegrationCallLog {
  private readonly ring: IntegrationCallRecord[] = [];
  constructor(private readonly size = INTEGRATION_CALL_RING_SIZE) {}

  readonly record: IntegrationCallSink = (r) => {
    const clean = sanitizeIntegrationCall(r);
    if (!clean) return;
    this.ring.push(clean);
    if (this.ring.length > this.size) this.ring.splice(0, this.ring.length - this.size);
  };

  /** Copies of the records kept, oldest first. */
  recent(): IntegrationCallRecord[] {
    return this.ring.map((r) => ({ ...r }));
  }

  clear(): void {
    this.ring.length = 0;
  }
}

/** The worker's ring: the default sink of DriveClient, SheetsClient and GoogleAuth. */
export const integrationCalls = new IntegrationCallLog();
export const recordIntegrationCall: IntegrationCallSink = (r) => integrationCalls.record(r);
/** The records kept in this worker, oldest first (diagnostics may read these; numbers and enums only). */
export const recentIntegrationCalls = (): IntegrationCallRecord[] => integrationCalls.recent();

/** The status class of an HTTP answer. `rateLimited403`: a 403 whose body names a rate limit. */
export function integrationStatusClass(httpStatus: number, rateLimited403 = false): IntegrationStatusClass {
  if (httpStatus >= 200 && httpStatus < 300) return 'ok';
  if (httpStatus === 429 || (httpStatus === 403 && rateLimited403)) return 'rate_limited';
  if (httpStatus === 401) return 'auth';
  if (httpStatus === 403) return 'denied';
  if (httpStatus === 404) return 'not_found';
  if (httpStatus >= 300 && httpStatus < 400) return 'redirect';
  if (httpStatus >= 500) return 'server_error';
  if (httpStatus >= 400) return 'client_error';
  return 'error';
}

/** The status class of a failed call, from the error's code and machine details only (never its message). */
export function statusFromError(e: unknown): IntegrationStatusClass {
  if (!(e instanceof AgentError)) return 'error';
  const d = (e.details ?? {}) as { kind?: unknown; status?: unknown; httpStatus?: unknown };
  if (d.kind === 'rate_limit' || d.kind === 'quota') return 'rate_limited';
  if (e.code === 'TIMEOUT') return 'timeout';
  if (e.code === 'AUTH_REQUIRED') return 'auth';
  if (e.code === 'NOT_FOUND') return 'not_found';
  if (typeof d.status === 'number') return integrationStatusClass(d.status);
  if (d.kind === 'unavailable') return 'network';
  return 'error';
}

/** Tracks one call while it runs; `end` reports it once (later calls are ignored). */
export interface IntegrationCallTracker {
  /** Another attempt is about to be made. */
  retry(): void;
  /** Sleeps `ms` with `sleep` and counts it as waiting. */
  wait(sleep: (ms: number) => Promise<void>, ms: number): Promise<void>;
  /** Counts `ms` already waited elsewhere (a lane cooldown set by another request, #174 Google perf PR-2). */
  waited(ms: number): void;
  /** Google rate-limited an attempt. */
  rateLimited(): void;
  end(status: IntegrationStatusClass, opts?: { shared?: boolean }): void;
}

export function startIntegrationCall(api: IntegrationApi, op: IntegrationOp, sink: IntegrationCallSink = recordIntegrationCall, clock: () => number = () => performance.now(), wallClock: () => number = Date.now): IntegrationCallTracker {
  const at = wallClock();
  const t0 = clock();
  let retries = 0;
  let waitedMs = 0;
  let limited = false;
  let ended = false;
  return {
    retry: () => void retries++,
    wait: async (sleep, ms) => {
      waitedMs += Math.max(0, ms);
      await sleep(ms);
    },
    waited: (ms) => void (waitedMs += Math.max(0, Number.isFinite(ms) ? ms : 0)),
    rateLimited: () => void (limited = true),
    end: (status, opts) => {
      if (ended) return;
      ended = true;
      const r: IntegrationCallRecord = { at, api, op, lane: 'default', status, ms: Math.max(0, clock() - t0), retries, waitedMs, rateLimited: limited || status === 'rate_limited' };
      if (opts?.shared) r.shared = true;
      try {
        sink(r);
      } catch {
        /* metrics never break a call */
      }
    },
  };
}

/** Per api and op: calls, shared calls, failures by class, retries, waits and time. Numbers only. */
export interface IntegrationCallSummary {
  calls: number;
  shared: number;
  retries: number;
  waitedMs: number;
  rateLimited: number;
  totalMs: number;
  maxMs: number;
  byStatus: Partial<Record<IntegrationStatusClass, number>>;
}

export function summarizeIntegrationCalls(records: readonly IntegrationCallRecord[]): Record<string, IntegrationCallSummary> {
  const out: Record<string, IntegrationCallSummary> = {};
  for (const r of records) {
    const k = `${r.api}.${r.op}`;
    const s = (out[k] ??= { calls: 0, shared: 0, retries: 0, waitedMs: 0, rateLimited: 0, totalMs: 0, maxMs: 0, byStatus: {} });
    s.calls++;
    if (r.shared) s.shared++;
    s.retries += r.retries;
    s.waitedMs += r.waitedMs;
    if (r.rateLimited) s.rateLimited++;
    s.totalMs += r.ms;
    s.maxMs = Math.max(s.maxMs, r.ms);
    s.byStatus[r.status] = (s.byStatus[r.status] ?? 0) + 1;
  }
  return out;
}

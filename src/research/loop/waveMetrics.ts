/**
 * Research wave metrics and queue latency (audit items 62/63, owner
 * performance decisions 2026-12-19).
 *
 * Samples are derived from the loop's durable records (turn and assignment
 * times) plus, when the worker kept them, the chat limiter's per-tab typing
 * times (./chatActionLimiter.ts):
 *
 *  - readyToTyped: a message was recorded (prompt ready) → its text was confirmed in the box;
 *  - typedToSubmitted: typed → Send confirmed;
 *  - readyToSubmitted: prompt ready → Send confirmed (always available);
 *  - submittedToReply: Send confirmed → finished reply read;
 *  - deliveryVerify: research finished → the document verified in Drive by the API;
 *  - nextLatency: the last document of a wave verified → "Next" sent to the coordinator;
 *  - admissionWait: a running project waited for a project slot (./projectAdmission.ts).
 *
 * Kept per project in a bounded ring buffer in chrome.storage.local (key
 * {@link WAVE_METRICS_KEY}): numbers, kinds, session names and record IDs
 * only, never text, URLs or names. Deterministic; no model calls.
 */
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { createLogger } from '../../shared/logging/logger';
import type { TabActionTiming } from './chatActionLimiter';
import type { LoopProjectDetail, LoopSessionKey } from './types';

const log = createLogger('wave-metrics');

export const WAVE_METRICS_KEY = 'research.waveMetrics';
export const WAVE_METRIC_KINDS = ['readyToTyped', 'typedToSubmitted', 'readyToSubmitted', 'submittedToReply', 'deliveryVerify', 'nextLatency', 'admissionWait'] as const;
export type WaveMetricKind = (typeof WAVE_METRIC_KINDS)[number];

export const WAVE_METRIC_LABEL: Record<WaveMetricKind, string> = {
  readyToTyped: 'Prompt ready → typed',
  typedToSubmitted: 'Typed → submitted',
  readyToSubmitted: 'Prompt ready → submitted',
  submittedToReply: 'Submitted → reply complete',
  deliveryVerify: 'Delivery verification',
  nextLatency: 'Wave verified → "Next" sent',
  admissionWait: 'Waiting for a project slot',
};

export interface MetricSample {
  /** Dedupe key: kind and record ID. */
  key: string;
  kind: WaveMetricKind;
  ms: number;
  /** When the measured interval ended. */
  at: number;
  session?: LoopSessionKey;
}

export interface MetricStats {
  n: number;
  p50: number;
  p95: number;
  max: number;
  last: number;
}

export type MetricSummary = Partial<Record<WaveMetricKind, MetricStats>>;

/** Rounds looked at on each derivation (older ones were recorded before). */
const RECENT_ROUNDS = 3;

const sample = (kind: WaveMetricKind, id: string, ms: number, at: number, session?: LoopSessionKey): MetricSample | undefined =>
  Number.isFinite(ms) && ms >= 0 ? { key: `${kind}:${id}`, kind, ms: Math.round(ms), at, ...(session && { session }) } : undefined;

/**
 * The samples a project's recent records give (pure). `timings` returns the
 * chat limiter's recent typing times for a tab; without them only the
 * durable-record metrics are produced.
 */
export function deriveWaveSamples(d: LoopProjectDetail, timings?: (tabId: number) => readonly TabActionTiming[]): MetricSample[] {
  const out: (MetricSample | undefined)[] = [];
  const rounds = [...d.rounds].sort((a, b) => a.startedAt - b.startedAt);
  const cutoff = rounds.length > RECENT_ROUNDS ? rounds[rounds.length - RECENT_ROUNDS]!.startedAt : 0;
  const p = d.project;
  for (const t of d.turns) {
    if (t.createdAt < cutoff) continue;
    if (t.submittedAt !== undefined) {
      out.push(sample('readyToSubmitted', t.id, t.submittedAt - t.createdAt, t.submittedAt, t.session));
      const tab = t.researcherId ? p.researcherTabs?.[t.researcherId] : p.tabs[t.session];
      const typed = tab === undefined ? undefined : timings?.(tab).find((x) => x.typedAt !== undefined && x.chars === t.text.length && x.typedAt >= t.createdAt && x.typedAt <= t.submittedAt!);
      if (typed?.typedAt !== undefined) {
        out.push(sample('readyToTyped', t.id, typed.typedAt - t.createdAt, typed.typedAt, t.session));
        out.push(sample('typedToSubmitted', t.id, t.submittedAt - typed.typedAt, t.submittedAt, t.session));
      }
      if (t.repliedAt !== undefined) out.push(sample('submittedToReply', t.id, t.repliedAt - t.submittedAt, t.repliedAt, t.session));
    }
  }
  for (const a of d.assignments) {
    if (a.createdAt < cutoff || a.artifact?.method !== 'drive_api') continue;
    const from = a.researchDoneAt ?? a.verification.startedAt;
    // completedAt is on the engine's clock, like researchDoneAt (the verifier stamps its own).
    const done = a.completedAt ?? a.artifact.verifiedAt;
    if (from !== undefined) out.push(sample('deliveryVerify', a.id, done - from, done, a.agent));
  }
  for (let i = 1; i < rounds.length; i++) {
    const r = rounds[i]!;
    if (r.startedAt < cutoff) continue;
    const prev = d.assignments.filter((a) => a.roundId === rounds[i - 1]!.id);
    if (!prev.length || prev.some((a) => a.completedAt === undefined)) continue;
    const doneAt = Math.max(...prev.map((a) => a.completedAt!));
    const sent = d.turns.filter((t) => t.kind === 'next' && t.roundId === r.id && t.submittedAt !== undefined).sort((a, b) => a.submittedAt! - b.submittedAt!)[0];
    if (sent) out.push(sample('nextLatency', r.id, sent.submittedAt! - doneAt, sent.submittedAt!, 'coordinator'));
  }
  return out.filter((x): x is MetricSample => !!x);
}

export function summarize(samples: readonly MetricSample[]): MetricSummary {
  const out: MetricSummary = {};
  for (const kind of WAVE_METRIC_KINDS) {
    const of = samples.filter((s) => s.kind === kind);
    if (!of.length) continue;
    const v = of.map((s) => s.ms).sort((a, b) => a - b);
    const q = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]!;
    out[kind] = { n: v.length, p50: q(0.5), p95: q(0.95), max: v.at(-1)!, last: [...of].sort((a, b) => a.at - b.at).at(-1)!.ms };
  }
  return out;
}

interface ProjectRing {
  samples: MetricSample[];
  /** Keys already recorded (bounded), so a record is counted once. */
  seen: string[];
  updatedAt: number;
}

interface Stored {
  version: 1;
  projects: Record<string, ProjectRing>;
}

export interface WaveMetricsLimits {
  /** Samples kept per project (ring buffer). */
  perProject: number;
  /** Projects kept; the least recently updated is dropped first. */
  maxProjects: number;
}

export const DEFAULT_WAVE_METRICS_LIMITS: WaveMetricsLimits = { perProject: 200, maxProjects: 50 };
const SEEN_PER_PROJECT = 1_000;

/** Bounded, local-only store of wave metric samples per project. */
export class WaveMetricsStore {
  private data: Stored | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly limits: WaveMetricsLimits;

  constructor(
    private readonly area?: KeyValueArea,
    limits: Partial<WaveMetricsLimits> = {},
  ) {
    this.limits = { ...DEFAULT_WAVE_METRICS_LIMITS, ...limits };
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<Stored> {
    if (this.data) return this.data;
    let raw: unknown;
    try {
      raw = (await this.area?.get(WAVE_METRICS_KEY))?.[WAVE_METRICS_KEY];
    } catch (e) {
      log.warn('wave metrics not read', { error: String(e) });
    }
    const ok = !!raw && typeof raw === 'object' && (raw as Stored).version === 1 && !!(raw as Stored).projects && typeof (raw as Stored).projects === 'object';
    this.data = ok ? (raw as Stored) : { version: 1, projects: {} };
    return this.data;
  }

  /** Adds samples not recorded before. Returns how many were added. */
  record(projectId: string, samples: readonly MetricSample[], now: number): Promise<number> {
    return this.serial(async () => {
      const s = await this.load();
      const ring = (s.projects[projectId] ??= { samples: [], seen: [], updatedAt: now });
      const seen = new Set(ring.seen);
      const fresh = samples.filter((x) => !seen.has(x.key) && WAVE_METRIC_KINDS.includes(x.kind));
      if (!fresh.length) return 0;
      for (const x of fresh) {
        ring.samples.push({ key: x.key, kind: x.kind, ms: x.ms, at: x.at, ...(x.session && { session: x.session }) });
        ring.seen.push(x.key);
      }
      if (ring.samples.length > this.limits.perProject) ring.samples.splice(0, ring.samples.length - this.limits.perProject);
      if (ring.seen.length > SEEN_PER_PROJECT) ring.seen.splice(0, ring.seen.length - SEEN_PER_PROJECT);
      ring.updatedAt = now;
      const ids = Object.keys(s.projects);
      if (ids.length > this.limits.maxProjects) {
        const drop = ids.sort((a, b) => s.projects[a]!.updatedAt - s.projects[b]!.updatedAt).slice(0, ids.length - this.limits.maxProjects);
        for (const id of drop) delete s.projects[id];
      }
      try {
        await this.area?.set({ [WAVE_METRICS_KEY]: s });
      } catch (e) {
        log.warn('wave metrics not saved; kept in memory', { error: String(e) });
      }
      return fresh.length;
    });
  }

  samples(projectId: string): Promise<MetricSample[]> {
    return this.serial(async () => [...((await this.load()).projects[projectId]?.samples ?? [])]);
  }

  summary(projectId: string): Promise<MetricSummary> {
    return this.samples(projectId).then(summarize);
  }

  /** Every project's summary (diagnostics export). */
  summaries(): Promise<Record<string, MetricSummary>> {
    return this.serial(async () => Object.fromEntries(Object.entries((await this.load()).projects).map(([id, r]) => [id, summarize(r.samples)])));
  }
}

/** The admission-wait sample of one admission (./projectAdmission.ts `onAdmit`). */
export function admissionSample(waitedMs: number, at: number): MetricSample {
  return { key: `admissionWait:${at}`, kind: 'admissionWait', ms: Math.max(0, Math.round(waitedMs)), at };
}

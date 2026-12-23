/**
 * #338: what one run of a workload records, and how runs become a result row. Shared by the Node part
 * (workloads.perf.test.ts) and the Chromium part (tests/e2e/perf-workloads.spec.ts), so both report the same way.
 */
export type WaitKind = 'approval' | 'network';
export type Phase = 'cold' | 'warm';

/** Total length covered by the intervals: a moment inside two of them counts once. */
export function unionMs(intervals: readonly (readonly [number, number])[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/** The waits seen during one run, cut to the run. Active time is the wall time outside every wait. */
export class Waits {
  private readonly all: { kind: WaitKind; from: number; to: number }[] = [];
  add(kind: WaitKind, from: number, to: number): void {
    if (to > from) this.all.push({ kind, from, to });
  }
  within(start: number, end: number) {
    const cut = (kind?: WaitKind) =>
      unionMs(this.all.filter((w) => (!kind || w.kind === kind) && w.to > start && w.from < end).map((w) => [Math.max(start, w.from), Math.min(end, w.to)] as const));
    const approvalMs = cut('approval');
    const networkMs = cut('network');
    const waitingMs = cut();
    return { approvalMs, networkMs, overlapMs: approvalMs + networkMs - waitingMs, activeMs: end - start - waitingMs };
  }
}

export interface Correctness {
  /** Mandatory checks the fixture defines, each with its expected result. */
  checks: number;
  correct: number;
  /** Mandatory checks that gave no result. */
  skipped: number;
  /** Writes beyond the first to the same cell or field, or repeated visits to a page that must be read once. */
  duplicateWrites: number;
}

export interface Sample extends Correctness {
  wallMs: number;
  activeMs: number;
  /** From the start of the run to the first result confirmed against the page or table. */
  firstVerifiedMs: number;
  approvalMs?: number;
  networkMs?: number;
  overlapMs?: number;
  modelCalls?: number;
  modelTokens?: number;
  tabs?: number;
  memoryMb?: number;
  /** Items completed (checks, contacts, rows, fields). */
  items: number;
}

export interface Spread {
  p50: number;
  p95: number;
  min: number;
  max: number;
  sd: number;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Nearest-rank percentiles: with fewer than 20 samples, p95 is the slowest run. */
export function spread(values: readonly number[]): Spread {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.max(0, Math.ceil(p * s.length) - 1)]!;
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const sd = s.length > 1 ? Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / (s.length - 1)) : 0;
  return { p50: round(q(0.5)), p95: round(q(0.95)), min: round(s[0]!), max: round(s.at(-1)!), sd: round(sd) };
}

export interface RowInput {
  workload: string;
  phase: Phase;
  runtime: 'node' | 'chromium';
  unit: string;
  samples: readonly Sample[];
  /** Metrics this path cannot produce, each with the reason. Never estimated. */
  unmeasured?: Record<string, string>;
  /** Initial target of #338 (warm runs only, informational). */
  targetP95Ms?: number;
}

const OPTIONAL = ['approvalMs', 'networkMs', 'overlapMs', 'modelCalls', 'modelTokens', 'tabs', 'memoryMb'] as const;

/** One result row. A metric missing from any sample must be declared unmeasured, so a gap is never silent. */
export function resultRow({ samples, unmeasured = {}, targetP95Ms, ...id }: RowInput) {
  if (!samples.length) throw new Error(`${id.workload}: no samples`);
  const got = (k: (typeof OPTIONAL)[number]) => {
    const values = samples.map((s) => s[k]);
    if (values.every((v) => v !== undefined)) {
      if (unmeasured[k]) throw new Error(`${id.workload}: ${k} is measured and declared unmeasured`);
      return values;
    }
    if (!unmeasured[k]) throw new Error(`${id.workload}: ${k} has no value and no reason`);
    return undefined;
  };
  const time = (k: 'approvalMs' | 'networkMs' | 'overlapMs') => {
    const v = got(k);
    return v ? { [k]: spread(v) } : {};
  };
  const most = (k: 'modelCalls' | 'modelTokens' | 'tabs' | 'memoryMb') => {
    const v = got(k);
    return v ? { [k]: round(Math.max(...v)) } : {};
  };
  const sum = (k: keyof Correctness) => samples.reduce((n, s) => n + s[k], 0);
  return {
    scenario: `${id.workload} (${id.phase})`,
    ...id,
    samples: samples.length,
    ms: {
      wall: spread(samples.map((s) => s.wallMs)),
      active: spread(samples.map((s) => s.activeMs)),
      firstVerified: spread(samples.map((s) => s.firstVerifiedMs)),
      ...time('approvalMs'),
      ...time('networkMs'),
      ...time('overlapMs'),
    },
    ...most('modelCalls'),
    ...most('modelTokens'),
    ...most('tabs'),
    ...most('memoryMb'),
    throughputPerSecond: round(samples.reduce((n, s) => n + s.items, 0) / (samples.reduce((n, s) => n + s.wallMs, 0) / 1000)),
    correctness: { checks: sum('checks'), correct: sum('correct'), skipped: sum('skipped'), duplicateWrites: sum('duplicateWrites') },
    ...(targetP95Ms !== undefined && { targetP95Ms }),
    ...(Object.keys(unmeasured).length && { unmeasured }),
  };
}
export type ResultRow = ReturnType<typeof resultRow>;

/** Compares what happened with the fixture's truth. An absent answer is skipped, never wrong or right. */
export function grade(expected: ReadonlyMap<string, string>, actual: ReadonlyMap<string, string>, writes: ReadonlyMap<string, number> = new Map()): Correctness {
  let correct = 0;
  let skipped = 0;
  for (const [k, v] of expected) {
    if (!actual.has(k)) skipped++;
    else if (actual.get(k) === v) correct++;
  }
  return { checks: expected.size, correct, skipped, duplicateWrites: [...writes.values()].reduce((n, w) => n + Math.max(0, w - 1), 0) };
}

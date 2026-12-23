/**
 * #354: cost of redacting and grouping QA observations. 1,000 synthetic
 * observations: 50 defects over 4 viewports and 5 runs, each with text that
 * needs redaction, form values, a log excerpt and a masked image. Nothing is
 * asserted about time. Synthetic, Node only; not a live or in-browser
 * measurement. `npm run bench:qa-findings`.
 */
import { cpus } from 'node:os';
import { expect, it } from 'vitest';
import { buildSnapshot } from '../../src/qa/findings/group';
import { redactObservation, type RedactedObservation } from '../../src/qa/findings/redact';
import { restoreSnapshot, serializeSnapshot } from '../../src/qa/findings/snapshot';
import { raw } from '../fixtures/qa/observations';

const RUNS = 20;
const VIEWPORTS = [320, 390, 768, 1280];
const box = { x: 10, y: 10, width: 50, height: 20 };

const input = Array.from({ length: 1_000 }, (_, i) =>
  raw({
    id: `obs-${i}`,
    runId: `run-${Math.floor(i / 200)}`,
    rule: `rule-${i % 50}`,
    url: `https://shop.example.test/product/${i}?ref=mail`,
    viewport: { width: VIEWPORTS[Math.floor(i / 50) % 4]!, height: 800 },
    actual: `Row ${i} shows buyer${i}@example.com instead of the order at https://shop.example.test/order/${i}?t=1`,
    observedAt: i,
    formValues: [{ field: 'Full name', value: 'Avery Fictional' }],
    evidence: [
      { kind: 'text', ref: 'log-1', text: `Saving for Avery Fictional failed. ${'Request finished without a body. '.repeat(20)}` },
      { kind: 'image', ref: 'shot-1', note: 'Order list', regions: [box], mask: { sourceRef: 'shot-1', maskedRef: 'shot-1m', covered: [box] } },
    ],
  }),
);

const pct = (xs: number[], p: number) => +[...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1);

it('redacts, groups, exports and restores 1,000 observations', async () => {
  const times: Record<string, number[]> = { redact: [], group: [], serialize: [], restore: [] };
  const timed = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await run();
    times[name]!.push(performance.now() - t0);
    return out;
  };
  let bytes = 0;
  for (let i = 0; i < RUNS; i++) {
    const observations = await timed('redact', () => input.map((o) => redactObservation(o)).flatMap((r): RedactedObservation[] => (r.ok ? [r.value] : [])));
    const snapshot = await timed('group', () => buildSnapshot(observations));
    const json = await timed('serialize', () => serializeSnapshot(snapshot));
    const back = await timed('restore', () => restoreSnapshot(json));
    expect(snapshot.defects).toHaveLength(50);
    expect(snapshot.defects.every((f) => f.occurrences.length === 20)).toBe(true);
    expect(json).not.toMatch(/buyer\d|Avery/);
    expect(back.ok && back.refused).toEqual([]);
    bytes = json.length;
  }
  const ms = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95) }]));
  console.log(`BENCH ${JSON.stringify({ bench: 'qa_findings', synthetic: true, observations: input.length, findings: 50, runs: RUNS, bytes, ms, cpu: cpus()[0]?.model, node: process.version })}`);
});

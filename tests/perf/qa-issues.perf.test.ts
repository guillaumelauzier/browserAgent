// @vitest-environment node
/**
 * #356: cost of previewing and posting an issue, and the number of requests to
 * GitHub, with 300 recent issues in the repository. Nothing is asserted about
 * time. Synthetic mock without network delay, Node with fake-indexeddb; not an
 * in-browser measurement. `npm run bench:qa-issues`.
 */
import 'fake-indexeddb/auto';
import { cpus } from 'node:os';
import { expect, it } from 'vitest';
import { REPO, created, issueHarness } from '../fixtures/qa/issueHarness';

const RUNS = 30;
const pct = (xs: number[], p: number) => +[...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1);

it('previews and posts one issue', async () => {
  const times: Record<string, number[]> = { preview: [], publish: [] };
  const requests: Record<string, number> = {};
  for (let i = 0; i < RUNS; i++) {
    const h = await issueHarness();
    for (let n = 0; n < 300; n++) h.github.addIssue(REPO, { title: `Synthetic issue ${n}`, body: 'Some text. '.repeat(100) });
    const t0 = performance.now();
    const p = await h.publisher.preview(h.input({ evidence: ['run-1/obs-1/log-1'] }));
    const t1 = performance.now();
    requests.preview = h.github.record.requests.length;
    await h.publisher.publish(p.id, p.digest);
    times.preview!.push(t1 - t0);
    times.publish!.push(performance.now() - t1);
    requests.publish = h.github.record.requests.length - requests.preview;
    expect(created(h)).toHaveLength(1);
  }
  const ms = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95) }]));
  console.log(`BENCH ${JSON.stringify({ bench: 'qa_issues', synthetic: true, issues: 300, runs: RUNS, requests, ms, cpu: cpus()[0]?.model, node: process.version })}`);
});

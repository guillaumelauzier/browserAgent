import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { expect, FIXTURE, test } from './fixtures';

// Opt-in real-tab measurement (#59): time for the real extension (session tabs,
// #66) to open N projects × 3 local mock conversation tabs in Chromium and see
// them loaded. Skipped unless BENCH_E2E=1, so it never runs in normal CI:
//   BENCH_E2E=1 npm run bench:tabs
// Only the local mock pages from tests/e2e/mockChat.mjs are used; nothing is
// typed or sent (asserted against the mock server log). BENCH_OUT=<file.json>
// writes the raw results.

const SIZES = [1, 4, 8] as const; // × 3 tabs = 3, 12, 24 (the batch cap is 30)
const REPS = Number(process.env.BENCH_REPS ?? 5);

interface Stats {
  n: number;
  p50: number;
  p95: number;
  max: number;
}
function stats(values: number[]): Stats {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
  const r = (x: number) => Math.round(x * 10) / 10;
  return { n: s.length, p50: r(q(0.5)), p95: r(q(0.95)), max: r(s.at(-1) ?? 0) };
}

const reset = () => fetch(`${FIXTURE}/mock-chat-ctl/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const mockLog = async () => ((await (await fetch(`${FIXTURE}/mock-chat-ctl/state`)).json()) as { log: unknown[] }).log;

interface OpenResult {
  executed: boolean;
  opened: number;
  reused: number;
  needsAttention: number;
  failed: number;
  warning?: string;
}

test.skip(!process.env.BENCH_E2E, 'Opt-in benchmark: set BENCH_E2E=1 (npm run bench:tabs).');

test('session tabs: time to open N projects × 3 mock conversation tabs', async ({ send, context, panel }) => {
  test.setTimeout(15 * 60_000);
  const call = async <T>(msg: Record<string, unknown>): Promise<T> => {
    const r = await send<T>(msg);
    if (!r.ok) throw new Error(`router error: ${r.error.message}`);
    return r.data;
  };
  const mockTabs = () => context.pages().filter((p) => p.url().includes('/mock-chat/'));
  const rows: Record<string, unknown>[] = [];
  let seq = 0;
  for (const n of SIZES) {
    const openMs: number[] = [];
    const reuseMs: number[] = [];
    for (let rep = 0; rep < REPS; rep++) {
      await reset();
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const tag = `perf${String(++seq).padStart(4, '0')}`;
        const p = await call<{ id: string }>({
          type: 'loopCreate',
          input: {
            projectName: `Perf tabs ${tag}`,
            coordinatorUrl: `${FIXTURE}/mock-chat/chatgpt/c/coord-${tag}`,
            perplexity: { url: `${FIXTURE}/mock-chat/perplexity/c/pplx-${tag}` },
            gemini: { url: `${FIXTURE}/mock-chat/gemini/c/gem-${tag}` },
            autoOpenOnSave: false,
          },
        });
        ids.push(p.id);
      }
      expect(mockTabs()).toHaveLength(0);

      const t0 = performance.now();
      const opened = await call<OpenResult>({ type: 'loopTabsOpen', scope: { kind: 'all' }, confirmed: true });
      openMs.push(performance.now() - t0);
      expect(opened, JSON.stringify(opened)).toMatchObject({ executed: true, opened: 3 * n, reused: 0, needsAttention: 0, failed: 0 });
      expect(mockTabs()).toHaveLength(3 * n);

      const t1 = performance.now();
      const again = await call<OpenResult>({ type: 'loopTabsOpen', scope: { kind: 'all' }, confirmed: true });
      reuseMs.push(performance.now() - t1);
      expect(again).toMatchObject({ executed: true, opened: 0, reused: 3 * n });

      // Nothing was typed or sent to any conversation.
      expect(await mockLog()).toEqual([]);

      for (const id of ids) await call({ type: 'loopTabsClose', projectId: id });
      await expect.poll(() => mockTabs().length, { timeout: 30_000 }).toBe(0);
      for (const id of ids) await call({ type: 'loopDelete', id });
    }
    rows.push({ projects: n, tabs: 3 * n, repetitions: REPS, openMs: stats(openMs), reuseMs: stats(reuseMs) });
  }
  const report = { env: { node: process.version, userAgent: await panel.evaluate(() => navigator.userAgent), cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString() }, sessionTabs: rows };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(report, null, 2)}\n`);
});

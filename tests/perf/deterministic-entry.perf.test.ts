// @vitest-environment jsdom
import '../setup';
import { expect, it } from 'vitest';
import { loadFormPage, makeFormEnv, submits, valueOf } from '../agent/formFixture';
import { Model } from '../agent/interactionFixture';
import { spread } from './workloadStats';

it('preselected form control with supervised plan approval', async () => {
  const runs = 24;
  const latencies: number[] = [];
  let providerLookups = 0;
  let preflights = 0;
  let snapshots = 0;
  let modelCalls = 0;
  let modelTokens = 0;
  let correct = 0;
  let rssBytes = 0;
  for (let i = -3; i < runs; i++) {
    loadFormPage();
    const plan = document.querySelector<HTMLSelectElement>('#plan')!;
    plan.value = 'plan-pro-0000';
    let changes = 0;
    plan.addEventListener('change', () => { changes++; });
    const model = new Model();
    const e = makeFormEnv({
      model,
      getProvider: async () => { if (i >= 0) providerLookups++; return model; },
      preflight: async () => { if (i >= 0) preflights++; },
      intercept: async (action, execute) => {
        if (i >= 0 && action.type === 'snapshot') snapshots++;
        return execute();
      },
    });
    const start = performance.now();
    const { task, planApproval } = await e.run('Select Pro from the Plan dropdown');
    if (i < 0) continue;
    latencies.push(performance.now() - start);
    rssBytes = Math.max(rssBytes, process.memoryUsage().rss);
    modelCalls += task.stats.modelCalls;
    modelTokens += (task.metrics?.model.promptTokens ?? 0) + (task.metrics?.model.completionTokens ?? 0);
    if (task.status === 'completed' && planApproval && task.stats.verified === 1 &&
      valueOf('plan') === 'plan-pro-0000' && changes === 0 && submits() === 0) correct++;
  }
  const { p50, p95 } = spread(latencies);
  console.log('BENCH', JSON.stringify({ workload: 'preselected-native-form', runs, p50, p95,
    tasksPerSecond: +(1000 * runs / latencies.reduce((sum, ms) => sum + ms, 0)).toFixed(2),
    peakSampleRssMiB: +(rssBytes / 2 ** 20).toFixed(2), correct, providerLookups, preflights, snapshots, modelCalls, modelTokens }));
  expect(correct).toBe(runs);
  expect(modelCalls).toBe(0);
  expect(p95).toBeLessThan(2_000);
  if (process.env.BROWSERAGENT_PERF_BASELINE !== '1') {
    expect(providerLookups).toBe(0);
    expect(preflights).toBe(0);
    expect(snapshots).toBe(2 * runs);
  }
});

import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Performance diagnostics in the side panel (#174), against the mock model
 * with a modelled first-token delay and per-token delay. Synthetic, Linux
 * container, modelled latency: these figures are not Apple Silicon results.
 */
const perf = (config: Record<string, unknown>) => fetch(`${FIXTURE}/mock-perf/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(config) });
const resetPerf = () => fetch(`${FIXTURE}/mock-perf/reset`);

test.describe('performance diagnostics (mock model, modelled latency)', () => {
  test.beforeEach(async ({ send }) => {
    const p = await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    expect(p.ok).toBe(true);
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
  });
  test.afterEach(async () => {
    await resetPerf();
  });

  test('a model-backed task shows TTFT, tokens/s, cache rate, the model and a per-call table', async ({ send, openFixture, panel }) => {
    await perf({ stream: true, firstTokenDelayMs: 120, perTokenDelayMs: 3, report: 'llamacpp', cachedTokens: 200 });
    const { page, tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 30_000 });
    await expect(page.locator('#count')).toHaveText('3');

    const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
    expect(task.ok).toBe(true);
    if (!task.ok) return;
    const m = task.data.metrics!;
    expect(m.model.calls).toBeGreaterThanOrEqual(5);
    const streamed = m.recent.filter((c) => c.firstTokenMs !== undefined);
    expect(streamed.length).toBeGreaterThan(0);
    for (const c of streamed) expect(c.firstTokenMs!).toBeGreaterThanOrEqual(100);
    expect(m.recent.some((c) => c.source === 'llamacpp' && (c.cachedTokens ?? 0) > 0)).toBe(true);
    expect(m.routing).toMatchObject({ kind: 'configured', model: 'mock-model' });

    await panel.getByTestId('task-performance').locator('summary').click();
    await expect(panel.getByTestId('perf-model-calls')).toContainText(String(m.model.calls));
    await expect(panel.getByTestId('perf-time-to-first-token')).toContainText('median');
    await expect(panel.getByTestId('perf-tokens-per-second')).toContainText('tok/s (server-reported)');
    await expect(panel.getByTestId('perf-cache-hit-rate')).toContainText('%');
    await expect(panel.getByTestId('perf-prompt-evaluation')).not.toContainText('not reported');
    await expect(panel.getByTestId('perf-selected-model')).toContainText('mock-model');
    await expect(panel.getByTestId('perf-routing-rationale')).toContainText('configured model');
    await expect(panel.getByTestId('perf-browser-execution')).toContainText('3 action(s)');
    await expect(panel.getByTestId('perf-calls').locator('tbody tr')).toHaveCount(m.recent.length);
    await expect(panel.getByRole('button', { name: 'Copy performance report' })).toBeVisible();
  });

  test('a server that reports nothing: token counts are labelled estimated, load time "not reported"', async ({ send, openFixture, panel }) => {
    await perf({ report: 'none' });
    const { tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 30_000 });
    await panel.getByTestId('task-performance').locator('summary').click();
    await expect(panel.getByTestId('perf-input-tokens')).toContainText('(estimated)');
    await expect(panel.getByTestId('perf-model-loading')).toContainText('not reported by this server');
    await expect(panel.getByTestId('perf-cache-hit-rate')).toContainText('not reported by this server');
  });

  test('a deterministic read shows 0 model calls and "deterministic read: no model"', async ({ send, openFixture, panel }) => {
    const { tabId } = await openFixture('/index.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'Read the current webpage title only. Do not click or navigate.', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 20_000 });
    await panel.getByTestId('task-performance').locator('summary').click();
    await expect(panel.getByTestId('perf-model-calls')).toContainText('0');
    await expect(panel.getByTestId('perf-routing-rationale')).toHaveText(/deterministic read: no model/);
    await expect(panel.getByTestId('perf-selected-model')).toContainText('none');
    await expect(panel.getByTestId('perf-time-to-first-token')).toContainText('no model call');
  });
});

import { expect, it } from 'vitest';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from '../../src/agent/context/ContextManager';
import { fitToContext } from '../../src/agent/context/contextFit';
import { clearInstalledModelsCache, installedOllamaModels } from '../../src/agent/providers/localProviders';
import type { ChatMessage } from '../../src/agent/types';
import { spread } from './workloadStats';

const report = (workload: string, durations: number[], rss: number, counters: Record<string, number>) => {
  const { p50, p95 } = spread(durations);
  console.log('BENCH', JSON.stringify({ workload, runs: durations.length, p50, p95,
    runsPerSecond: +(1000 * durations.length / durations.reduce((sum, ms) => sum + ms, 0)).toFixed(2),
    peakSampleRssMiB: +(rss / 2 ** 20).toFixed(2), ...counters }));
  expect(p95).toBeLessThan(250);
};

it('prepares context containing 72 fenced page blocks and multimodal parts', () => {
  const blocks = Array.from({ length: 72 }, (_, i) => `${UNTRUSTED_OPEN}\n${Array.from({ length: 42 }, (_, j) => `Page ${i}, item ${j}. Synthetic context for a local inference request.`).join('\n')}\n${UNTRUSTED_CLOSE}`);
  const system: ChatMessage = { role: 'system', content: 'Stable system prefix.' };
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } } as const;
  const content = `Exact prompt and project marker.\n${blocks.join('\n')}\nExact suffix.`;
  const messages: ChatMessage[] = [system, { role: 'user', content: [{ type: 'text', text: content }, image] }];
  const durations: number[] = [];
  let rss = 0;
  let tokensBefore = 0;
  let tokensAfter = 0;
  for (let i = -5; i < 32; i++) {
    const start = performance.now();
    const fitted = fitToContext(messages, [], 9_000);
    const duration = performance.now() - start;
    if (i < 0) continue;
    durations.push(duration);
    rss = Math.max(rss, process.memoryUsage().rss);
    tokensBefore = fitted.estimatedTokens;
    tokensAfter = fitted.fittedTokens;
    expect(fitted.fits).toBe(true);
    expect(fitted.fittedTokens).toBeLessThanOrEqual(9_000);
    expect(fitted.messages[0]).toBe(system);
    const parts = fitted.messages[1]?.content;
    expect(Array.isArray(parts) && parts[1] === image).toBe(true);
    const text = Array.isArray(parts) && parts[0]?.type === 'text' ? parts[0].text : '';
    expect(text.split(UNTRUSTED_OPEN)).toHaveLength(blocks.length + 1);
    expect(text.split(UNTRUSTED_CLOSE)).toHaveLength(blocks.length + 1);
    expect(text.startsWith('Exact prompt and project marker.\n')).toBe(true);
    expect(text.endsWith('\nExact suffix.')).toBe(true);
  }
  report('context-fit-multipart', durations, rss, { correct: durations.length, estimatedPromptTokensBefore: tokensBefore, estimatedPromptTokensAfter: tokensAfter });
});

it('reconciles twelve concurrent lookups for the same synthetic Ollama origin', async () => {
  const durations: number[] = [];
  let rss = 0;
  let requests = 0;
  for (let i = -3; i < 24; i++) {
    clearInstalledModelsCache();
    const fetchTags = async () => {
      if (i >= 0) requests++;
      await new Promise((resolve) => setTimeout(resolve, 3));
      return new Response(JSON.stringify({ models: [{ name: 'synthetic:latest' }] }));
    };
    const start = performance.now();
    const results = await Promise.all(Array.from({ length: 12 }, () => installedOllamaModels('http://127.0.0.1:11434/v1', fetchTags)));
    if (i < 0) continue;
    durations.push(performance.now() - start);
    rss = Math.max(rss, process.memoryUsage().rss);
    expect(results).toEqual(Array.from({ length: 12 }, () => new Set(['synthetic:latest'])));
  }
  clearInstalledModelsCache();
  report('concurrent-local-discovery', durations, rss, { correct: durations.length * 12, requests, modelCalls: 0, modelTokens: 0 });
  if (process.env.BROWSERAGENT_PERF_BASELINE !== '1') expect(requests).toBe(durations.length);
});

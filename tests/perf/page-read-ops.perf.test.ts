/**
 * #144 benchmark: the seven simple browser reads (title, address, visible
 * text, headings, links, metadata, open tabs) through the whole task
 * pipeline — scope, plan, approval, dispatch, evidence, report — with a model
 * that must never be called. Prints one BENCH line per operation (median and
 * p95 of 25 runs). `npm run bench:pageread`. Synthetic page; the browser is
 * simulated, so the times are the extension's own overhead, not Chrome's.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { chatLikeBrowser } from '../fixtures/chatLikePage';

const OPS: [string, string][] = [
  ['title', 'Read the current webpage title only. Do not click or navigate.'],
  ['url', 'What is the URL of the current tab?'],
  ['visible_text', 'Extract the visible text from the current webpage. Do not interact with any elements.'],
  ['headings', 'List the headings on this page. Do not click anything.'],
  ['links', 'Extract all links and their destinations from the current webpage. Do not interact with any elements.'],
  ['metadata', 'Read the page metadata. Do not navigate.'],
  ['tabs', 'List my open tabs. Do not switch tabs.'],
];
const RUNS = 25;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

describe('#144 deterministic page reads benchmark', () => {
  for (const [op, prompt] of OPS) {
    it(op, async () => {
      const wall: number[] = [];
      let modelCalls = 0;
      let browserActions = 0;
      for (let i = 0; i < RUNS; i++) {
        const browser = chatLikeBrowser();
        const orch = new ExecutionOrchestrator({
          repo: new MemoryTaskRepository(),
          executeAction: browser.execute,
          getProvider: async () => ({ complete: async () => (modelCalls++, Promise.reject(new Error('the model must not be called'))) }),
          getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { executionMode: 'supervised' }),
          getTab: async () => browser.tab() as never,
          cancelApprovals: () => undefined,
          emit: () => undefined,
          keepAlive: () => () => undefined,
          sleep: async () => undefined,
        });
        const t0 = performance.now();
        const started = await orch.start({ instruction: prompt, tabId: 1 });
        await orch.idle(started.id);
        await orch.approvePlan(started.id, true); // approval excluded from nothing here: it is immediate
        await orch.idle(started.id);
        const t = await orch.get(started.id);
        wall.push(performance.now() - t0);
        expect(t.status).toBe('completed');
        browserActions += browser.actions.length;
      }
      const line = { op, runs: RUNS, modelCalls, browserActionsPerRun: browserActions / RUNS, medianMs: +pct(wall, 50).toFixed(2), p95Ms: +pct(wall, 95).toFixed(2) };
      console.log(`BENCH ${JSON.stringify(line)}`);
      expect(modelCalls).toBe(0);
      expect(line.p95Ms).toBeLessThan(5_000);
    });
  }
});

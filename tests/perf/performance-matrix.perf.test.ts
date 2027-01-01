import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { checkPerfConsistency, summarizePerformance } from '../../src/agent/perf/performanceSummary';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { DomainProfile } from '../../src/security/policy/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type ActionResult } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { performanceLines } from '../../src/ui/components/agent/performanceReport';
import { element, fakeScreenshots } from '../integration/fakes';
import { scriptedModel, syntheticSite, type CallView, type SitePage, type Wire } from './inferenceHarness';

const URL = 'https://matrix.example.test/';
const PROFILE: DomainProfile = { domain: 'matrix.example.test', mode: 'approve_changes' };
const REPEATS = 5;
const APPROVAL_DELAY_MS = 20;
const FIRST_CHUNK_DELAY_MS = 12;
const CONTENT_DELAY_MS = 4;
const RESEND_DELAY_MS = 40;
const MODEL = 'synthetic-matrix';
const BASE_URL = 'http://localhost:11434/v1';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const modes = ['supervised', 'autonomous'] as const;

const scenarios = {
  read: { instruction: 'List the headings on this page. Do not click anything.', mutations: [], actions: ['inspectPage'] },
  write: {
    instruction: 'Enter 12345 into the number input and verify its value. Do not submit anything.',
    mutations: ['type:e1'], actions: ['type'],
  },
  compound: {
    instruction: 'Click the Add Element button. Wait for the Delete button to appear. Count the Delete buttons.',
    mutations: ['click:e2'], actions: ['click'],
  },
  negative: { instruction: 'Verify there are exactly 3 Delete buttons', mutations: [], actions: ['snapshot'] },
  recovery: {
    instruction: 'Exercise the synthetic controls and explain the result.',
    mutations: ['click:e3', 'click:e4', 'click:e5', 'click:e6'], actions: ['click', 'click', 'click', 'click'],
  },
} as const;

type Scenario = keyof typeof scenarios;
type Mode = typeof modes[number];

function modelAnswer(call: CallView): Wire {
  if (call.purpose === 'interpret') {
    return { name: 'submit_task', args: { goal: 'Exercise the fixture controls', inputs: {}, constraints: [], success_criteria: ['Recovery control changed'] } };
  }
  if (call.purpose === 'plan') {
    return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Exercise the fixture controls' }] } };
  }
  if (call.purpose === 'decide') {
    if (call.n <= 4) return { name: 'click', args: { ref: `e${call.n + 2}` } };
    return { name: 'step_done', args: { evidence: 'The recovery control changed.' } };
  }
  throw new Error(`Unexpected model phase ${call.purpose}`);
}

function fixture(mode: Mode, scenario: Scenario) {
  const page: SitePage = { url: URL, title: 'Synthetic matrix', elements: [], text: 'Synthetic controls', headings: ['Synthetic controls'], links: [] };
  const site = syntheticSite({ [URL]: page }, URL);
  const settings = mergeSettings(DEFAULT_SETTINGS, { executionMode: mode, privacy: { allowExternalModelText: true } });
  const approvals = new ApprovalManager();
  const controller = new BrowserController({
    tabs: site.tabs, navigation: site.nav, content: site.content, screenshots: fakeScreenshots,
    approvals, audit: new MemoryAuditLog(), getSettings: async () => settings, emit: () => undefined,
  });

  const writes: string[] = [];
  const dispatches: { action: BrowserAction; result: ActionResult }[] = [];
  const actionWaits: number[] = [];
  const pendingApprovals = new Map<string, number>();
  approvals.onChange((event) => {
    if (event.type === 'requested') {
      const id = event.approval.id;
      pendingApprovals.set(id, performance.now());
      setTimeout(() => approvals.resolve(id, true), APPROVAL_DELAY_MS);
    } else if (event.type === 'resolved') {
      actionWaits.push(performance.now() - pendingApprovals.get(event.id)!);
      pendingApprovals.delete(event.id);
    }
  });

  const add = element({ ref: 'e2', name: 'Add Element' });
  const deleteButton = (i: number) => element({ ref: `e${20 + i}`, name: 'Delete' });
  let value = '';
  let recovered = false;
  function reset() {
    value = '';
    recovered = false;
    page.elements = [
      element({ ref: 'e1', name: 'number', role: 'spinbutton', tag: 'input', type: 'number', editable: true, value }),
      add,
      element({ ref: 'e3', name: 'No effect' }),
      element({ ref: 'e4', name: 'Wrong effect' }),
      element({ ref: 'e5', name: 'Unavailable' }),
      element({ ref: 'e6', name: 'Recovery control' }),
      ...(scenario === 'negative' ? [deleteButton(1), deleteButton(2)] : []),
    ];
    site.reset();
    writes.length = dispatches.length = actionWaits.length = 0;
  }
  site.content.handlers.perform = async ({ action }: { action: BrowserAction }) => {
    if ((action.type !== 'click' && action.type !== 'type') || !action.target?.ref) throw new Error('Unexpected fixture action');
    const ref = action.target.ref;
    writes.push(`${action.type}:${ref}`);
    await sleep(CONTENT_DELAY_MS);
    const target = page.elements.find((candidate) => candidate.ref === ref)!;
    if (ref === 'e3') return { verification: { status: 'no_observable_change', evidence: [] } };
    if (ref === 'e4') return { verification: { status: 'failed', evidence: ['Fixture observed the wrong effect'] } };
    if (ref === 'e5') throw new AgentError('TARGET_NOT_FOUND', 'Fixture control disappeared during dispatch');
    if (action.type === 'type' && ref === 'e1') target.value = value = action.text;
    else if (action.type === 'click' && ref === 'e2') page.elements.push(deleteButton(1));
    else if (action.type === 'click' && ref === 'e6') recovered = true;
    else throw new Error('Unexpected fixture target');
    return { target, verification: { status: 'verified', evidence: ['Fixture state changed'] } };
  };

  let warm = false;
  let mock = scriptedModel(modelAnswer);
  const requests: { stream: boolean; at: number; status: number }[] = [];
  let firstChunkAt = 0;
  const provider = new OpenAICompatibleProvider(
    { baseUrl: BASE_URL, model: MODEL, supportsVision: false, timeoutMs: 2_000 },
    undefined,
    async (url, init) => {
      const at = performance.now();
      const body = JSON.parse(String(init.body)) as { stream?: boolean; tools?: unknown[] };
      const request = { stream: body.stream === true, at, status: 200 };
      requests.push(request);
      if (scenario !== 'recovery') throw new Error('Unexpected model request on deterministic row');
      if (body.tools?.length) return mock.fetchFn(url, init);
      if (!requests.some(({ status }) => status === 503)) {
        request.status = 503;
        return new Response('Fixture unavailable', { status: 503, headers: { 'Retry-After': String(RESEND_DELAY_MS / 1000) } });
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (chunk: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          await sleep(FIRST_CHUNK_DELAY_MS);
          firstChunkAt = performance.now();
          send({ choices: [{ index: 0, delta: { content: 'The synthetic recovery control changed.' } }] });
          await sleep(4);
          send({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 12, prompt_tokens_details: { cached_tokens: warm ? 60 : 0 } },
          });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
    1,
    false,
  );
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (action, opts) => {
      const result = await controller.executeAction(action, {
        initiator: 'agent', ...opts, ...(scenario === 'compound' && { domainProfiles: [PROFILE] }),
      });
      dispatches.push({ action, result });
      return result;
    },
    getProvider: async () => provider, getSettings: async () => settings,
    describeProvider: async () => ({ baseUrl: BASE_URL, model: MODEL }),
    getTab: async (id) => site.tabs.get(id).catch(() => undefined),
    cancelApprovals: () => approvals.cancelAll(), emit: () => undefined, keepAlive: () => () => undefined,
    summaryFromLog: scenario !== 'recovery', snapshotDelta: true, nativeRoutes: true, fewerPlanningCalls: true,
  });

  return async (phase: 'cold' | 'warm') => {
    warm = phase === 'warm';
    mock = scriptedModel(modelAnswer);
    requests.length = 0;
    firstChunkAt = 0;
    reset();
    const start = performance.now();
    const { id } = await orch.start({ instruction: scenarios[scenario].instruction, tabId: 1 });
    await orch.idle(id);
    let task = await orch.get(id);
    let observedPlanWait = 0;
    if (task.status === 'awaiting_plan_approval') {
      const observedAt = performance.now();
      await sleep(APPROVAL_DELAY_MS);
      expect(summarizePerformance(task).timing.planApprovalMs).toBeGreaterThanOrEqual(APPROVAL_DELAY_MS - 2);
      observedPlanWait = performance.now() - observedAt;
      await orch.approvePlan(id, true);
      await orch.idle(id);
      task = await orch.get(id);
    }
    const observedWall = performance.now() - start;
    return { task, writes, dispatches, actionWaits, observedPlanWait, observedWall, requests, firstChunkAt, value, recovered };
  };
}

function p95(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
}

function measured(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (ms: number) => Math.round(ms * 100) / 100;
  return { median: round(sorted[Math.floor(values.length / 2)]!), p95: round(p95(values)) };
}

describe.each(modes)('#174/#245 synthetic performance matrix (%s)', (mode) => {
  it.each(Object.keys(scenarios) as Scenario[])('%s: checks each cold and warm sample against the fixture trace', async (scenario) => {
    type Sample = Awaited<ReturnType<ReturnType<typeof fixture>>>;
    const aggregate: Record<'cold' | 'warm', ReturnType<typeof verify>[]> = { cold: [], warm: [] };

    function verify(sample: Sample, phase: 'cold' | 'warm') {
      const { task, dispatches, requests } = sample;
      const summary = summarizePerformance(task);
      const report = summary.timing;
      const displayed = Object.fromEntries(performanceLines(summary).map(([label, value, id]) => [id, { label, value }]));
      expect(task.status, task.error ?? task.summary).toBe('completed');
      expect(sample.writes).toEqual(scenarios[scenario].mutations);
      expect(checkPerfConsistency(summary)).toEqual([]);
      expect(report.wallMs).toBe(task.updatedAt - task.createdAt);
      // Our external timer also includes start-up before the task is created and the final read of its result.
      expect(report.wallMs).toBeLessThanOrEqual(sample.observedWall + 2);
      expect(report.activeMs).toBeLessThanOrEqual(report.wallMs);
      expect(sample.observedWall).toBeLessThan(scenario === 'recovery' ? 1_000 : 500);
      const usedDispatches = dispatches.filter(({ action }) => action.type !== 'snapshot' || scenario === 'negative');
      const actionEntries = task.log.filter((entry) => entry.actionType && entry.outcome);
      expect(summary.browserActions).toBe(task.stats.actions);
      expect(actionEntries.map((entry) => entry.actionType)).toEqual(scenarios[scenario].actions);
      expect(usedDispatches.map(({ action }) => action.type)).toEqual(scenarios[scenario].actions);
      expect(summary.browserActions).toBe(usedDispatches.length);
      const totals = { verified: 0, unverified: 0, failed: 0 };
      for (const { result } of usedDispatches) {
        if (!result.success || result.verification.status === 'failed') totals.failed++;
        else if (result.verification.status === 'verified') totals.verified++;
        else if (result.verification.status !== 'not_applicable') totals.unverified++;
      }
      expect(actionEntries.map(({ outcome }) => outcome?.verification)).toEqual(usedDispatches.map(({ result }) => result.verification.status));
      // An assertion that did not hold counts as a failed check, not as a verified read (#238).
      if (scenario === 'negative') totals.failed++;
      expect(task.stats).toMatchObject(totals);
      expect(displayed['browser-execution']?.value).toContain(`${usedDispatches.length} action(s)`);
      expect(displayed['browser-execution']?.label).toContain('recorded approval waits excluded');
      expect(displayed['routing-rationale']?.value).toBe(summary.routing?.rationale);
      expect(sample.actionWaits).toHaveLength(scenario === 'compound' ? 1 : 0);
      expect(sample.observedPlanWait > 0).toBe(mode === 'supervised');
      const actionWaitMs = sample.actionWaits.reduce((sum, duration) => sum + duration, 0);
      expect(Math.abs((report.actionApprovalMs ?? 0) - actionWaitMs)).toBeLessThan(8);
      if (mode === 'supervised') {
        expect(report.planApprovalMs).toBeGreaterThanOrEqual(sample.observedPlanWait - 2);
        expect(report.planApprovalMs).toBeLessThanOrEqual(report.wallMs - report.activeMs + 2);
      } else {
        expect(report.planApprovalMs ?? 0).toBe(0);
      }
      expect(report.activeMs).toBe(report.browserMs + (report.actionApprovalMs ?? 0) + report.modelWindowMs + report.unattributedMs);
      // Browser time includes the snapshots used as evidence; action counters still exclude them.
      const browserWithApprovalMs = dispatches.reduce((sum, { result }) => sum + result.durationMs, 0);
      const controllerApprovalMs = dispatches.reduce((sum, { result }) => sum + (result.approvalWaitMs ?? 0), 0);
      expect(report.browserMs).toBe(browserWithApprovalMs - controllerApprovalMs);
      expect(report.browserMs).toBeGreaterThanOrEqual(sample.writes.length * (CONTENT_DELAY_MS - 2));
      expect(summary.attempts.sent).toBe(requests.length);
      expect(summary.modelCalls).toBe(task.stats.modelCalls);

      if (scenario === 'write') expect(sample.value).toBe('12345');
      if (scenario === 'compound') {
        expect(task.variables.count_delete).toBe(1);
        expect(browserWithApprovalMs - report.browserMs).toBeGreaterThanOrEqual(APPROVAL_DELAY_MS - 2);
        expect(displayed['action-approval-time']?.value).toBe(`${report.actionApprovalMs} ms`);
      }
      if (scenario === 'negative') {
        expect(task.report?.objective.status).toBe('assertion_failed');
        expect(task.summary).toMatch(/Assertion failed:.*found 2/);
      }
      if (scenario === 'recovery') {
        expect(sample.recovered).toBe(true);
        expect(totals).toEqual({ verified: 1, unverified: 1, failed: 2 });
        expect(requests.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200, 503, 200]);
        expect(summary.attempts).toMatchObject({ requests: 7, completed: 7, retried: 0, providerResends: 1 });
        expect(summary.retries).toBe(1);
        expect(summary.routing).toEqual({ kind: 'configured', model: MODEL, rationale: 'configured model (single model; no router)' });
        expect(requests.at(-1)!.stream).toBe(true);
        expect(summary.ttft.samples).toBe(1);
        expect(Math.abs(summary.ttft.firstMs! - (sample.firstChunkAt - requests.at(-2)!.at))).toBeLessThan(12);
        expect(summary.ttft.firstMs!).toBeGreaterThanOrEqual(RESEND_DELAY_MS + FIRST_CHUNK_DELAY_MS - 3);
        const cachedTokens = phase === 'warm' ? 60 : 0;
        expect(summary.cache).toEqual({ status: 'reported', cachedTokens, promptTokens: 120, rate: cachedTokens / 120 });
      } else {
        expect(summary.modelCalls).toBe(0);
        expect(summary.retries).toBe(0);
        expect(summary.ttft).toEqual({ samples: 0 });
        expect(summary.cache).toEqual({ status: 'not_reported' });
        expect(summary.routing).toMatchObject({
          kind: 'deterministic',
          rationale: scenario === 'write' || scenario === 'compound'
            ? 'compiled routine: deterministic primitives, no model (Milestone 02)'
            : scenario === 'negative'
              ? 'native route: one rule-parsed action, no model (PERF-13)'
              : 'deterministic read: no model',
        });
      }

      return { wall: sample.observedWall, inclusiveDispatch: task.metrics!.tools.totalMs, active: report.activeMs, model: report.modelWindowMs, browser: report.browserMs, planWait: report.planApprovalMs ?? 0, actionWait: report.actionApprovalMs ?? 0, ttft: summary.ttft.firstMs, cache: summary.cache, route: summary.routing, actions: summary.browserActions, attempts: summary.attempts, objective: task.report?.objective.status, ...totals };
    }

    for (let repeat = 0; repeat < REPEATS; repeat++) {
      const run = fixture(mode, scenario);
      for (const phase of ['cold', 'warm'] as const) aggregate[phase].push(verify(await run(phase), phase));
    }
    for (const phase of ['cold', 'warm'] as const) {
      const samples = aggregate[phase];
      const { wall, inclusiveDispatch, active, model, browser, planWait, actionWait, ttft, ...counts } = samples[0]!;
      const timing = Object.fromEntries((['wall', 'inclusiveDispatch', 'active', 'model', 'browser', 'planWait', 'actionWait'] as const)
        .map((key) => [key, measured(samples.map((sample) => sample[key]))]));
      console.log(JSON.stringify({ mode, scenario, phase, samples: REPEATS, ms: { ...timing, ...(ttft !== undefined && { ttft: measured(samples.map((sample) => sample.ttft!)) }) }, ...counts }));
    }
  });
});

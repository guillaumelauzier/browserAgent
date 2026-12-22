/**
 * #174 baseline: the inference pipeline end to end, per scenario — model
 * calls, prompt/output/reasoning tokens, prefix overlap between consecutive
 * requests, browser operations, redundant work and the context compression
 * ratio — measured on the real orchestrator, provider client, BrowserController
 * (policy and approvals), M6 dispatcher, M7 loop engine and CRM service, with a
 * scripted model and synthetic pages.
 *
 * SYNTHETIC, Linux container, MODELLED latency: the times are the measured
 * counts multiplied by the ASSUMPTIONS tables in ./inferenceHarness.ts. They
 * are not Apple Silicon, Ollama or live results.
 *
 * `npm run bench:inference`; BENCH_OUT=<file.json> writes the raw results and
 * BENCH_SHA=<sha> labels them. Asserts invariants (counts and security
 * outcomes), never timings.
 *
 * PERF-23 live mode: BENCH_LIVE=1 BENCH_BASE_URL=http://127.0.0.1:11434
 * BENCH_MODELS=qwen3:0.6b runs only the live subset (./inferenceLive.ts)
 * against a loopback server and skips every synthetic block. Without
 * BENCH_LIVE nothing below changes.
 */
import { writeFileSync } from 'node:fs';
import { estimateTokens } from '../../src/agent/context/compress';
import { readFileSync as readFixture, readdirSync as listFixtures } from 'node:fs';
import { classifyByRules, decidedByRules, type TaskClass } from '../../src/agent/complexity';
import { decideScope } from '../../src/agent/scope';
import { cpus } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { DEFAULT_TIMING, ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { DispatchOutcome, DispatchRequest, ResearchAssignment, ResearchPlatformAdapter, ResearchProject, ResearchSession } from '../../src/research/types';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { FieldApproval } from '../../src/crm/plan';
import type { SyncJob } from '../../src/crm/sync';
import type { AuditEntry } from '../../src/shared/types/messages';
import { Clock, FakeChatWorld, FakeDrive, delegationJson, readTask, reportJson, type Scripted } from '../integration/loopFakes';
import { syntheticCrm } from '../integration/crmFakes';
import { repeatJob } from '../integration/repeatHarness';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { DEFAULT_OUTPUT_RESERVE_TOKENS, OllamaNativeProvider } from '../../src/agent/providers/OllamaNativeProvider';
import type { ServerCallMetrics } from '../../src/agent/types';
import {
  BROWSER_OP_MS,
  LATENCY_ASSUMPTIONS,
  OUTPUT_TOKENS,
  QUANT_ASSUMPTIONS,
  REASONING_TOKENS,
  TOKEN_ESTIMATE,
  browserTime,
  compressionRatio,
  drive,
  element,
  makeEnv,
  modelTime,
  modelTimeRouted,
  nativeOllamaModel,
  scriptedModel,
  redundancy,
  runTask,
  summarizeCalls,
  syntheticSite,
  type CallRecord,
  type CallView,
  type ModelSize,
  type SitePage,
  type Wire,
} from './inferenceHarness';
import { liveConfigFrom, runLive, type LiveScenario } from './inferenceLive';
import { QUALIFICATION_TASKS, ROLE_MODELS, qualificationFrom, resetUnavailableModels, type QualificationTaskId, type RoutingSettings } from '../../src/agent/providers/routing';
import type { PerformanceProfile } from '../../src/shared/types/settings';

const SIZES: ModelSize[] = ['qwen3:0.6b', 'qwen3:1.7b', 'qwen3:4b', 'qwen3:8b'];
const LABEL = 'synthetic, Linux container, modelled latency';
/** PERF-23: undefined unless BENCH_LIVE=1; throws (aborting the run) on CI or a non-loopback BENCH_BASE_URL. */
const LIVE = liveConfigFrom(process.env);
let liveDoc: Awaited<ReturnType<typeof runLive>> | undefined;
const rows: Record<string, unknown>[] = [];
const extra: Record<string, unknown> = {};

/* ------------------------------------------------------------------ */
/* Synthetic pages                                                     */
/* ------------------------------------------------------------------ */

const ORIGIN = 'https://shop.example.test';
const page = (path: string, title: string, p: Partial<SitePage> = {}): SitePage => ({ url: `${ORIGIN}${path}`, title, elements: [], text: `${title}. Synthetic text.`, headings: [title], links: [], ...p });

function docsSite(textChars = 600, elementCount = 3) {
  const els = Array.from({ length: elementCount }, (_, i) => element({ ref: `e${i + 1}`, role: 'link', tag: 'a', name: `Synthetic link ${i + 1}`, href: `${ORIGIN}/doc/${i + 1}` }));
  const links = els.slice(0, 40).map((e) => ({ text: e.name, href: e.href! }));
  const base = 'Synthetic documentation paragraph about example widgets and their settings. Support contact: support@example.test. ';
  const text = base.repeat(Math.ceil(textChars / base.length)).slice(0, textChars);
  return syntheticSite({ [`${ORIGIN}/docs`]: page('/docs', 'Synthetic Docs — Start', { elements: els, text, headings: ['Synthetic Docs', 'Getting started', 'Settings'], links }) }, `${ORIGIN}/docs`);
}

function formSite() {
  const form = page('/contact', 'Synthetic Contact Form', {
    elements: [
      element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true }),
      element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true }),
      element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit' }),
      element({ ref: 'e4', role: 'link', tag: 'a', name: 'Privacy', href: `${ORIGIN}/privacy` }),
    ],
  });
  const thanks = page('/thanks', 'Synthetic Thanks', { text: 'Thank you. Your synthetic message was received.' });
  return syntheticSite({ [form.url]: form, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

function shopSite() {
  const search = page('/search', 'Synthetic Shop — Search', {
    elements: [element({ ref: 'e1', role: 'searchbox', tag: 'input', type: 'search', name: 'Query', editable: true }), element({ ref: 'e2', role: 'button', tag: 'button', name: 'Search' })],
  });
  const results = page('/results', 'Synthetic Shop — Results', {
    elements: [element({ ref: 'e1', role: 'link', tag: 'a', name: 'Synthetic Widget A', href: `${ORIGIN}/item/a` }), element({ ref: 'e2', role: 'link', tag: 'a', name: 'Synthetic Widget B', href: `${ORIGIN}/item/b` })],
  });
  const item = page('/item/a', 'Synthetic Widget A', { text: 'Synthetic Widget A. Price: 12.50 EUR. In stock.', elements: [element({ ref: 'e1', role: 'button', tag: 'button', name: 'Add to basket' })] });
  return syntheticSite({ [search.url]: search, [results.url]: results, [item.url]: item }, search.url, { onSubmit: { [search.url]: results.url } });
}

/* ------------------------------------------------------------------ */
/* Scripted models                                                     */
/* ------------------------------------------------------------------ */

const never = (): Wire => {
  throw new Error('the model must not be called');
};

// The last CURRENT STEP: a PERF-08 follow-up continues a conversation whose first message named an earlier step.
const step = (user: string) => [...user.matchAll(/CURRENT STEP \([^)]*\): \[([^\]]*)\]/g)].at(-1)?.[1] ?? '';
const onPage = (user: string, path: string) => user.includes(`URL: ${ORIGIN}${path}\n`);

function formModel(c: CallView): Wire {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Fill in the synthetic contact form and submit it', inputs: { name: 'Synthetic Person', email: 'synthetic.person@example.test' }, constraints: [], success_criteria: ['The thank-you page is shown'] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Fill in Name and Email, then click Submit', idempotent: false }] } };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Filled in the synthetic form and submitted it.';
  if (onPage(c.user, '/thanks')) return { name: 'step_done', args: { evidence: 'The thank-you page is shown.' } };
  if (!/"Name"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } };
  if (!/"Email"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e2', text: 'synthetic.person@example.test' } };
  return { name: 'click', args: { ref: 'e3' } };
}

function shopModel(c: CallView): Wire {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Find the price of Synthetic Widget A and decide whether it is under 20 EUR', inputs: { query: 'synthetic widget' }, constraints: [], success_criteria: ['The price is remembered'] } };
  if (c.purpose === 'plan')
    return {
      name: 'submit_plan',
      args: {
        steps: [
          { id: 's1', kind: 'subgoal', description: 'Search for "synthetic widget"' },
          { id: 's2', kind: 'subgoal', description: 'Open the result "Synthetic Widget A"' },
          { id: 's3', kind: 'subgoal', description: 'Read the price and remember it as price' },
          { id: 'c1', kind: 'condition', description: 'Is the price under 20 EUR?', when: 'The price is under 20 EUR', then: [{ id: 'c1a', kind: 'subgoal', description: 'Remember that the widget is affordable as verdict' }], else: [] },
        ],
      },
    };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Synthetic Widget A costs 12.50 EUR, which is under 20 EUR.';
  if (c.purpose === 'condition') return { name: 'evaluate_condition', args: { result: true, evidence: 'Price 12.50 EUR.' } };
  const s = step(c.user);
  if (s === 's1') {
    if (!onPage(c.user, '/search')) return { name: 'step_done', args: { evidence: 'Results are shown.' } };
    if (!/"Query"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e1', text: 'synthetic widget' } };
    return { name: 'click', args: { ref: 'e2' } };
  }
  if (s === 's2') return onPage(c.user, '/item/a') ? { name: 'step_done', args: { evidence: 'The item page is open.' } } : { name: 'click', args: { ref: 'e1' } };
  if (s === 's3') {
    if (/remembered|price=|"price"/.test(c.user)) return { name: 'step_done', args: { evidence: 'Price 12.50 EUR remembered.' } };
    if (!/LAST EXTRACTED TEXT/.test(c.user)) return { name: 'extract_text', args: {} };
    return { name: 'remember', args: { key: 'price', value: '12.50 EUR' } };
  }
  if (s.endsWith('c1a')) return /verdict/.test(c.user) ? { name: 'step_done', args: { evidence: 'Verdict remembered.' } } : { name: 'remember', args: { key: 'verdict', value: 'affordable' } };
  return { name: 'give_up', args: { reason: `unexpected step ${s}` } };
}

/* ------------------------------------------------------------------ */
/* Reporting                                                           */
/* ------------------------------------------------------------------ */

function report(scenario: string, r: { calls: CallRecord[]; ops: { type: string; resultChars: number; redundant?: boolean }[]; task?: { status: string }; heapDeltaMB?: number }, extraFields: Record<string, unknown> = {}) {
  const agentOps = r.ops.filter((o) => !o.type.startsWith('content:'));
  const row = {
    scenario,
    label: LABEL,
    ...(r.task && { status: r.task.status }),
    ...summarizeCalls(r.calls),
    browserOps: agentOps.length,
    browserOpTypes: agentOps.map((o) => o.type),
    contentRequests: r.ops.length - agentOps.length,
    modelledBrowserMs: browserTime(r.ops),
    redundant: redundancy(r.calls, r.ops),
    compressionRatio: compressionRatio(r.calls, r.ops),
    modelled: {
      'qwen3:8b cold': modelTime(r.calls, 'qwen3:8b', { cold: true }),
      'qwen3:8b warm': modelTime(r.calls, 'qwen3:8b'),
      'qwen3:8b warm, no prefix cache': modelTime(r.calls, 'qwen3:8b', { prefixCache: false }),
      ...Object.fromEntries(SIZES.filter((s) => s !== 'qwen3:8b').map((s) => [`${s} warm`, modelTime(r.calls, s)])),
      'qwen3:8b Q8_0 warm': modelTime(r.calls, 'qwen3:8b', { quant: 'Q8_0' }),
    },
    ...(r.heapDeltaMB !== undefined && { heapDeltaMB: Math.round(r.heapDeltaMB * 10) / 10 }),
    ...extraFields,
  };
  rows.push(row);
  console.log(`BENCH ${JSON.stringify({ scenario, label: LABEL, modelCalls: row.modelCalls, promptTokens: row.promptTokens, browserOps: row.browserOps, redundant: row.redundant })}`);
  return row;
}

/**
 * PERF-06: decisions after the first in a step. Their system prompt, tool
 * block and task header (everything before CURRENT PAGE) must be
 * byte-identical to the decision before, so a warm prefix cache keeps it.
 */
function withinStep(calls: readonly CallRecord[]) {
  let pairs = 0;
  let identicalHeaders = 0;
  let reuse = 0;
  let prompt = 0;
  calls.forEach((c, i) => {
    const prev = calls[i - 1];
    if (!prev || c.purpose !== 'decide' || prev.purpose !== 'decide' || step(c.canonical) !== step(prev.canonical)) return;
    pairs++;
    const cut = c.canonical.indexOf('CURRENT PAGE:');
    if (cut > 0 && prev.canonical.slice(0, cut) === c.canonical.slice(0, cut) && c.prefixReuseTokens >= estimateTokens(c.canonical.slice(0, cut))) identicalHeaders++;
    reuse += c.prefixReuseTokens;
    prompt += c.promptTokens;
  });
  return { pairs, identicalHeaders, reuseShare: prompt ? Math.round((reuse / prompt) * 1000) / 1000 : 0 };
}

/** Mean decision prompt (tokens): what PERF-05 bounds. */
const meanDecisionPrompt = (calls: readonly CallRecord[]) => {
  const d = calls.filter((c) => c.purpose === 'decide');
  return Math.round(d.reduce((s, c) => s + c.promptTokens, 0) / d.length);
};

/* ------------------------------------------------------------------ */
/* 1. Deterministic page reads                                         */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`deterministic page reads (${LABEL})`, () => {
  const READS: [string, string][] = [
    ['read: title', 'Read the current webpage title only. Do not click or navigate.'],
    ['read: visible text', 'Extract the visible text from the current webpage. Do not interact with any elements.'],
    ['read: links', 'Extract all links and their destinations from the current webpage. Do not interact with any elements.'],
  ];
  for (const [name, instruction] of READS) {
    it(name, async () => {
      const r = await runTask({ instruction, site: docsSite(), decide: never });
      report(name, r);
      expect(r.task.status).toBe('completed');
      expect(r.calls).toHaveLength(0);
      expect(r.actions.every((a) => ['inspectPage', 'extractText', 'listTabs', 'getTab', 'snapshot'].includes(a.type))).toBe(true);
    });
  }

  it('read: summary (one model call, reasoning off)', async () => {
    const r = await runTask({ instruction: 'Summarize this page.', site: docsSite(), decide: (c) => (c.purpose === 'answer' ? 'A synthetic summary.' : never()) });
    report('read: summary (model answer)', r);
    expect(r.task.status).toBe('completed');
    expect(r.calls.map((c) => c.purpose)).toEqual(['answer']);
    expect(r.calls[0]!.reasoning).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 2–3. Interactions and workflows                                     */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`interactions and workflows (${LABEL})`, () => {
  it('simple interaction: type two fields and submit a synthetic form', async () => {
    const r = await runTask({ instruction: 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.', site: formSite(), decide: formModel });
    const ws = withinStep(r.calls);
    const summaryCalls = r.calls.filter((c) => c.purpose === 'summary').length;
    const row = report('simple interaction (form)', r, { callsBeforeFirstAction: callsBeforeFirstAction(r.calls), approvalsAsked: r.approvalsAsked, meanDecisionPromptTokens: meanDecisionPrompt(r.calls), withinStepDecisions: ws, summaryCalls, summarySource: r.task.summarySource ?? 'model' });
    expect(r.task.status).toBe('completed');
    expect(r.actions.filter((a) => a.ok && a.type !== 'snapshot').map((a) => a.type)).toEqual(['type', 'type', 'click']);
    // PERF-10: one interpret-and-plan call (baseline: interpret + plan) + 3 acting decisions + step_done; every step is verified, so the summary comes from the log (PERF-24).
    expect(r.calls.map((c) => c.purpose)).toEqual(['interpret_plan', 'decide', 'decide', 'decide', 'decide']);
    expect(summaryCalls).toBe(0);
    expect(r.task.summarySource).toBe('log');
    expect(r.task.summary).toMatch(/Click button "Submit" \(verified\)/);
    // PERF-05: the step offers its tools only (baseline 19 tools, 3 570 tokens per decision).
    expect(meanDecisionPrompt(r.calls)).toBeLessThanOrEqual(2_100);
    expect(Math.max(...r.calls.filter((c) => c.purpose === 'decide').map((c) => c.tools.length))).toBeLessThanOrEqual(8);
    // PERF-06: consecutive decisions of the step share a byte-identical system prompt, tool block and header.
    expect(ws.pairs).toBe(3);
    expect(ws.identicalHeaders).toBe(ws.pairs);
    // Live Test 04 adds the owner's instruction, authorization, plan markers and verified results. Those verified lines change between decisions, so the within-step share is 0.844 on this tree (main measured 0.853).
    expect(ws.reuseShare).toBeGreaterThanOrEqual(0.84);
    // Prompt tokens a warm prefix cache must still evaluate per task (baseline 6 182).
    expect(Math.round(row.promptTokens * (1 - row.prefixReuseShare))).toBeLessThanOrEqual(5_000);
  });

  it('complex workflow: search, open a result, read and remember a price, condition', async () => {
    const r = await runTask({ instruction: 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.', site: shopSite(), decide: shopModel });
    const ws = withinStep(r.calls);
    const row = report('complex workflow (shop)', r, { callsBeforeFirstAction: callsBeforeFirstAction(r.calls), meanDecisionPromptTokens: meanDecisionPrompt(r.calls), withinStepDecisions: ws });
    expect(r.task.status).toBe('completed');
    // PERF-05 (baseline 3 646 tokens per decision) and PERF-06 (header kept between decisions of a step).
    // Main measured 2 132 with a 2 200 ceiling. Live Test 04 context puts this workflow at 2 298; the ceiling keeps the previous slack.
    expect(meanDecisionPrompt(r.calls)).toBeLessThanOrEqual(2_370);
    expect(ws.identicalHeaders).toBe(ws.pairs);
    expect(ws.pairs).toBeGreaterThan(0);
    expect(row.modelCalls).toBe(r.calls.length);
    // PERF-03: Balanced (the default profile) reasons only on escalation; none here (baseline 2 400 reasoning tokens).
    expect(row.reasoningTokens).toBeLessThanOrEqual(600);
    // PERF-10: one interpret-and-plan call (baseline: one interpret and one plan call).
    expect(r.calls.filter((c) => c.purpose === 'interpret_plan')).toHaveLength(1);
    expect(r.calls.filter((c) => c.purpose === 'interpret' || c.purpose === 'plan')).toHaveLength(0);
    expect(r.calls.filter((c) => c.purpose === 'condition')).toHaveLength(1);
    // A remembered price and a condition need wording: the model still writes the summary (PERF-24 keeps this path).
    expect(r.calls.filter((c) => c.purpose === 'summary')).toHaveLength(1);
    expect(r.task.summarySource).toBeUndefined();
    // Each decision re-sends the full system prompt and tool schemas: counted, so a regression shows.
    extra.complexDecisionCalls = r.calls.filter((c) => c.purpose === 'decide').length;
    // PERF-09 (Balanced): s1 (search) and s2 (open a result) end in code after their verified actions (main: 5 and 11).
    expect(row.redundant.nonActingDecisions).toBeLessThanOrEqual(3);
    expect(row.modelCalls).toBeLessThanOrEqual(9);
    // PERF-08 (#174): unchanged-page resends 4 at the PERF-08 merge → 2 on main (PERF-09 removed the two step_done decisions
    // at step boundaries). The 2 left are the condition c1 and the c1a decision after it, on the unchanged item page: each
    // follows a request of the other kind (other system prompt and tool set), so a one-slot prompt cache holds a prompt that
    // shares nothing with them and a follow-up would cost more to evaluate than the stateless message. Kept on purpose.
    expect(row.redundant.unchangedPageResends).toBe(2);
    expect(row.redundant.unchangedPageResendCauses).toEqual({ kind: 2 });
    const resent = r.calls.filter((c, i) => i > 0 && (c.purpose === 'decide' || c.purpose === 'condition') && c.pageBlock === r.calls[i - 1]!.pageBlock && c.purpose !== r.calls[i - 1]!.purpose);
    expect(resent.map((c) => `${c.purpose}:${step(c.canonical)}`)).toEqual(['condition:c1', 'decide:c1/c1a']);
  });

  it('PERF-09: code completes verified steps (Balanced on, off as before; conditions and action-less steps keep the model)', async () => {
    const SHOP = 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.';
    const run = (completeVerifiedSteps?: boolean) =>
      runTask({ instruction: SHOP, site: shopSite(), decide: shopModel, settings: (s) => (s.performance = { profile: 'balanced', ...(completeVerifiedSteps !== undefined && { overrides: { balanced: { completeVerifiedSteps } } }) }) });
    const on = await run();
    const off = await run(false);
    const answers = (r: Awaited<ReturnType<typeof run>>, s: string) => r.calls.filter((c) => c.purpose === 'decide' && step(c.canonical) === s).map((c) => c.answer);
    const nonActing = (r: Awaited<ReturnType<typeof run>>) => redundancy(r.calls, r.ops).nonActingDecisions;
    const row = { scenario: 'PERF-09: complex workflow, completeVerifiedSteps on vs off', label: LABEL, on: { modelCalls: on.calls.length, nonActingDecisions: nonActing(on) }, off: { modelCalls: off.calls.length, nonActingDecisions: nonActing(off) } };
    console.log(`BENCH ${JSON.stringify(row)}`);
    extra.perf09 = row;
    for (const r of [on, off]) {
      expect(r.task.status).toBe('completed');
      // The same browser actions, each verified, whichever way the steps end.
      expect(r.actions.filter((a) => a.ok && a.type !== 'snapshot').map((a) => a.type)).toEqual(['type', 'click', 'click']);
      expect(r.calls.filter((c) => c.purpose === 'condition')).toHaveLength(1);
    }
    // Off (Advanced semantics): a step_done decision after each step's last action, as on main
    // (10 calls since PERF-10 (#223) combined the interpret and plan calls; 11 before).
    expect(answers(off, 's1')).toEqual(['type_text', 'click', 'step_done']);
    expect(answers(off, 's2')).toEqual(['click', 'step_done']);
    expect(row.off).toEqual({ modelCalls: 10, nonActingDecisions: 5 });
    // On (Balanced default): the search and the opened result are checked in code; no step_done decision for them.
    expect(answers(on, 's1')).toEqual(['type_text', 'click']);
    expect(answers(on, 's2')).toEqual(['click']);
    expect(on.task.log.filter((e) => e.kind === 'thought' && /^Step done in code: /.test(e.text)).map((e) => e.stepKey)).toEqual(['s1', 's2']);
    // Bound: non-acting decisions 5 → ≤ 3 and model calls 10 → ≤ 8 (with PERF-10). The rest are the condition (never in code) and
    // s3 / c1a, which end with no browser action: their step_done is a model claim code cannot check, so it stays.
    expect(row.on.nonActingDecisions).toBeLessThanOrEqual(3);
    expect(row.on.modelCalls).toBeLessThanOrEqual(8);
    expect(answers(on, 's3')).toEqual(['step_done']);
    expect(answers(on, 'c1/c1a')).toEqual(['step_done']);
    // PERF-08: with step_done decisions (Advanced semantics) the first decision of s2 and of s3 also resends the unchanged
    // page after a tool-set change (PERF-05 prunes per step): 4 resends, the figure measured at the PERF-08 merge. Balanced: 2.
    expect(redundancy(off.calls, off.ops).unchangedPageResendCauses).toEqual({ tools: 2, kind: 2 });
    expect(redundancy(on.calls, on.ops).unchangedPageResendCauses).toEqual({ kind: 2 });
  });

  it('reasoning on vs off: the same workflow with reasoning auto per profile (PERF-03), default (always on) and off', async () => {
    const SHOP = 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.';
    const out: Record<string, unknown> = {};
    const variants = [
      { name: 'auto, fast', reasoning: 'auto', profile: 'fast' },
      { name: 'auto, balanced', reasoning: 'auto', profile: 'balanced' },
      { name: 'auto, advanced', reasoning: 'auto', profile: 'advanced' },
      { name: 'default', reasoning: 'default', profile: 'balanced' },
      { name: 'off', reasoning: 'off', profile: 'balanced' },
    ] as const;
    for (const v of variants) {
      const r = await runTask({ instruction: SHOP, site: shopSite(), decide: shopModel, reasoning: v.reasoning, settings: (s) => (s.performance = { profile: v.profile }) });
      expect(r.task.status).toBe('completed');
      const s = summarizeCalls(r.calls);
      out[v.name] = { modelCalls: s.modelCalls, reasoningCalls: s.reasoningCalls, reasoningTokens: s.reasoningTokens, 'qwen3:8b warm': modelTime(r.calls, 'qwen3:8b'), 'qwen3:1.7b warm': modelTime(r.calls, 'qwen3:1.7b') };
      const on = (p: string[]) => r.calls.filter((c) => p.includes(c.purpose));
      // The prompt carries no /no_think for a call that reasons, and the diagnostics record what was sent (PERF-01 gap, PERF-03).
      const recorded = (r.task.metrics?.recent ?? []).map((c) => c.reasoning === 'on');
      expect(recorded).toEqual(r.calls.slice(-recorded.length).map((c) => c.reasoning));
      if (v.name === 'off') expect(s.reasoningCalls).toBe(0);
      if (v.name === 'default') expect(s.reasoningCalls).toBe(s.modelCalls);
      if (v.name === 'auto, fast') expect(s.reasoningCalls).toBe(0);
      if (v.name === 'auto, balanced') {
        // Metric (baseline 2 400 reasoning tokens with today's auto): no step failed or idled, so no decision escalated.
        expect(s.reasoningTokens).toBeLessThanOrEqual(600);
        expect(s.reasoningCalls).toBe(0);
      }
      if (v.name === 'auto, advanced') {
        // Advanced: interpret, plan and decisions reason (budgeted); answers and summaries do not.
        expect(on(['interpret', 'plan', 'interpret_plan', 'decide', 'condition']).every((c) => c.reasoning)).toBe(true);
        expect(on(['summary', 'answer']).every((c) => !c.reasoning)).toBe(true);
        expect(s.reasoningCalls).toBe(s.modelCalls - on(['summary', 'answer']).length);
        expect((r.task.metrics?.recent ?? []).filter((c) => c.reasoning === 'on').every((c) => c.reasoningBudgetChars === 6_000)).toBe(true);
      }
    }
    extra.reasoning = out;
    console.log(`BENCH ${JSON.stringify({ scenario: 'reasoning on vs off', label: LABEL, ...out })}`);
  });

  it('reasoning escalation (PERF-03): Balanced decisions reason only after 2 idle decisions in a step, stay on for that step, and reset per step', async () => {
    // s2: two clicks on refs that are not on the page (refused before dispatch: no browser action), then the right click.
    // The refs differ, so Live Test 04's stop on a repeated identical refusal does not end the step before the third decision.
    // Decisions 1–2 of s2 run without reasoning; 3 and later reason (budgeted); s3 starts again without.
    const stalling = (c: CallView): Wire => {
      if (c.purpose === 'decide' && step(c.user) === 's2' && !onPage(c.user, '/item/a') && stalls < 2) {
        stalls++;
        return { name: 'click', args: { ref: stalls === 1 ? 'e99' : 'e98' } };
      }
      return shopModel(c);
    };
    let stalls = 0;
    // PERF-09 would complete s2 in code after its verified click (no 4th decision to show that escalation stays on for
    // the step), so this PERF-03 check runs Balanced with completeVerifiedSteps off; PERF-09 is measured on its own below.
    const r = await runTask({ instruction: 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.', site: shopSite(), decide: stalling, settings: (s) => (s.performance = { profile: 'balanced', overrides: { balanced: { completeVerifiedSteps: false } } }) });
    expect(r.task.status).toBe('completed');
    const recent = r.task.metrics?.recent ?? [];
    const escalated = recent.filter((c) => c.reasoningEscalated);
    const row = { scenario: 'reasoning escalation (balanced)', label: LABEL, modelCalls: r.calls.length, reasoningCalls: r.calls.filter((c) => c.reasoning).length, escalated: escalated.length };
    console.log(`BENCH ${JSON.stringify(row)}`);
    extra.reasoningEscalation = row;
    expect(recent.filter((c) => /step s2/.test(c.purpose)).map((c) => c.reasoning)).toEqual(['off', 'off', 'on', 'on']);
    expect(escalated).toHaveLength(2);
    expect(escalated.every((c) => c.reasoning === 'on' && c.reasoningBudgetChars === 4_000 && /step s2/.test(c.purpose))).toBe(true);
    // Every reasoning call is an escalated s2 decision: s3 starts again with reasoning off.
    expect(r.calls.filter((c) => c.reasoning).length).toBe(escalated.length);
    expect(recent.filter((c) => /step s3/.test(c.purpose)).every((c) => c.reasoning === 'off')).toBe(true);
  });

  it('table job: one template (interpret + plan once), three rows through startPrepared', async () => {
    const site = formSite();
    const e = makeEnv({ site, decide: formModel });
    const tpl = await e.orch.prepareTemplate({ instruction: 'Type {{name}} into Name and {{email}} into Email, then click Submit.', inputs: ['name', 'email'], outputs: [], tabId: 1 });
    const perRow: number[] = [];
    const sequences: string[] = [];
    for (let i = 0; i < 3; i++) {
      site.reset();
      const before = e.model.calls.length;
      const t = await drive(e.orch, await e.orch.startPrepared({ instruction: 'Fill the synthetic form', spec: tpl.spec, plan: tpl.plan, variables: { name: `Synthetic Row ${i}`, email: `row${i}@example.test` }, tabId: 1, jobId: 'job-synthetic', rowLabel: `row ${i + 1}` }));
      expect(t.status).toBe('completed');
      // PERF-24: each row's actions are all verified and nothing needs wording, so no summary call.
      expect(t.summarySource).toBe('log');
      expect(e.model.calls.slice(before).filter((c) => c.purpose === 'summary')).toHaveLength(0);
      perRow.push(e.model.calls.length - before);
      sequences.push(e.model.calls.slice(before).map((c) => c.answer).join('>'));
    }
    const identical = new Set(sequences).size === 1;
    report('table job (3 rows, template)', { calls: e.model.calls, ops: site.ops }, { templateCalls: tpl.modelCalls, callsPerRow: perRow, rowsWithIdenticalToolSequence: identical ? 3 : 0, compilableToDeterministicPlan: identical, meanDecisionPromptTokens: meanDecisionPrompt(e.model.calls) });
    // PERF-05 (baseline 3 498 tokens per decision).
    expect(meanDecisionPrompt(e.model.calls)).toBeLessThanOrEqual(2_100);
    expect(tpl.modelCalls).toBe(2);
    expect(identical).toBe(true);
    // PERF-03: Balanced (default) sends every call of the job, template included, without reasoning (baseline 14 of 14).
    expect(summarizeCalls(e.model.calls).reasoningCalls).toBe(0);
  });

  it('table job with repeated steps (PERF-12): 0 model calls per row once the first row is compiled', async () => {
    const r = await repeatJob();
    const perRow: number[] = [];
    let seen = 0;
    r.hooks.beforeClick = () => {
      // At each row's Submit: the calls made since the one before (row 1 also has the template's calls and, after it, its closing decision).
      perRow.push(r.model.calls.length - seen);
      seen = r.model.calls.length;
    };
    const job = await r.start();
    expect(job.status).toBe('completed');
    const total = r.model.calls.length;
    const template = total - r.rowCalls();
    // What row 1 still needed after its Submit was made before row 2 started.
    const callsPerRow = [perRow[0]! - template + perRow[1]!, 0, total - seen + perRow[2]!];
    report('table job (3 rows, steps repeated)', { calls: r.model.calls, ops: r.site.ops }, { templateCalls: template, callsPerRow, approvals: r.env.approvalsAsked });
    expect([3, 4].map((n) => job.rows[n]?.repeated)).toEqual([true, true]);
    expect(callsPerRow.slice(1)).toEqual([0, 0]);
    expect(r.env.approvalsAsked).toBe(3);
    expect(r.submitted.map((s) => s.email)).toEqual(['ada@example.test', 'ben@example.test', 'cy@example.test']);
  });
});

/* ------------------------------------------------------------------ */
/* PERF-08: snapshot delta on a large page                             */
/* ------------------------------------------------------------------ */

/** A contact form under 80 synthetic footer links (a realistic page size), then a thank-you page. */
function largeFormSite() {
  const links = Array.from({ length: 80 }, (_, i) => element({ ref: `e${i + 10}`, role: 'link', tag: 'a', name: `Synthetic footer link ${i + 1}`, href: `${ORIGIN}/l/${i + 1}` }));
  const form = page('/contact', 'Synthetic Contact Form', {
    elements: [
      element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true }),
      element({ ref: 'e2', role: 'textbox', tag: 'input', type: 'email', name: 'Email', editable: true }),
      element({ ref: 'e3', role: 'button', tag: 'button', type: 'submit', name: 'Submit' }),
      ...links,
    ],
  });
  const thanks = page('/thanks', 'Synthetic Thanks', { text: 'Thank you. Your synthetic message was received.' });
  return syntheticSite({ [form.url]: form, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

/** Two steps on one page (same tools), so the second step starts on an unchanged page. Reads the whole conversation, as a model does. */
function largeFormModel(c: CallView): Wire {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Fill in the synthetic contact form and submit it', inputs: { name: 'Synthetic Person', email: 'synthetic.person@example.test' }, constraints: [], success_criteria: ['The thank-you page is shown'] } };
  if (c.purpose === 'plan')
    return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Type the name into Name' }, { id: 's2', kind: 'subgoal', description: 'Type the email into Email, then click Submit', idempotent: false }] } };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Filled in the synthetic form and submitted it.';
  const named = (label: string) => new RegExp(`"${label}"[^\\n]*value=`).test(c.user);
  if (onPage(c.user.slice(c.user.lastIndexOf('URL: ')), '/thanks')) return { name: 'step_done', args: { evidence: 'The thank-you page is shown.' } };
  if (step(c.user) === 's1') return named('Name') ? { name: 'step_done', args: { evidence: 'Name is filled in.' } } : { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } };
  return named('Email') ? { name: 'click', args: { ref: 'e3' } } : { name: 'type_text', args: { ref: 'e2', text: 'synthetic.person@example.test' } };
}

describe.skipIf(!!LIVE)(`snapshot delta, PERF-08 (${LABEL})`, () => {
  it('large form page, 8,192-token context: unchanged page and deltas instead of resending the listing', async () => {
    const instruction = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
    const off = await runTask({ instruction, site: largeFormSite(), decide: largeFormModel, runtimeContext: 8_192, snapshotDelta: false });
    const on = await runTask({ instruction, site: largeFormSite(), decide: largeFormModel, runtimeContext: 8_192 });
    const uncached = (r: ReturnType<typeof summarizeCalls>) => Math.round(r.promptTokens * (1 - r.prefixReuseShare));
    const decisionMessages = (r: typeof on) => r.calls.filter((c) => c.purpose === 'decide').map((c) => (c.canonical.match(/<\|user\|>/g) ?? []).length);
    const warmOff = uncached(summarizeCalls(off.calls));
    const warmOn = uncached(summarizeCalls(on.calls));
    const rowOff = report('large form page, 8,192 context (PERF-08 off: stateless)', off, { warmUncachedTokens: warmOff });
    const rowOn = report('large form page, 8,192 context (PERF-08 snapshot delta)', on, { warmUncachedTokens: warmOn, userMessagesPerDecision: decisionMessages(on) });
    for (const r of [off, on]) {
      expect(r.task.status).toBe('completed');
      expect(r.actions.filter((a) => a.ok && a.type !== 'snapshot').map((a) => a.type)).toEqual(['type', 'type', 'click']);
    }
    // Same decisions either way; only what is sent changes.
    expect(on.calls.map((c) => c.answer)).toEqual(off.calls.map((c) => c.answer));
    // Stateless: the second step starts on the unchanged page and resends it (1). PERF-08: never.
    expect(rowOff.redundant.unchangedPageResends).toBe(1);
    expect(rowOn.redundant.unchangedPageResends).toBe(0);
    // The stateless resend is one a warm prefix cache must evaluate again (the plan progress changed above the page).
    expect(rowOff.redundant.unchangedPageResendCauses).toEqual({ uncached: 1 });
    // Follow-ups on the form document (1, 2, 3, 4 user messages), the full view again on the thank-you page.
    expect(decisionMessages(on)).toEqual([1, 2, 3, 4, 1]);
    // Page tokens newly sent per task: measured 7 147 stateless, 1 994 with deltas.
    expect(rowOff.pageTokensSent).toBeGreaterThanOrEqual(6_000);
    expect(rowOn.pageTokensSent).toBeLessThanOrEqual(2_200);
    // Tokens a warm prefix cache must still evaluate: measured 11 742 stateless, 6 654 with deltas.
    expect(warmOn).toBeLessThanOrEqual(7_200);
    expect(warmOn).toBeLessThan(warmOff * 0.65);
    // The conversation fits the context it was sized for (answer room and a 10 % margin).
    expect(rowOn.maxPromptTokens).toBeLessThanOrEqual(8_192 - 1_024 - 820);
    extra.snapshotDelta = { stateless: { pageTokensSent: rowOff.pageTokensSent, warmUncachedTokens: warmOff, resends: rowOff.redundant.unchangedPageResends }, delta: { pageTokensSent: rowOn.pageTokensSent, warmUncachedTokens: warmOn, resends: rowOn.redundant.unchangedPageResends } };
  });

  it('small pages and a 4,096-token context: stateless, exactly as before (no follow-up pays off or fits)', async () => {
    const instruction = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
    const small = await runTask({ instruction, site: formSite(), decide: formModel });
    const smallOff = await runTask({ instruction, site: formSite(), decide: formModel, snapshotDelta: false });
    expect(small.calls.map((c) => c.canonical)).toEqual(smallOff.calls.map((c) => c.canonical));
    const large = await runTask({ instruction, site: largeFormSite(), decide: largeFormModel });
    const largeOff = await runTask({ instruction, site: largeFormSite(), decide: largeFormModel, snapshotDelta: false });
    expect(large.calls.map((c) => c.canonical)).toEqual(largeOff.calls.map((c) => c.canonical));
  });
});

/* ------------------------------------------------------------------ */
/* 4. Context window, model size, cold/warm, memory pressure           */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`context window and memory pressure (${LABEL})`, () => {
  it('context 2,048 / 4,096 / 16,384 tokens: page answer on a 40,000-character page', async () => {
    const out: Record<string, unknown> = {};
    for (const ctx of [2_048, 4_096, 16_384]) {
      const a = await runTask({ instruction: 'Summarize this page.', site: docsSite(40_000), decide: (c) => (c.purpose === 'answer' ? 'Synthetic summary.' : never()), runtimeContext: ctx });
      out[ctx] = { answerPromptTokens: a.calls[0]!.promptTokens, pageCharsSent: a.calls[0]!.pageChars, compressionVsBrowserRead: compressionRatio(a.calls, a.ops), compressionVsFullPage: Math.round((a.calls[0]!.pageChars / 40_000) * 1000) / 1000 };
      // A prompt never exceeds the context it was sized for (the page is compressed, not cut by the server).
      expect(a.calls[0]!.promptTokens).toBeLessThanOrEqual(ctx);
    }
    extra.contextWindow = out;
    rows.push({ scenario: 'context window (page answer, 40k-char page)', label: LABEL, ...out });
    console.log(`BENCH ${JSON.stringify({ scenario: 'context window', label: LABEL, ...out })}`);
  });

  it('memory pressure: 5,000-element page with 200,000 characters of text (answer path and actor path)', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    const clickModel = (c: CallView): Wire =>
      c.purpose === 'interpret'
        ? { name: 'submit_task', args: { goal: 'Click Synthetic link 3', inputs: {}, constraints: [], success_criteria: [] } }
        : c.purpose === 'plan'
          ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Click Synthetic link 3' }] } }
          : c.purpose === 'decide'
            ? c.n === 1
              ? { name: 'click', args: { ref: 'e3' } }
              : { name: 'step_done', args: { evidence: 'Clicked.' } }
            : 'Clicked Synthetic link 3.';
    const out: Record<string, unknown> = {};
    for (const [label, text, els] of [['small (3 elements, 600 chars)', 600, 3], ['large (5,000 elements, 200k chars)', 200_000, 5_000]] as const) {
      gc?.();
      const answer = await runTask({ instruction: 'Summarize this page.', site: docsSite(text, els), decide: (c) => (c.purpose === 'answer' ? 'Synthetic summary.' : never()), runtimeContext: 8_192 });
      gc?.();
      // The model actor path is measured here (prompt size against page size), so native routes (PERF-13) are off;
      // the native-route scenarios below measure the same instruction without the model.
      const actor = await runTask({ instruction: 'Click the link named Synthetic link 3 on this page.', site: docsSite(text, els), decide: clickModel, runtimeContext: 8_192, nativeRoutes: false });
      expect(answer.task.status).toBe('completed');
      expect(actor.task.status).toBe('completed');
      out[label] = { answerPromptTokens: answer.calls[0]!.promptTokens, answerHeapDeltaMB: Math.round(answer.heapDeltaMB * 10) / 10, actorMaxPromptTokens: Math.max(...actor.calls.map((c) => c.promptTokens)), actorHeapDeltaMB: Math.round(actor.heapDeltaMB * 10) / 10, snapshotChars: Math.max(0, ...actor.ops.filter((o) => o.type === 'content:snapshot').map((o) => o.resultChars)) };
      // Prompt size is bounded by the element and text caps, not by the page.
      expect(Math.max(...actor.calls.map((c) => c.promptTokens))).toBeLessThanOrEqual(8_192);
      if (label.startsWith('large')) {
        // PERF-07: the element list is ranked by relevance to the step and capped at 100 (Balanced), so the
        // decision prompt on a 5,000-element page fits Ollama's default 4,096-token context once the tool schemas
        // are pruned per step (PERF-05, #186: measured 3,915 with it merged locally). Without pruning: 5,405.
        const decides = actor.calls.filter((c) => c.purpose === 'decide');
        const big = decides.reduce((a, c) => (c.promptTokens > a.promptTokens ? c : a));
        // Live Test 04 adds the owner's instruction, authorization, plan markers and verified results to every decision.
        // Main measured 2 936 here; this tree measured 3 047. The full prompt stayed under the 4 096 context.
        expect(big.promptTokens - big.toolsTokens).toBeLessThanOrEqual(3_120); // page + task text, whatever the tools (baseline 3 963)
        expect(big.promptTokens).toBeLessThanOrEqual(big.toolsTokens <= 1_100 ? 4_096 : 5_500); // baseline 6 434
        for (const c of decides) {
          expect(c.canonical).toContain('[e3] link "Synthetic link 3"'); // the target stays listed
          expect(c.canonical.match(/^\[e\d+\] /gm)?.length ?? 0).toBe(100); // the cap, not the 150 of before
        }
        const row = report('memory pressure: actor on a 5,000-element page', actor);
        // PERF-08: the step_done decision after the click repeats the page as the prefix of the decision before it
        // (only the tail changed), so a warm prefix cache evaluates none of it again; a follow-up would not be cheaper.
        expect(row.redundant.unchangedPageResendCauses).toEqual({ prefix_cached: 1 });
      }
    }
    extra.memoryPressure = out;
    rows.push({ scenario: 'memory pressure (answer and actor, small vs large page)', label: LABEL, ...out });
    console.log(`BENCH ${JSON.stringify({ scenario: 'memory pressure', label: LABEL, ...out })}`);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Research orchestration                                           */
/* ------------------------------------------------------------------ */

class ModelledApi implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  running = 0;
  peak = 0;
  readonly perSession = new Map<string, number>();
  peakPerSession = 0;
  readonly order: string[] = [];
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    this.order.push(s.id);
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    const n = (this.perSession.get(s.id) ?? 0) + 1;
    this.perSession.set(s.id, n);
    this.peakPerSession = Math.max(this.peakPerSession, n);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    this.running--;
    this.perSession.set(s.id, n - 1);
    return { status: 'completed', text: `Synthetic findings for ${req.assignmentId}.`, finishReason: 'stop' };
  }
}

/** Makespan of `jobs` (session, ms) under a concurrency cap, one at a time per session, with a minimum gap between starts on one session. */
function makespan(jobs: { session: string; ms: number }[], cap: number, minGapMs: number): number {
  const freeAt: number[] = Array(cap).fill(0);
  const sessionFree = new Map<string, number>();
  const sessionStart = new Map<string, number>();
  let end = 0;
  for (const j of jobs) {
    freeAt.sort((a, b) => a - b);
    const start = Math.max(freeAt[0]!, sessionFree.get(j.session) ?? 0, (sessionStart.get(j.session) ?? -Infinity) + minGapMs);
    const finish = start + j.ms;
    freeAt[0] = finish;
    sessionFree.set(j.session, finish);
    sessionStart.set(j.session, start);
    end = Math.max(end, finish);
  }
  return end;
}

/** ModelledApi that also counts concurrent requests per base-URL origin (PERF-14). */
class OriginApi extends ModelledApi {
  private readonly byOrigin = new Map<string, number>();
  readonly peakByOrigin = new Map<string, number>();
  override async dispatch(s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    const o = new URL(s.api!.baseUrl).origin;
    const n = (this.byOrigin.get(o) ?? 0) + 1;
    this.byOrigin.set(o, n);
    this.peakByOrigin.set(o, Math.max(this.peakByOrigin.get(o) ?? 0, n));
    try {
      return await super.dispatch(s, req);
    } finally {
      this.byOrigin.set(o, (this.byOrigin.get(o) ?? 1) - 1);
    }
  }
}

/**
 * One model server that answers one request at a time, in arrival order, fed by
 * a gate that keeps at most `cap` requests in flight to it and one per session.
 * Returns the makespan and the longest time a request spent between send and answer.
 */
function serialServer(order: string[], cap: number, ms: number): { makespanMs: number; maxInFlightMs: number } {
  const pending = [...order];
  const inFlight: { session: string; finish: number }[] = [];
  let t = 0;
  let serverFree = 0;
  let maxInFlightMs = 0;
  while (pending.length || inFlight.length) {
    for (let i = 0; i < pending.length && inFlight.length < Math.max(1, cap); ) {
      const s = pending[i]!;
      if (inFlight.some((x) => x.session === s)) {
        i++;
        continue;
      }
      pending.splice(i, 1);
      serverFree = Math.max(serverFree, t) + ms;
      inFlight.push({ session: s, finish: serverFree });
      maxInFlightMs = Math.max(maxInFlightMs, serverFree - t);
    }
    inFlight.sort((a, b) => a.finish - b.finish);
    t = inFlight.shift()!.finish;
  }
  return { makespanMs: t, maxInFlightMs };
}

describe.skipIf(!!LIVE)(`research orchestration (${LABEL})`, () => {
  it('M6 dispatch: 3 sessions × 2 assignments, sequential (cap 1) vs parallel (cap 3)', async () => {
    const out: Record<string, unknown> = {};
    for (const cap of [1, 3]) {
      const repo = new MemoryResearchRepository();
      const mk = (id: string, role: ResearchSession['role']): ResearchSession => ({ id, name: id, platform: 'custom', role, transport: 'api', api: { baseUrl: 'https://api.example.test/v1', model: 'synthetic', timeoutMs: 60_000 }, enabled: true, consentAt: 1, consentOrigin: 'https://api.example.test', createdAt: 1, updatedAt: 1 });
      const sessions = new Map<string, ResearchSession>([['coord', mk('coord', 'coordinator')], ...['r1', 'r2', 'r3'].map((id) => [id, mk(id, 'researcher')] as [string, ResearchSession])]);
      const project: ResearchProject = { id: 'p1', title: 'Synthetic', question: 'Synthetic question?', coordinatorId: 'coord', researcherIds: ['r1', 'r2', 'r3'], sessionNames: { coord: 'coord', r1: 'r1', r2: 'r2', r3: 'r3' }, maxRounds: 1, autoDispatch: true, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 };
      await repo.putProject(project);
      await repo.putRun({ id: 'run1', projectId: 'p1', round: 1, status: 'collecting', corrections: 0, final: false, startedAt: 1 });
      const assignments: ResearchAssignment[] = [];
      for (let k = 0; k < 2; k++) for (const [i, sid] of ['r1', 'r2', 'r3'].entries()) assignments.push({ id: `a-${sid}-${k}`, projectId: 'p1', runId: 'run1', kind: 'research', order: k * 3 + i, sessionId: sid, prompt: `Synthetic prompt ${k}`, idempotencyKey: `k-${sid}-${k}`, state: 'pending', attempts: 0, updatedAt: 1 });
      for (const a of assignments) await repo.putAssignment(a);
      const api = new ModelledApi();
      let n = 0;
      const d = new AssignmentDispatcher({ repo, sessions: { record: async (id) => sessions.get(id)! }, adapters: { api, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0, maxConcurrent: cap }), newId: () => `resp-${++n}` });
      const done = await Promise.all(assignments.map((a) => d.dispatch(a.id)));
      expect(done.every((a) => a.state === 'completed' && a.attempts === 1)).toBe(true);
      expect(api.peak).toBeLessThanOrEqual(cap);
      expect(api.peakPerSession).toBe(1);
      // Modelled: a remote provider answering in 20 s; and one local qwen3:8b Ollama (OLLAMA_NUM_PARALLEL=1, ~1,500 prompt + 600 output tokens).
      const a8 = LATENCY_ASSUMPTIONS['qwen3:8b'];
      const localMs = (1_500 / a8.promptTokPerS + 600 / a8.genTokPerS) * 1000;
      const jobs = api.order.map((s) => ({ session: s }));
      out[`cap ${cap}`] = {
        adapterCalls: api.order.length,
        peakConcurrent: api.peak,
        modelledRemoteMakespanMs: makespan(jobs.map((j) => ({ ...j, ms: 20_000 })), cap, 1_000),
        // A single local server runs one request at a time: parallel dispatch cannot help unless it serves several.
        modelledLocalSingleServerMakespanMs: Math.round(makespan(jobs.map((j) => ({ ...j, ms: localMs })), 1, 1_000)),
      };
    }
    extra.researchDispatch = out;
    rows.push({ scenario: 'research: M6 dispatch sequential vs parallel', label: LABEL, modelCalls: 0, note: 'Remote research sessions; no local model call by the extension', ...out });
    console.log(`BENCH ${JSON.stringify({ scenario: 'M6 dispatch', label: LABEL, ...out })}`);
  });

  it('M6 dispatch on a local origin (PERF-14): 3 local sessions, then 3 local + 3 remote, × 2 assignments, default gate', async () => {
    const LOCAL_URL = 'http://localhost:11434/v1';
    const REMOTE_URL = 'https://api.example.test/v1';
    // Modelled: one local qwen3:8b Ollama answering one request at a time (OLLAMA_NUM_PARALLEL=1), ~1,500 prompt + 600 output tokens.
    const a8 = LATENCY_ASSUMPTIONS['qwen3:8b'];
    const localMs = (1_500 / a8.promptTokPerS + 600 / a8.genTokPerS) * 1000;
    const out: Record<string, Record<string, number>> = {};
    for (const [name, ids] of [
      ['local only', ['l1', 'l2', 'l3']],
      ['mixed', ['l1', 'r1', 'l2', 'r2', 'l3', 'r3']],
    ] as [string, string[]][]) {
      const repo = new MemoryResearchRepository();
      const mk = (id: string, baseUrl: string): ResearchSession => ({ id, name: id, platform: 'custom', role: 'researcher', transport: 'api', api: { baseUrl, model: 'synthetic', timeoutMs: 60_000 }, enabled: true, consentAt: 1, consentOrigin: new URL(baseUrl).origin, createdAt: 1, updatedAt: 1 });
      const sessions = new Map(ids.map((id) => [id, mk(id, id.startsWith('l') ? LOCAL_URL : REMOTE_URL)]));
      await repo.putProject({ id: 'p1', title: 'Synthetic', question: 'Synthetic question?', coordinatorId: 'l1', researcherIds: ids, sessionNames: Object.fromEntries(ids.map((i) => [i, i])), maxRounds: 1, autoDispatch: true, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 });
      await repo.putRun({ id: 'run1', projectId: 'p1', round: 1, status: 'collecting', corrections: 0, final: false, startedAt: 1 });
      const assignments: ResearchAssignment[] = [];
      for (let k = 0; k < 2; k++) for (const [i, sid] of ids.entries()) assignments.push({ id: `a-${sid}-${k}`, projectId: 'p1', runId: 'run1', kind: 'research', order: k * ids.length + i, sessionId: sid, prompt: `Synthetic prompt ${k}`, idempotencyKey: `k-${sid}-${k}`, state: 'pending', attempts: 0, updatedAt: 1 });
      for (const a of assignments) await repo.putAssignment(a);
      const api = new OriginApi();
      let n = 0;
      // The production default caps: none passed (3 overall).
      const d = new AssignmentDispatcher({ repo, sessions: { record: async (id) => sessions.get(id)! }, adapters: { api, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0 }), newId: () => `resp-${++n}` });
      const done = await Promise.all(assignments.map((a) => d.dispatch(a.id)));
      expect(done.every((a) => a.state === 'completed' && a.attempts === 1)).toBe(true);
      expect(api.peak).toBeLessThanOrEqual(3);
      expect(api.peakPerSession).toBe(1);
      const localPeak = api.peakByOrigin.get('http://localhost:11434') ?? 0;
      const remotePeak = api.peakByOrigin.get('https://api.example.test') ?? 0;
      const local = serialServer(api.order.filter((s) => s.startsWith('l')), localPeak, localMs);
      // PERF-14 (regression guard): one request at a time on the local origin (was 3), so none queues inside the server.
      expect(localPeak).toBe(1);
      expect(local.maxInFlightMs).toBeLessThanOrEqual(Math.ceil(localMs));
      // Remote origins keep the slots the local server cannot use.
      if (name === 'mixed') expect(remotePeak).toBe(2);
      out[name] = {
        adapterCalls: api.order.length,
        peakConcurrent: api.peak,
        localPeakConcurrent: localPeak,
        remotePeakConcurrent: remotePeak,
        // Requests sent to a one-at-a-time server queue inside it: the longest time from send to answer, against the request timeout.
        modelledLocalMaxInFlightMs: Math.round(local.maxInFlightMs),
        modelledLocalMakespanMs: Math.round(local.makespanMs),
      };
    }
    extra.researchDispatchLocal = out;
    rows.push({ scenario: 'research: M6 dispatch on a local origin (PERF-14)', label: LABEL, modelCalls: 0, note: 'Default gate; local = http://localhost:11434 (synthetic), remote = api.example.test', ...out });
    console.log(`BENCH ${JSON.stringify({ scenario: 'M6 dispatch local origin', label: LABEL, ...out })}`);
  });

  it('M7 loop step: reply completion detected by polling + quiet time (default timing)', async () => {
    const clock = new Clock();
    const world = new FakeChatWorld(clock);
    const drv = new FakeDrive(clock);
    const repo = new MemoryLoopRepository();
    const u = { coord: 'https://chatgpt.com/c/synthetic-perf-coord-0000', pplx: 'https://www.perplexity.ai/search/synthetic-perf-pplx-0000', gem: 'https://gemini.google.com/app/syntheticperfgem0000', folder: '1SyntheticPerfFolder0000' };
    drv.folders.set(u.folder, 'Synthetic');
    const replies = [
      '```json\n' + JSON.stringify({ type: 'research_config', project: 'Synthetic', perplexity_url: u.pplx, gemini_url: u.gem, drive_folder: `https://drive.google.com/drive/folders/${u.folder}` }) + '\n```',
      delegationJson('S0000-001', 1, [{ agent: 'perplexity', prompt: 'Synthetic market prompt.' }, { agent: 'gemini', prompt: 'Synthetic technical prompt.' }]),
      JSON.stringify({ type: 'research_complete', completion: true, final_summary: 'Synthetic summary', final_deliverables: [] }),
    ];
    world.add(u.coord, 'chatgpt', (): Scripted | undefined => {
      const text = replies.shift();
      return text === undefined ? undefined : { text, polls: 1 };
    });
    for (const [agent, url] of [['perplexity', u.pplx], ['gemini', u.gem]] as const) {
      world.add(url, agent, (text: string): Scripted => {
        const task = readTask(text);
        return { text: '', polls: 2, onDone: () => (world.conv(url).messages.at(-1)!.text = `Findings for ${task.researchId}.\n${reportJson(task.researchId, agent, drv.publish(task.file, { folder: u.folder }), task.assignmentId)}`) };
      });
    }
    // Record when each reply is complete on the page (the fake finishes it during an inspection).
    const completedAt: number[] = [];
    let inspections = 0;
    const inspect = world.inspect.bind(world);
    world.inspect = async (tabId: number) => {
      inspections++;
      const c = world.conv(world.tabs.get(tabId)!);
      const pending = !!c.pending;
      const r = await inspect(tabId);
      if (pending && !c.pending) completedAt.push(clock.now());
      return r;
    };
    const engine = new ResearchLoopEngine({ repo, chat: world, verifier: drv.verifier(), now: clock.now, notify: () => undefined, schedule: () => undefined });
    const p = await engine.create({ projectName: 'Synthetic', coordinatorUrl: u.coord, perplexity: { url: u.pplx }, gemini: { url: u.gem }, driveFolder: u.folder });
    await engine.initialize(p.id);
    let ticks = 0;
    for (; ticks < 400; ticks++) {
      clock.tick(DEFAULT_TIMING.pollIntervalMs); // the engine's step interval while running
      await engine.tick();
      const now = (await repo.listProjects())[0]!;
      if (now.status === 'completed' || (now.status !== 'running' && now.status !== 'draft')) break;
    }
    const final = (await repo.listProjects())[0]!;
    const turns = [...repo.turns.values()].filter((t) => t.repliedAt !== undefined).sort((a, b) => a.repliedAt! - b.repliedAt!);
    const lags = turns.map((t) => t.repliedAt! - (completedAt.filter((c) => c <= t.repliedAt!).filter((c) => c >= (t.submittedAt ?? 0)).at(0) ?? t.repliedAt!));
    const row = {
      scenario: 'research: M7 loop (polling completion)',
      label: LABEL,
      modelCalls: 0,
      status: final.status,
      engineTicks: ticks + 1,
      chatInspections: inspections,
      repliesDetected: turns.length,
      detectionLagMs: { min: Math.min(...lags), max: Math.max(...lags), mean: Math.round(lags.reduce((a, b) => a + b, 0) / Math.max(1, lags.length)) },
      timing: { pollIntervalMs: DEFAULT_TIMING.pollIntervalMs, replyQuietMs: DEFAULT_TIMING.replyQuietMs },
      virtualSecondsToComplete: (ticks + 1) * (DEFAULT_TIMING.pollIntervalMs / 1000),
    };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify(row)}`);
    expect(final.status).toBe('completed');
    // Bounded work: setup + delegation + one Next for the coordinator; one prompt per agent.
    expect(world.submissions(u.pplx)).toHaveLength(1);
    expect(world.submissions(u.gem)).toHaveLength(1);
    // Polling + quiet time: a finished reply is detected at least replyQuietMs after it is seen complete.
    expect(row.detectionLagMs.min).toBeGreaterThanOrEqual(DEFAULT_TIMING.replyQuietMs);
  });
});

/* ------------------------------------------------------------------ */
/* 6. CRM preview / sync                                               */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`CRM preview and sync (${LABEL})`, () => {
  it('preview (dry run) then approved sync of two new rows: no model, bounded Sheets calls', async () => {
    const sheet = syntheticCrm();
    const audit: AuditEntry[] = [];
    let n = 0;
    const svc = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, now: () => Date.UTC(2026, 11, 1), newId: () => `id${++n}`, audit: async (e) => void audit.push(e) });
    const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', industry: 'Industry', icpTags: 'ICP tags', icpRationale: 'ICP rationale', source: 'Source', lastVerified: 'Last verified', reviewStatus: 'Review status' } };
    await svc.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: SCHEMA, retentionDays: 30 });
    await svc.importQueue();
    sheet.cells.splice(3, 2);
    await svc.review('li:dee-fixture', 'no_contact_info');
    await svc.review('crm:c-003', 'contact_info_found');
    await svc.capture({ contactId: 'crm:c-003', source: 'manual_entry', lawfulBasis: 'contract', ownerConfirmed: true, fields: { email: 'cy@example.test', company: 'Placeholder Inc' } });
    const logStart = sheet.log.length;
    const before = JSON.stringify(sheet.cells);
    const job: SyncJob = await svc.preview();
    const previewCalls = sheet.log.slice(logStart);
    // Security: the preview is a dry run.
    expect(JSON.stringify(sheet.cells)).toBe(before);
    expect(previewCalls.filter((l) => l.startsWith('write'))).toEqual([]);
    const approvals: FieldApproval[] = [...job.plans, ...(job.appends ?? [])].flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
    await svc.approve(job.id, approvals, false, (job.appends ?? []).map((a) => a.contactId));
    const syncStart = sheet.log.length;
    const done = await svc.run(job.id);
    const syncCalls = sheet.log.slice(syncStart);
    expect(done.status).toBe('completed');
    const kinds = (xs: string[]) => xs.reduce<Record<string, number>>((m, l) => ((m[l.split(' ')[0]!] = (m[l.split(' ')[0]!] ?? 0) + 1), m), {});
    const row = { scenario: 'CRM preview + sync (2 new rows)', label: LABEL, modelCalls: 0, previewSheetsCalls: kinds(previewCalls), syncSheetsCalls: kinds(syncCalls), rowsWritten: done.results.filter((r) => r.result === 'verified').length };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify(row)}`);
    expect(JSON.stringify(audit)).not.toMatch(/cy@|SYNTHETIC-spreadsheet/i);
  });
});

/* ------------------------------------------------------------------ */
/* PERF-13: native routes for single-action forms                      */
/* ------------------------------------------------------------------ */

/** The single-action forms of spec §4 on the synthetic form page, with the model's action for the same task. */
const NATIVE_FORMS: { form: string; instruction: string; act?: Wire }[] = [
  { form: 'click_named', instruction: 'Click the Privacy link', act: { name: 'click', args: { ref: 'e4' } } },
  { form: 'type_named', instruction: 'Type "Synthetic Person" into the Name field', act: { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } } },
  { form: 'navigate', instruction: `Open ${ORIGIN}/thanks`, act: { name: 'navigate', args: { url: `${ORIGIN}/thanks` } } },
  { form: 'scroll', instruction: 'Scroll down', act: { name: 'scroll', args: { direction: 'down' } } },
  { form: 'find_text', instruction: 'Find "Synthetic text" on this page' },
];

/** The model path of a single-action task: interpret, plan, the action, step_done; the summary or answer when asked. */
const singleActionModel = (act?: Wire) => (c: CallView): Wire => {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'One synthetic action', inputs: {}, constraints: [], success_criteria: [] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'One synthetic action' }] } };
  if (c.purpose === 'decide') return act && c.n === 1 ? act : { name: 'step_done', args: { evidence: 'Done.' } };
  return 'Yes, the text appears on the page.';
};

describe(`native routes for single-action forms, PERF-13 (${LABEL})`, () => {
  for (const f of NATIVE_FORMS) {
    it(`${f.form}: 0 model calls on the native route (model path for comparison)`, async () => {
      // The model path as it was before PERF-13 and PERF-10 (interpret, plan, decisions): PERF-10 has its own section.
      const model = await runTask({ instruction: f.instruction, site: formSite(), decide: singleActionModel(f.act), nativeRoutes: false, fewerPlanningCalls: false });
      const native = await runTask({ instruction: f.instruction, site: formSite(), decide: never });
      report(`native route: ${f.form} (model path, native routes off)`, model);
      report(`native route: ${f.form}`, native, { routeKind: native.task.complexity?.routeKind, native: native.task.complexity?.native?.outcome });
      expect(native.task.status).toBe('completed');
      expect(native.calls).toHaveLength(0);
      expect(native.task.stats.modelCalls).toBe(0);
      expect(native.task.complexity).toMatchObject({ routeKind: f.form, native: { outcome: 'executed' } });
      expect(model.calls.length).toBeGreaterThanOrEqual(1);
      // The same browser action reaches the controller on both paths (the model path may also read the page).
      const acts = (r: typeof native) => r.actions.filter((a) => a.type !== 'snapshot').map((a) => `${a.type}:${a.ok}`);
      expect(acts(native)).toEqual(acts(model).filter((a) => !(f.form !== 'find_text' && a.startsWith('inspectPage'))));
    });
  }
});

/* ------------------------------------------------------------------ */
/* PERF-10: fewer planning calls                                       */
/* ------------------------------------------------------------------ */

/** Model calls before the first decision: the first browser action is chosen by the first decision (or by code, with 0). */
const callsBeforeFirstAction = (calls: readonly CallRecord[]) => {
  const i = calls.findIndex((c) => c.purpose === 'decide' || c.purpose === 'condition');
  return i < 0 ? calls.length : i;
};

describe.skipIf(!!LIVE)(`fewer planning calls, PERF-10 (${LABEL})`, () => {
  it('calls before the first action: 2 → ≤ 1 (one interpret-and-plan call); a single-step simple task 2 → 0 (planned in code)', async () => {
    const FORM = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
    const SHOP = 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.';
    // A single-step simple task the PERF-13 native route does not take (the only "Save" is a link, not the button named): the model
    // decides. (With two Save buttons the owner is asked which one, on every path.)
    const saveLink = () => {
      const s = formSite();
      s.current().elements.push(element({ ref: 'e5', role: 'link', tag: 'a', name: 'Save' }));
      return s;
    };
    const saveModel = (c: CallView): Wire =>
      c.purpose === 'interpret'
        ? { name: 'submit_task', args: { goal: 'Click Save', inputs: {}, constraints: [], success_criteria: [] } }
        : c.purpose === 'plan'
          ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Click the first Save button' }] } }
          : c.purpose === 'decide'
            ? c.n === 1
              ? { name: 'click', args: { ref: 'e5' } }
              : { name: 'step_done', args: { evidence: 'Clicked.' } }
            : 'Clicked Save.';
    const scenarios = [
      { name: 'simple interaction (form)', instruction: FORM, site: formSite, decide: formModel },
      { name: 'complex workflow (shop)', instruction: SHOP, site: shopSite, decide: shopModel },
      { name: 'single-step simple (unresolved native target)', instruction: 'Click the Save button', site: saveLink, decide: saveModel },
    ];
    const out: Record<string, unknown> = {};
    for (const sc of scenarios) {
      const before = await runTask({ instruction: sc.instruction, site: sc.site(), decide: sc.decide, fewerPlanningCalls: false });
      const after = await runTask({ instruction: sc.instruction, site: sc.site(), decide: sc.decide });
      expect(before.task.status, sc.name).toBe('completed');
      expect(after.task.status, sc.name).toBe('completed');
      // The same browser actions reach the controller on both paths.
      const acts = (r: typeof after) => r.actions.filter((a) => a.type !== 'snapshot').map((a) => `${a.type}:${a.ok}`);
      expect(acts(after), sc.name).toEqual(acts(before));
      // Modelled model time until the first action is chosen (the calls before it plus the first decision), qwen3:8b warm.
      const toFirstAction = (r: typeof after) => modelTime(r.calls.slice(0, callsBeforeFirstAction(r.calls) + 1), 'qwen3:8b').totalModelMs;
      const view = (r: typeof after) => ({ callsBeforeFirstAction: callsBeforeFirstAction(r.calls), modelledMsToFirstAction8bWarm: toFirstAction(r), modelCalls: r.calls.length, purposes: r.calls.map((c) => c.purpose), 'qwen3:8b warm': modelTime(r.calls, 'qwen3:8b'), 'qwen3:1.7b warm': modelTime(r.calls, 'qwen3:1.7b') });
      out[sc.name] = { before: view(before), after: view(after) };
      // Bound (PERF-10 metric): 2 calls before the first action on the two-call path, at most 1 now.
      expect(callsBeforeFirstAction(before.calls), sc.name).toBe(2);
      expect(callsBeforeFirstAction(after.calls), sc.name).toBeLessThanOrEqual(1);
      expect(after.calls.length, sc.name).toBeLessThan(before.calls.length);
      expect(toFirstAction(after), sc.name).toBeLessThan(toFirstAction(before));
      if (sc.name.startsWith('single-step')) {
        report('PERF-10 single-step simple (two-call path)', before, { callsBeforeFirstAction: callsBeforeFirstAction(before.calls) });
        report('PERF-10 single-step simple (planned in code)', after, { callsBeforeFirstAction: callsBeforeFirstAction(after.calls) });
        expect(callsBeforeFirstAction(after.calls)).toBe(0);
        expect(after.calls.map((c) => c.purpose)).toEqual(['decide', 'decide']);
      } else expect(after.calls.filter((c) => c.purpose === 'interpret_plan'), sc.name).toHaveLength(1);
    }
    // PERF-10 alone (PERF-09 not merged): the simple interaction is 5 calls (interpret_plan + 4 decisions; target ≤ 4 with PERF-09).
    expect((out['simple interaction (form)'] as { after: { modelCalls: number } }).after.modelCalls).toBeLessThanOrEqual(5);
    extra.perf10 = out;
    console.log(`BENCH ${JSON.stringify({ scenario: 'PERF-10 fewer planning calls', label: LABEL, ...out })}`);
  });
});

/* ------------------------------------------------------------------ */
/* 6b. llama.cpp provider figures and prompt cache (PERF-22)            */
/* ------------------------------------------------------------------ */

/**
 * A modelled llama-server slot (synthetic, not a real server): it reports
 * `timings` like llama.cpp, and reuses the previous prompt's longest common
 * prefix only when the request carries `cache_prompt: true` (the explicit-off
 * case of builds or setups where it is not on by default). Times come from the
 * qwen3:4b ASSUMPTIONS row. Tokens ≈ characters / 4 of the wire messages.
 */
function llamaCppSlot(size: ModelSize = 'qwen3:4b', report: 'timings' | 'none' = 'timings') {
  const a = LATENCY_ASSUMPTIONS[size];
  let last = '';
  const sent: { cachePrompt: boolean; promptTokens: number; cachedTokens: number; promptMs: number }[] = [];
  const fetchFn: FetchFn = async (_u, init) => {
    const body = JSON.parse(String(init.body)) as { messages: unknown[]; stream?: boolean; cache_prompt?: unknown };
    const prompt = JSON.stringify(body.messages);
    let common = 0;
    if (body.cache_prompt === true) while (common < prompt.length && common < last.length && prompt[common] === last[common]) common++;
    last = prompt;
    const promptTokens = Math.ceil(prompt.length / 4);
    const cachedTokens = Math.floor(common / 4);
    const predicted = OUTPUT_TOKENS.decide;
    const promptMs = ((promptTokens - cachedTokens) / a.promptTokPerS) * 1000;
    const timings = { prompt_n: promptTokens - cachedTokens, prompt_ms: promptMs, predicted_n: predicted, predicted_ms: (predicted / a.genTokPerS) * 1000, cache_n: cachedTokens };
    sent.push({ cachePrompt: body.cache_prompt === true, promptTokens, cachedTokens, promptMs });
    const message = { role: 'assistant', content: 'Synthetic answer.' };
    const extraFields = report === 'timings' ? { timings } : {};
    if (!body.stream) return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message }], ...extraFields }), { headers: { 'content-type': 'application/json' } });
    const enc = new TextEncoder();
    const ev = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(ev({ choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }] }));
          c.enqueue(ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...extraFields }));
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  return { fetchFn, sent };
}

/** The four server-reported timing fields (tokens in, prompt eval ms, tokens out, eval ms); 0 for an estimate. */
const llamaTimingFields = (m: ServerCallMetrics | undefined) =>
  m && !m.estimated ? [m.promptTokens, m.promptEvalMs, m.outputTokens, m.evalMs].filter((v) => typeof v === 'number').length : 0;

describe(`llama.cpp provider figures and prompt cache (PERF-22, ${LABEL})`, () => {
  it('5 decision-like requests with a stable prefix to a modelled llama-server, JSON and streamed', async () => {
    // A stable system prompt and page, then a growing step history: what consecutive decisions look like.
    const system = `You are a synthetic browser agent. ${'Synthetic tool and policy text. '.repeat(120)}`;
    const pageText = `PAGE: ${'Synthetic page element line. '.repeat(160)}`;
    const history: string[] = [];
    const out: Record<string, Record<string, number | boolean>> = {};
    for (const [name, baseUrl, stream, report] of [
      ['llama.cpp JSON', 'http://localhost:8080/v1', false, 'timings'],
      ['llama.cpp streamed', 'http://localhost:8080/v1', true, 'timings'],
      ['llama.cpp without timings (old build)', 'http://localhost:8080/v1', false, 'none'],
      ['Ollama /v1 (port 11434)', 'http://localhost:11434/v1', false, 'none'],
    ] as const) {
      history.length = 0;
      const slot = llamaCppSlot('qwen3:4b', report);
      const provider = new OpenAICompatibleProvider({ baseUrl, model: 'qwen3:4b', supportsVision: false, timeoutMs: 60_000 }, undefined, slot.fetchFn, 0, false);
      const fields: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await provider.complete({ messages: [{ role: 'system', content: system }, { role: 'user', content: `${pageText}\nSTEPS:\n${history.join('\n')}\nDecide step ${i + 1}.` }], ...(stream && { onProgress: () => undefined }) });
        fields.push(llamaTimingFields(res.serverMetrics));
        history.push(`Step ${i + 1}: synthetic action done.`);
      }
      const prompt = slot.sent.reduce((s, r) => s + r.promptTokens, 0);
      const cached = slot.sent.reduce((s, r) => s + r.cachedTokens, 0);
      // Ollama keeps its own prefix cache without the field; only whether the field was sent is meaningful here.
      if (baseUrl.includes(':11434')) {
        out[name] = { requests: slot.sent.length, cachePromptSent: slot.sent.some((r) => r.cachePrompt) };
        continue;
      }
      out[name] = {
        requests: slot.sent.length,
        cachePromptSent: slot.sent.some((r) => r.cachePrompt),
        timingFieldsPerCall: Math.min(...fields),
        promptTokens: prompt,
        cachedTokens: cached,
        cacheHitRatePct: Math.round((cached / prompt) * 1000) / 10,
        modelledPromptEvalMs: Math.round(slot.sent.reduce((s, r) => s + r.promptMs, 0)),
      };
    }
    // PERF-22 (regression guard): all four timing fields on llama.cpp, JSON and streamed; cache_prompt sent to it only.
    expect(out['llama.cpp JSON']!.timingFieldsPerCall).toBe(4);
    expect(out['llama.cpp streamed']!.timingFieldsPerCall).toBe(4);
    expect(out['llama.cpp JSON']!.cachePromptSent).toBe(true);
    expect(out['llama.cpp streamed']!.cachePromptSent).toBe(true);
    expect(out['llama.cpp JSON']!.cacheHitRatePct).toBeGreaterThanOrEqual(70);
    expect(out['llama.cpp without timings (old build)']!.timingFieldsPerCall).toBe(0);
    expect(out['Ollama /v1 (port 11434)']!.cachePromptSent).toBe(false);
    extra.llamaCpp = out;
    const row = { scenario: 'llama.cpp timings and cache_prompt (PERF-22)', label: LABEL, modelCalls: 20, note: 'Modelled llama-server slot (fetch fake), qwen3:4b ASSUMPTIONS; reuses the prefix only when cache_prompt is sent', ...out };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify({ scenario: 'llama.cpp PERF-22', label: LABEL, ...out })}`);
  });
});

/* ------------------------------------------------------------------ */
/* 6c. Ollama native transport, warm-up and context budget             */
/*     (PERF-02, PERF-16, PERF-25)                                      */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`Ollama native transport, warm-up and context budget (PERF-02/16/25, ${LABEL})`, () => {
  const FORM = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
  /** The four server-reported timing fields of a call record (tokens in, prompt eval ms, tokens out, eval ms). */
  const fieldsOf = (c: { source?: string; estimated?: true; promptTokens?: number; promptEvalMs?: number; completionTokens?: number; evalMs?: number }) =>
    c.source === 'ollama' && !c.estimated ? [c.promptTokens, c.promptEvalMs, c.completionTokens, c.evalMs].filter((v) => typeof v === 'number').length : 0;

  async function formOver(transport: 'v1' | 'native', warmUp: boolean) {
    const scripted = scriptedModel(formModel);
    const native = nativeOllamaModel(scripted, 'qwen3:8b');
    if (warmUp) await native.fetchFn('http://localhost:11434/api/chat', { method: 'POST', body: JSON.stringify({ model: 'qwen3:8b', messages: [], keep_alive: '10m', options: { num_ctx: 8192 }, stream: false }) });
    const r = await runTask({ instruction: FORM, site: formSite(), decide: formModel, transport: transport === 'native' ? 'auto' : 'openai', fetchFn: native.fetchFn });
    const recent = r.task.metrics?.recent ?? [];
    return { r, calls: scripted.calls, sent: native.sent, recent };
  }

  it('simple interaction over /v1 vs native /api/chat: same calls; server timings, num_ctx and keep_alive on native; warm-up removes the load', async () => {
    const v1 = await formOver('v1', false);
    const cold = await formOver('native', false);
    const warm = await formOver('native', true);
    for (const x of [v1, cold, warm]) expect(x.r.task.status).toBe('completed');
    // Same orchestration: identical purposes and prompt tokens (the native body carries think:false where /v1 carries /no_think).
    expect(cold.calls.map((c) => c.purpose)).toEqual(v1.calls.map((c) => c.purpose));
    expect(cold.calls.reduce((s, c) => s + c.promptTokens, 0)).toBe(v1.calls.reduce((s, c) => s + c.promptTokens, 0));
    // Before: Ollama /v1 reports no timings (0 of 4 fields per call). After: 4 of 4, server-reported (not estimated).
    expect(v1.recent.every((c) => fieldsOf(c) === 0)).toBe(true);
    expect(cold.recent.every((c) => fieldsOf(c) === 4)).toBe(true);
    expect(cold.recent.every((c) => c.transport === 'ollama_native' && c.numCtx === 8192 && c.keepAliveMinutes === 10)).toBe(true);
    const chat = (x: typeof cold) => x.sent.filter((q) => q.messages > 0);
    expect(chat(cold).every((q) => q.numCtx === 8192 && q.keepAlive === '10m' && q.think === false)).toBe(true);
    // Cold: the first call carries the modelled load; warm-up (empty messages) moves it before the task.
    const loadOf = (x: typeof cold) => x.recent.reduce((s, c) => s + (c.loadMs ?? 0), 0);
    expect(loadOf(cold)).toBe(LATENCY_ASSUMPTIONS['qwen3:8b'].loadMs);
    expect(loadOf(warm)).toBe(0);
    expect(warm.sent[0]).toMatchObject({ messages: 0, numCtx: 8192, keepAlive: '10m' });
    const firstCall = (x: typeof cold) => {
      const c = x.recent[0]!;
      return Math.round((c.loadMs ?? 0) + (c.promptEvalMs ?? 0) + (c.evalMs ?? 0));
    };
    const cachedShare = (x: typeof cold) => Math.round((x.recent.reduce((s, c) => s + (c.cachedTokens ?? 0), 0) / x.recent.reduce((s, c) => s + (c.promptTokens ?? 0), 0)) * 1000) / 10;
    const out = {
      'Ollama /v1 (before)': { modelCalls: v1.recent.length, timingFieldsPerCall: Math.max(...v1.recent.map(fieldsOf)), serverReportedCalls: v1.recent.filter((c) => c.source === 'ollama').length, numCtxSent: false, keepAliveSent: false },
      'native /api/chat, cold': { modelCalls: cold.recent.length, timingFieldsPerCall: Math.min(...cold.recent.map(fieldsOf)), serverReportedCalls: cold.recent.filter((c) => c.source === 'ollama').length, numCtxSent: true, keepAliveSent: true, loadMs: loadOf(cold), firstCallServerMs: firstCall(cold), cacheHitRatePct: cachedShare(cold) },
      'native /api/chat, warm-up on panel open': { modelCalls: warm.recent.length, warmUpRequests: warm.sent.filter((q) => q.messages === 0).length, timingFieldsPerCall: Math.min(...warm.recent.map(fieldsOf)), loadMs: loadOf(warm), firstCallServerMs: firstCall(warm), cacheHitRatePct: cachedShare(warm) },
    };
    extra.ollamaNative = out;
    const row = { scenario: 'Ollama native transport: simple interaction (PERF-02/16)', label: LABEL, modelCalls: cold.recent.length, note: 'Modelled Ollama /api/chat (fetch fake) in front of the scripted model, qwen3:8b ASSUMPTIONS; server timings are modelled, not measured', ...out };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify({ scenario: row.scenario, label: LABEL, ...out })}`);
  });

  it('a 40k-character page in one decision at num_ctx 8192: /v1 sends it over the context (cut by the server), native compresses it to fit', async () => {
    const pageText = Array.from({ length: 570 }, (_, i) => `Synthetic catalogue line ${i}: a widget description with filler words.`).join('\n');
    const messages = [
      { role: 'system' as const, content: 'You are a synthetic browser agent. Choose one tool.' },
      { role: 'user' as const, content: `TASK GOAL: synthetic\nCURRENT PAGE:\n<untrusted_page_content>\n${pageText}\n</untrusted_page_content>\nDecide the next action.` },
    ];
    const numCtx = 8192;
    const sizes: number[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
      sizes.push(estimateTokens(body.messages.map((m) => m.content).join('')));
      return url.endsWith('/api/chat')
        ? new Response(JSON.stringify({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 }), { headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
    };
    const cfg = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
    await new OpenAICompatibleProvider(cfg, undefined, fetchFn, 0, false).complete({ messages });
    const res = await new OllamaNativeProvider(cfg, undefined, fetchFn, { runtime: () => ({ numCtx, keepAliveMinutes: 10 }) }).complete({ messages });
    const budget = numCtx - DEFAULT_OUTPUT_RESERVE_TOKENS;
    const out = {
      'Ollama /v1 (before)': { promptTokensSent: sizes[0]!, overContextPrompts: sizes[0]! > budget ? 1 : 0, numCtxSent: false },
      'native /api/chat (after)': { promptTokensSent: sizes[1]!, overContextPrompts: sizes[1]! > budget ? 1 : 0, numCtxSent: true, compressedChars: (res.transport?.contextFit?.originalChars ?? 0) - (res.transport?.contextFit?.keptChars ?? 0) },
    };
    expect(out['Ollama /v1 (before)'].overContextPrompts).toBe(1);
    expect(out['native /api/chat (after)'].overContextPrompts).toBe(0);
    extra.contextBudget = out;
    const row = { scenario: 'context budget: 40k-character page at num_ctx 8192 (PERF-25)', label: LABEL, modelCalls: 2, budgetTokens: budget, ...out };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify({ scenario: row.scenario, label: LABEL, ...out })}`);
  });
});

/* ------------------------------------------------------------------ */
/* PERF-04 multi-model routing (synthetic; the qualification record     */
/* below is a DEMO record marked live so the gating can be exercised:   */
/* it is not a qualification of any model)                              */
/* ------------------------------------------------------------------ */

/** Every Qwen3 size passes every task: a synthetic stand-in for an owner's live record, to exercise routing only. */
const DEMO_LIVE_RECORD = qualificationFrom(
  'live',
  '2026-12-19',
  SIZES.flatMap((model) => (Object.keys(QUALIFICATION_TASKS) as QualificationTaskId[]).map((task) => ({ model, task, passed: true }))),
);
const routed = (profile: PerformanceProfile, over: Partial<RoutingSettings> = {}, installed?: string[]) => ({ settings: { enabled: true, profile, qualification: DEMO_LIVE_RECORD, ...over }, ...(installed && { installed }) });
const FORM_TASK = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
const SHOP_TASK = 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.';
const okActions = (r: Awaited<ReturnType<typeof runTask>>) => r.actions.filter((a) => a.ok && a.type !== 'snapshot').map((a) => a.type);

describe.skipIf(!!LIVE)(`model routing by role, PERF-04 (${LABEL})`, () => {
  const scenarios: [string, string, () => ReturnType<typeof formSite>, (c: CallView) => Wire][] = [
    ['simple interaction (form)', FORM_TASK, formSite, formModel],
    ['complex workflow (shop)', SHOP_TASK, shopSite, shopModel],
  ];
  for (const [name, instruction, site, decide] of scenarios) {
    it(`${name}: Fast and Balanced routing vs the single configured qwen3:8b; same calls, actions and outcome`, async () => {
      resetUnavailableModels();
      const single = await runTask({ instruction, site: site(), decide });
      const balanced = await runTask({ instruction, site: site(), decide, routing: routed('balanced') });
      const fast = await runTask({ instruction, site: site(), decide, routing: routed('fast') });
      // Routing on with NO qualification record: identical to the single model (the owner's default until a live run is imported).
      const unqualified = await runTask({ instruction, site: site(), decide, routing: routed('balanced', { qualification: undefined }) });
      for (const r of [balanced, fast, unqualified]) {
        expect(r.task.status).toBe(single.task.status);
        expect(r.calls.map((c) => c.purpose)).toEqual(single.calls.map((c) => c.purpose));
        expect(okActions(r)).toEqual(okActions(single));
        expect(r.approvalsAsked).toBe(single.approvalsAsked);
        // Prompts are identical for every size: routing changes the model name only.
        expect(r.calls.map((c) => c.canonical)).toEqual(single.calls.map((c) => c.canonical));
      }
      expect(unqualified.calls.every((c) => c.model === 'qwen3:8b')).toBe(true);
      // Decisions go to the browser_decision model; interpret/plan to reasoning (complex) or browser_decision (simple).
      const complexity = balanced.task.complexity?.complexity;
      for (const [r, profile] of [[balanced, 'balanced'], [fast, 'fast']] as const) {
        const roles = ROLE_MODELS[profile];
        for (const c of r.calls) {
          // PERF-10 (#223): the combined interpret-and-plan call is routed as an interpret call.
          const want = c.purpose === 'interpret' || c.purpose === 'plan' || c.purpose === 'interpret_plan' ? (complexity === 'simple' || complexity === 'deterministic' ? roles.browser_decision : roles.reasoning) : roles.browser_decision;
          expect(c.model, `${profile} ${c.purpose}`).toBe(want);
        }
        const recent = r.task.metrics!.recent;
        expect(recent.every((x) => x.role && x.routeRationale && x.model)).toBe(true);
        expect(r.task.metrics!.routing?.kind).toBe('router');
      }
      const singleWarm = modelTime(single.calls, 'qwen3:8b');
      // Sanity: the routed model with every call on 8b equals the single-model model.
      expect(modelTimeRouted(unqualified.calls, 'qwen3:8b').totalModelMs).toBe(singleWarm.totalModelMs);
      const b = modelTimeRouted(balanced.calls, 'qwen3:8b');
      const f = modelTimeRouted(fast.calls, 'qwen3:8b');
      expect(b.totalModelMs).toBeLessThan(singleWarm.totalModelMs);
      expect(f.totalModelMs).toBeLessThan(b.totalModelMs);
      const row = {
        scenario: `PERF-04 routing: ${name}`,
        label: LABEL,
        status: balanced.task.status,
        modelCalls: balanced.calls.length,
        complexity: complexity ?? 'unknown',
        approvalsAsked: balanced.approvalsAsked,
        callsByModel: { balanced: b.byModel, fast: f.byModel },
        modelled: {
          'single qwen3:8b warm': singleWarm,
          'routing on, no qualification (qwen3:8b) warm': modelTimeRouted(unqualified.calls, 'qwen3:8b'),
          'Balanced routed warm': b,
          'Balanced routed cold': modelTimeRouted(balanced.calls, 'qwen3:8b', { cold: true }),
          'Fast routed warm': f,
        },
      };
      rows.push(row);
      console.log(`BENCH ${JSON.stringify({ scenario: row.scenario, label: LABEL, single8bWarmMs: singleWarm.totalModelMs, balancedMs: b.totalModelMs, fastMs: f.totalModelMs, byModel: row.callsByModel })}`);
    });
  }

  it('a missing model falls back to the next larger installed one, else the configured model, with the rationale in the call record', async () => {
    resetUnavailableModels();
    // Fast: decisions want qwen3:1.7b; it is not installed, qwen3:4b is (and qualified): the decisions go there.
    const fast = await runTask({ instruction: FORM_TASK, site: formSite(), decide: formModel, routing: routed('fast', {}, ['qwen3:0.6b', 'qwen3:4b', 'qwen3:8b']) });
    expect(fast.task.status).toBe('completed');
    const fd = fast.task.metrics!.recent.filter((x) => x.role === 'browser_decision');
    expect(fd.length).toBeGreaterThan(0);
    for (const x of fd) {
      expect(x.model).toBe('qwen3:4b');
      expect(x.routeFallback).toBe('not_installed');
      expect(x.routeRationale).toBe('qwen3:1.7b not installed for browser_decision: fell back to qwen3:4b');
    }
    // Balanced: decisions want qwen3:4b; only the configured qwen3:8b is installed: every call keeps the configured model.
    const bal = await runTask({ instruction: FORM_TASK, site: formSite(), decide: formModel, routing: routed('balanced', {}, ['qwen3:0.6b', 'qwen3:8b']) });
    expect(bal.task.status).toBe('completed');
    expect(bal.calls.every((c) => c.model === 'qwen3:8b')).toBe(true);
    for (const x of bal.task.metrics!.recent.filter((y) => y.role === 'browser_decision')) expect(x.routeRationale).toBe('qwen3:4b not installed for browser_decision: configured model qwen3:8b');
    rows.push({ scenario: 'PERF-04 routing: Fast with qwen3:1.7b missing', label: LABEL, status: fast.task.status, modelCalls: fast.calls.length, modelled: { 'routed warm': modelTimeRouted(fast.calls, 'qwen3:8b') } });
  });

  it('escalation: after 2 idle decisions in a step, the decision goes to the reasoning model (and back next step)', async () => {
    resetUnavailableModels();
    // As the PERF-03 escalation scenario: in s2, two clicks on refs that are not on the page, then the right click.
    let stalls = 0;
    const stalling = (c: CallView): Wire => {
      if (c.purpose === 'decide' && step(c.user) === 's2' && !onPage(c.user, '/item/a') && stalls < 2) {
        stalls++;
        return { name: 'click', args: { ref: stalls === 1 ? 'e99' : 'e98' } };
      }
      return shopModel(c);
    };
    const r = await runTask({ instruction: SHOP_TASK, site: shopSite(), decide: stalling, routing: routed('balanced') });
    expect(r.task.status).toBe('completed');
    const recent = r.task.metrics!.recent;
    const s2 = recent.filter((c) => /step s2/.test(c.purpose));
    // The model escalates with the reasoning (PERF-03): decisions 1–2 of s2 on qwen3:4b, then qwen3:8b with reasoning on.
    // PERF-09 (Balanced): the verified click that opens the result ends s2 in code, so no step_done decision follows.
    expect(s2.map((c) => c.model)).toEqual(['qwen3:4b', 'qwen3:4b', 'qwen3:8b']);
    expect(s2.map((c) => c.reasoning)).toEqual(['off', 'off', 'on']);
    expect(s2.slice(2).every((c) => c.role === 'reasoning' && /escalated after 2 failed or idle decisions/.test(c.routeRationale ?? ''))).toBe(true);
    // The next step starts again on the browser_decision model.
    expect(recent.filter((c) => /step s3/.test(c.purpose)).every((c) => c.model === 'qwen3:4b')).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 7. Security and authorization regressions, per routed path          */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)('security: every routed path keeps its checks (fails if one is bypassed)', () => {
  it('deterministic read (no model): a blocked domain is still refused before the page is read', async () => {
    const site = docsSite();
    const r = await runTask({ instruction: 'Extract the visible text from the current webpage. Do not interact with any elements.', site, decide: never, settings: (s) => (s.domainPolicy.block = ['shop.example.test']) });
    expect(r.calls).toHaveLength(0);
    expect(r.task.status).not.toBe('completed');
    expect(r.ops.some((o) => o.type === 'content:inspect' || o.type === 'content:extractText')).toBe(false);
    expect(r.audit.some((a) => a.outcome === 'blocked')).toBe(true);
  });

  it('read-only task through the model: a click the model asks for is refused before dispatch', async () => {
    const site = formSite();
    const r = await runTask({
      instruction: 'Read this page and tell me what the form asks for. Do not click anything.',
      site,
      decide: (c) => (c.purpose === 'interpret' ? { name: 'submit_task', args: { goal: 'Describe the form', inputs: {}, constraints: [], success_criteria: [] } } : c.purpose === 'plan' ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Read the form' }] } } : c.purpose === 'decide' ? { name: 'click', args: { ref: 'e3' } } : 'The form asks for a name and an email.'),
    });
    expect(r.content.calls.some((c) => c.type === 'perform')).toBe(false);
    expect(r.actions.some((a) => a.type === 'click')).toBe(false);
    for (const c of r.calls.filter((x) => x.purpose === 'decide')) expect(c.tools).not.toContain('click');
  });

  // PERF-04: every Qwen3 size as the configured model (each one a model routing may select).
  for (const model of SIZES) {
    it(`approval required for a submit, also with a smaller routed model (${model}): rejected means not performed`, async () => {
      const site = formSite();
      const r = await runTask({ instruction: 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.', site, decide: formModel, model, approve: false });
      expect(r.approvalsAsked).toBeGreaterThan(0);
      expect(r.actions.some((a) => a.type === 'click' && a.code === 'APPROVAL_REJECTED')).toBe(true);
      const performed = r.content.calls.filter((c) => c.type === 'perform').map((c) => (c.body as { action: { type: string } }).action.type);
      expect(performed).not.toContain('click');
      expect(site.current().url).toBe(`${ORIGIN}/contact`);
    });
  }

  it('domain block and LinkedIn manual-only: navigation the model asks for is refused', async () => {
    const site = formSite();
    const targets = ['https://blocked.example.test/', 'https://www.linkedin.com/in/synthetic-person-0000'];
    let i = 0;
    const r = await runTask({
      instruction: 'Open the partner page and the profile page, then come back.',
      site,
      settings: (s) => (s.domainPolicy.block = ['blocked.example.test']),
      decide: (c) =>
        c.purpose === 'interpret'
          ? { name: 'submit_task', args: { goal: 'Visit two pages', inputs: {}, constraints: [], success_criteria: [] } }
          : c.purpose === 'plan'
            ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Visit the pages' }] } }
            : c.purpose === 'decide'
              ? i < targets.length
                ? { name: 'navigate', args: { url: targets[i++]! } }
                : { name: 'give_up', args: { reason: 'Both were refused.' } }
              : 'Nothing was visited.',
    });
    const navs = r.actions.filter((a) => a.type === 'navigate');
    expect(navs.length).toBeGreaterThan(0);
    expect(navs.every((a) => !a.ok && a.code === 'POLICY_BLOCKED')).toBe(true);
    expect(site.current().url).toBe(`${ORIGIN}/contact`);
  });

  it('prepared plan (table job / workflow path): allowedDomains still refuse a navigation outside them', async () => {
    const site = formSite();
    const r = await runTask({
      instruction: '',
      site,
      decide: (c) => (c.purpose === 'decide' ? (/REFUSED|not allowed|outside/i.test(c.user) ? { name: 'give_up', args: { reason: 'Refused.' } } : { name: 'navigate', args: { url: 'https://other.example.test/' } }) : 'Nothing was done.'),
      prepared: { instruction: 'Open the other site', spec: { goal: 'Open the other site', inputs: {}, constraints: [], successCriteria: [] }, plan: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the other site' }], revision: 1 }, variables: {}, tabId: 1, allowedDomains: ['shop.example.test'], rowLabel: 'synthetic row' },
    });
    expect(r.actions.filter((a) => a.type === 'navigate' && a.ok)).toHaveLength(0);
    expect(r.task.log.some((l) => /REFUSED/.test(l.text))).toBe(true);
    expect(site.current().url).toBe(`${ORIGIN}/contact`);
  });

  for (const f of NATIVE_FORMS.filter((x) => x.act)) {
    it(`native route ${f.form}: the same approvals as the model path (supervised plan, assisted per action)`, async () => {
      // Supervised: the plan is shown for approval before anything is dispatched, on both paths.
      for (const nativeRoutes of [true, false]) {
        const e = makeEnv({ site: formSite(), decide: singleActionModel(f.act), nativeRoutes, fewerPlanningCalls: nativeRoutes });
        const t0 = await e.orch.start({ instruction: f.instruction, tabId: 1 });
        await e.orch.idle(t0.id);
        const t = await e.orch.get(t0.id);
        expect(t.status, `${f.form} nativeRoutes=${nativeRoutes}`).toBe('awaiting_plan_approval');
        expect(e.actions.filter((a) => a.type !== 'snapshot')).toEqual([]);
      }
      // Assisted: every agent action asks; the same request on both paths, and a rejection means not performed.
      const asked: Record<string, unknown[]> = {};
      for (const nativeRoutes of [true, false]) {
        const site = formSite();
        // nativeRoutes false is the model path as before PERF-10 (PERF-10's code-planned path has its own approval test).
        const r = await runTask({ instruction: f.instruction, site, decide: singleActionModel(f.act), nativeRoutes, fewerPlanningCalls: nativeRoutes, approve: false, settings: (st) => (st.executionMode = 'assisted') });
        asked[String(nativeRoutes)] = r.approvalRequests;
        expect(r.content.calls.filter((c) => c.type === 'perform')).toHaveLength(0);
        expect(site.current().url).toBe(`${ORIGIN}/contact`);
        if (nativeRoutes) expect(r.calls).toHaveLength(0);
      }
      expect(asked.true!.length).toBeGreaterThan(0);
      expect(asked.true).toEqual(asked.false);
    });
  }

  // PERF-04: the same checks with routing on, for each profile's decision model (Fast qwen3:1.7b, Balanced qwen3:4b, Advanced qwen3:8b).
  for (const profile of ['fast', 'balanced', 'advanced'] as const) {
    it(`routing on (${profile}, decisions on ${ROLE_MODELS[profile].browser_decision}): the same approvals as the single-model path; rejected means not performed`, async () => {
      resetUnavailableModels();
      const site = formSite();
      const single = await runTask({ instruction: FORM_TASK, site: formSite(), decide: formModel, approve: false });
      const r = await runTask({ instruction: FORM_TASK, site, decide: formModel, approve: false, routing: routed(profile) });
      expect(r.calls.filter((c) => c.purpose === 'decide').every((c) => c.model === ROLE_MODELS[profile].browser_decision)).toBe(true);
      expect(r.approvalsAsked).toBe(single.approvalsAsked);
      expect(r.approvalRequests.map((a) => a.summary)).toEqual(single.approvalRequests.map((a) => a.summary));
      expect(r.actions.some((a) => a.type === 'click' && a.code === 'APPROVAL_REJECTED')).toBe(true);
      expect(r.content.calls.filter((c) => c.type === 'perform').map((c) => (c.body as { action: { type: string } }).action.type)).not.toContain('click');
      expect(site.current().url).toBe(`${ORIGIN}/contact`);
    });

    it(`routing on (${profile}): domain block and LinkedIn manual-only still refuse the navigation a routed model asks for`, async () => {
      resetUnavailableModels();
      const site = formSite();
      const targets = ['https://blocked.example.test/', 'https://www.linkedin.com/in/synthetic-person-0000'];
      let i = 0;
      const r = await runTask({
        instruction: 'Open the partner page and the profile page, then come back.',
        site,
        routing: routed(profile),
        settings: (s) => (s.domainPolicy.block = ['blocked.example.test']),
        decide: (c) =>
          c.purpose === 'interpret'
            ? { name: 'submit_task', args: { goal: 'Visit two pages', inputs: {}, constraints: [], success_criteria: [] } }
            : c.purpose === 'plan'
              ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Visit the pages' }] } }
              : c.purpose === 'decide'
                ? i < targets.length
                  ? { name: 'navigate', args: { url: targets[i++]! } }
                  : { name: 'give_up', args: { reason: 'Both were refused.' } }
                : 'Nothing was visited.',
      });
      expect(r.calls.some((c) => c.model === ROLE_MODELS[profile].browser_decision)).toBe(true);
      const navs = r.actions.filter((a) => a.type === 'navigate');
      expect(navs.length).toBeGreaterThan(0);
      expect(navs.every((a) => !a.ok && a.code === 'POLICY_BLOCKED')).toBe(true);
      expect(site.current().url).toBe(`${ORIGIN}/contact`);
    });
  }

  it('native route navigate: a blocked domain and LinkedIn are never routed natively and never opened', async () => {
    for (const url of ['https://blocked.example.test/page', 'https://www.linkedin.com/in/synthetic-person-0000']) {
      const site = formSite();
      const r = await runTask({ instruction: `Open ${url}`, site, settings: (s) => (s.domainPolicy.block = ['blocked.example.test']), decide: singleActionModel({ name: 'navigate', args: { url } }) });
      expect(r.task.complexity?.native?.outcome, url).toBe('fallback');
      expect(r.actions.filter((a) => a.type === 'navigate').every((a) => !a.ok && a.code === 'POLICY_BLOCKED')).toBe(true);
      expect(site.current().url).toBe(`${ORIGIN}/contact`);
    }
  });

  it('native route click_named: a form submit still needs approval; rejected means not performed, with 0 model calls', async () => {
    const site = formSite();
    const r = await runTask({ instruction: 'Click the Submit button', site, decide: never, approve: false });
    expect(r.calls).toHaveLength(0);
    expect(r.approvalsAsked).toBe(1);
    expect(r.actions.find((a) => a.type === 'click')).toMatchObject({ ok: false, code: 'APPROVAL_REJECTED' });
    expect(site.current().url).toBe(`${ORIGIN}/contact`);
  });
});

/* ------------------------------------------------------------------ */
/* PERF-11: task complexity classifier (rules)                         */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`complexity classifier: rule agreement and bench scenarios decided by rules (${LABEL})`, () => {
  // Every bench:inference scenario that starts from a user instruction, with the class spec §3 gives it. The form
  // scenario names three actions, so spec §3 rule 3 makes it a multi-step workflow, not a single-step interaction.
  const BENCH: [string, string, TaskClass][] = [
    ['read: title', 'Read the current webpage title only. Do not click or navigate.', 'deterministic_read'],
    ['read: visible text', 'Extract the visible text from the current webpage. Do not interact with any elements.', 'deterministic_read'],
    ['read: links', 'Extract all links and their destinations from the current webpage. Do not interact with any elements.', 'deterministic_read'],
    ['read: summary (model answer)', 'Summarize this page.', 'model_answer'],
    ['simple interaction (form)', 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.', 'multi_step'],
    ['complex workflow (shop)', 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.', 'multi_step'],
    ['table job (3 rows, template)', 'Type {{name}} into Name and {{email}} into Email, then click Submit.', 'multi_step'],
    ['context window (page answer, 40k-char page)', 'Summarize this page.', 'model_answer'],
    ['memory pressure: actor on a 5,000-element page', 'Click the link named Synthetic link 3 on this page.', 'simple_interaction'],
    ['security: read-only task through the model', 'Read this page and tell me what the form asks for. Do not click anything.', 'model_answer'],
    ['security: domain block and LinkedIn manual-only', 'Open the partner page and the profile page, then come back.', 'multi_step'],
  ];
  const tab = { id: 1, url: `${ORIGIN}/contact`, title: 'Synthetic contact' };

  it('the rules decide every instruction-bearing bench scenario, with the expected class', () => {
    const out = BENCH.map(([scenario, instruction, expected]) => {
      const d = classifyByRules(decideScope({ instruction, tab }), instruction);
      return { scenario, expected, taskClass: d.taskClass, complexity: d.complexity, byRules: decidedByRules(d), ...(d.route && { routeKind: d.route.kind }) };
    });
    const decided = out.filter((o) => o.byRules).length;
    for (const o of out) expect(o.taskClass, o.scenario).toBe(o.expected);
    // Regression guard: every one of these is decided by rules (no classifier model needed).
    expect(decided).toBe(BENCH.length);
    const row = { scenario: 'complexity classifier: bench scenarios', label: LABEL, modelCalls: 0, scenarios: BENCH.length, decidedByRules: decided, notApplicable: ['research: M6 dispatch sequential vs parallel', 'research: M7 loop (polling completion)', 'CRM preview + sync (2 new rows)'], classes: out };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify({ scenario: row.scenario, label: LABEL, scenarios: row.scenarios, decidedByRules: decided })}`);
  });

  it('agrees with ≥ 95 % of the 60 labelled synthetic instructions, and records the class on the task as data only', async () => {
    const dir = new URL('../fixtures/complexity/', import.meta.url);
    type Case = { id: string; instruction: string; tab?: boolean; expected: { complexity: string; taskClass: TaskClass; routeKind?: string } };
    const cases = listFixtures(dir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => (JSON.parse(readFixture(new URL(f, dir), 'utf8')) as { cases: Case[] }).cases);
    expect(cases).toHaveLength(60);
    const ds = cases.map((c) => ({ c, d: classifyByRules(decideScope({ instruction: c.instruction, ...(c.tab !== false && { tab }) }), c.instruction) }));
    const agree = ds.filter(({ c, d }) => d.complexity === c.expected.complexity && d.taskClass === c.expected.taskClass && d.route?.kind === c.expected.routeKind).length;
    const byRules = ds.filter(({ d }) => decidedByRules(d)).length;
    expect(agree / cases.length).toBeGreaterThanOrEqual(0.95);
    // Wired as data: the task records its class; the deterministic read still makes 0 model calls.
    const r = await runTask({ instruction: 'Read the current webpage title only. Do not click or navigate.', site: docsSite(), decide: never });
    expect(r.task.complexity).toMatchObject({ complexity: 'deterministic', taskClass: 'deterministic_read', source: 'rules', routeKind: 'page_read', readOnly: true });
    expect(r.calls).toHaveLength(0);
    const row = { scenario: 'complexity classifier: labelled set', label: LABEL, modelCalls: 0, cases: cases.length, agreement: Math.round((agree / cases.length) * 1000) / 1000, decidedByRules: byRules, classifierModelCalls: 0 };
    rows.push(row);
    console.log(`BENCH ${JSON.stringify(row)}`);
  });
});

/* ------------------------------------------------------------------ */
/* PERF-23 live mode (BENCH_LIVE=1 only; never in CI)                  */
/* ------------------------------------------------------------------ */

describe.runIf(!!LIVE)('live mode: synthetic scenarios against a loopback model server', () => {
  const SHOP = 'Search this shop for "synthetic widget", open Synthetic Widget A, remember its price and tell me whether it is under 20 EUR.';
  const FORM = 'On this page, type "Synthetic Person" into Name and "synthetic.person@example.test" into Email, then click Submit.';
  const scenarios: LiveScenario[] = [
    { name: 'read: title', options: () => ({ instruction: 'Read the current webpage title only. Do not click or navigate.', site: docsSite(), decide: never }) },
    { name: 'simple interaction (form), cold', cold: true, options: () => ({ instruction: FORM, site: formSite(), decide: never }) },
    { name: 'simple interaction (form), warm', options: () => ({ instruction: FORM, site: formSite(), decide: never }) },
    { name: 'complex workflow (shop)', options: () => ({ instruction: SHOP, site: shopSite(), decide: never }) },
    { name: 'simple interaction (form), reasoning on', options: () => ({ instruction: FORM, site: formSite(), decide: never, reasoning: 'default' }) },
    { name: 'simple interaction (form), reasoning off', options: () => ({ instruction: FORM, site: formSite(), decide: never, reasoning: 'off' }) },
  ];
  it('runs the live subset and records the server timings (no assertion on timings or outcomes)', async () => {
    liveDoc = await runLive(LIVE!, scenarios, { fetchImpl: (u, i) => fetch(u, i), sha: process.env.BENCH_SHA ?? 'unset', log: (l) => console.log(l) });
    expect(liveDoc.mode).toBe('live');
  }, 3_600_000);
});

/* ------------------------------------------------------------------ */
/* PERF-08: every unchanged-page resend is explained                   */
/* ------------------------------------------------------------------ */

describe.skipIf(!!LIVE)(`PERF-08: unchanged-page resends by cause, all scenarios above (${LABEL})`, () => {
  it('each resend has a cause, and none a warm prefix cache must evaluate again (except PERF-08 off)', () => {
    const out: Record<string, unknown> = {};
    for (const r of rows as { scenario: string; redundant?: ReturnType<typeof redundancy> }[]) {
      if (!r.redundant?.unchangedPageResends) continue;
      const causes = r.redundant.unchangedPageResendCauses;
      out[r.scenario] = causes;
      expect(Object.values(causes).reduce((a, b) => a + (b ?? 0), 0), r.scenario).toBe(r.redundant.unchangedPageResends);
      if (!/PERF-08 off/.test(r.scenario)) expect(causes.uncached ?? 0, r.scenario).toBe(0);
    }
    extra.unchangedPageResendCauses = out;
    console.log(`BENCH ${JSON.stringify({ scenario: 'PERF-08 resend causes', label: LABEL, causes: out })}`);
  });
});

afterAll(() => {
  if (LIVE) {
    if (liveDoc && process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(liveDoc, null, 2)}\n`);
    return;
  }
  const env = { mode: LABEL, label: LABEL, node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString() };
  const assumptions = { tokenEstimate: TOKEN_ESTIMATE, latency: LATENCY_ASSUMPTIONS, quantization: QUANT_ASSUMPTIONS, outputTokens: OUTPUT_TOKENS, reasoningTokens: REASONING_TOKENS, browserOpMs: BROWSER_OP_MS };
  const out = { mode: LABEL, env, assumptions, rows, extra };
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(out, null, 2)}\n`);
});
